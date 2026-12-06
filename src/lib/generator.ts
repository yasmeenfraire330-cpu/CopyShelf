import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import {
  accountCapFailure,
  resolveGenerationAllowance,
} from "~/lib/accounts/quota";
import {
  claimFreeGeneration,
  inspectFreeCredit,
  settleFreeGeneration,
  spendAndSaveGeneration,
  FREE_CREDIT_RECLAIMED_MESSAGE,
  SIGNIN_REQUIRED_MESSAGE,
  type FreeCreditClaim,
  type FreeCreditState,
} from "~/lib/accounts/free-credit";
import { saveGeneration } from "~/lib/accounts/save";
import { resolveSessionUser } from "~/lib/accounts/server";
import {
  DESCRIPTION_MAX_WORDS,
  DESCRIPTION_MIN_WORDS,
  type AttemptOutcome,
  type ModelReply,
  runGenerationAttempts,
  wordCount,
} from "~/lib/generation-core";
import { limitMessage, reserveSiteSlot } from "~/lib/rate-limit";
import {
  TONES,
  type CopyBlocks,
  type GenerationInput,
  type ToneId,
} from "~/lib/tones";
import { beginRequest, type RequestLogger } from "~/lib/request-log";

/**
 * CopyShelf generation layer.
 *
 * Everything that touches a secret lives inside a `createServerFn` handler, so it
 * only ever runs on the server. The model endpoint and key are read from
 * `process.env` at call time (never from a .env file, never sent to the client).
 *
 * There is deliberately no fallback copy: if the model is unreachable or not
 * configured, the caller gets a typed error and the UI says so plainly.
 *
 * Whether a model reply deserves to ship is decided in `~/lib/generation-core`
 * (format gate + post-generation fact check + the single-retry loop); this
 * module keeps the I/O around it. Client-safe constants and data shapes
 * (`TONES`, tone/input/copy-block types) live in `~/lib/tones` — client
 * components import them from there, never from this module, whose import
 * graph is server-only.
 *
 * Who may generate (owner rule, 2026-11-25): a signed-in FREE account gets
 * exactly ONE successful generation, ever, claimed atomically from the
 * database before any model call and released again if the generation fails;
 * a signed-out visitor is shown the sign-in prompt instead of a generation;
 * Pro keeps its 100/day abuse guard. The site-wide hourly ceiling still
 * applies to every signed-in caller.
 */

export type GenerationSuccess = {
  ok: true;
  requestId?: string;
  copy: CopyBlocks;
  analysis: { model: string; attempts: number; descriptionWords: number };
};

export type GenerationFailureCode =
  | "not_configured"
  | "model_error"
  | "bad_output"
  | "timeout"
  | "invalid_input"
  | "rate_limited"
  | "account_cap"
  | "signin_required";

export type GenerationFailure = {
  ok: false;
  requestId?: string;
  code: GenerationFailureCode;
  message: string;
  /**
   * Present only on `account_cap`: the caller's own numbers and plan, so the
   * UI can show the upgrade panel for a free account whose credit is spent
   * and the plain message for a Pro account hitting its abuse guard.
   */
  used?: number;
  cap?: number;
  isPro?: boolean;
  /**
   * What the server can honestly say about a free account's one-generation
   * credit after this failure. `released` — the attempt failed (model error,
   * rejected output, timeout, not configured) and the claim was released, so
   * the credit is genuinely still there. `spent` / `busy` — the refusal was a
   * spent or busy refusal. `unknown` — the claim check or a database call
   * errored, so the server cannot say. Absent on Pro failures and on
   * refusals that never touched the credit (site-wide limit, sign-in): the
   * client renders its "still available" line only on `released`, never on a
   * missing field.
   */
  freeCredit?: "released" | "spent" | "busy" | "unknown";
};

export type GenerationResult = GenerationSuccess | GenerationFailure;

/** What the browser may know about the writing service: only whether it is switched on.
 *  The model name stays server-side (F6) — it names the infrastructure, and the
 *  visitor-facing UI never displayed it. */
export type ConfigStatus = { configured: boolean };

const DEFAULT_MODEL = "gpt-4o-mini";
const REQUEST_TIMEOUT_MS = 90_000;

const TONE_BRIEF: Record<ToneId, string> = {
  confident:
    "Confident and premium: assured, specific, quietly self-assured. Never boastful, never salesy.",
  friendly:
    "Friendly and casual: warm, plain-spoken, like a shop owner explaining the product to a customer in person.",
  technical:
    "Technical and precise: matter-of-fact, spec-led, no hype. Suits buyers who compare details before buying.",
  playful:
    "Playful: light and a little witty, but still clear about what the product is and who it's for. At most one exclamation mark, no emoji.",
};

const SYSTEM_PROMPT = `You write e-commerce listing copy for small sellers who run their own shop (Shopify, Etsy, Amazon or their own site).

You will receive a product name, an optional category, the merchant's raw notes about the product, an optional target customer, a tone, and optional words to include.

HARD RULES — these override everything else:
1. Use only the details in the merchant's message. Do not add facts of your own.
2. Never invent specifications, materials, dimensions, weights, capacities, colours, certifications, ingredients, awards, guarantees, warranties, shipping or delivery times, prices, discounts, or return policies that the merchant did not state.
3. Never make health, safety, performance or environmental claims (no "clinically proven", "eco-friendly", "non-toxic", "waterproof" unless the merchant said so).
4. No exaggerated or unverifiable claims ("best in the world", "revolutionary", "guaranteed to last a lifetime"), no manufactured urgency, no invented social proof, no statistics.
5. No placeholder text in square brackets, no lorem ipsum, no mention of being an AI. Do not invent a brand name.
6. Write in the requested tone. Plain, specific, human language. Vary sentence length. No keyword stuffing.
7. If the merchant's notes are thin, stay general rather than inventing detail: describe the product category honestly instead of fabricating features.

Return STRICT JSON only — no markdown fences, no commentary, exactly these keys:
{
  "title": "string, at most 60 characters, plain text, the product name plus its clearest buyer benefit",
  "bullets": ["string", "string", "string", "string", "string"],
  "description": "string, ${DESCRIPTION_MIN_WORDS} to ${DESCRIPTION_MAX_WORDS} words, 2-3 short paragraphs separated by \\n\\n",
  "metaDescription": "string, at most 155 characters, one sentence, for search results"
}

The bullets array must contain exactly 5 items. Each bullet is one benefit-led sentence, 5 to 16 words, starting with a capital letter, with no leading dash or bullet character.`;

export const getGeneratorStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<ConfigStatus> => {
    const endpoint = process.env.OPENLLM_ENDPOINT?.trim();
    const key = process.env.OPENLLM_API_KEY?.trim();
    const configured = Boolean(endpoint && key);
    return { configured };
  },
);

function resolveModel(): string {
  return (
    process.env.OPENLLM_MODEL?.trim() ||
    process.env.OPENLLM_MODEL_NAME?.trim() ||
    process.env.OPENLLM_CHAT_MODEL?.trim() ||
    DEFAULT_MODEL
  );
}

/** Turn whatever base URL is configured into a chat-completions URL. */
function resolveChatUrl(rawEndpoint: string): string {
  const base = rawEndpoint.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(base)) return base;
  if (/\/v\d+(?:\.\d+)?$/.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function buildUserMessage(input: GenerationInput): string {
  const lines = [
    `Product name: ${input.productName}`,
    `Category: ${input.category || "(not supplied)"}`,
    `Target customer: ${input.targetCustomer || "(not supplied)"}`,
    `Tone: ${TONE_BRIEF[input.tone]}`,
    `Words to include if they fit naturally: ${input.includeWords || "(none)"}`,
    "",
    "Merchant's raw notes about the product (messy on purpose; this is the only source of product facts):",
    '"""',
    input.rawNotes,
    '"""',
    "",
    "Write the listing copy for this product. Return only the JSON object described in your instructions.",
  ];
  return lines.join("\n");
}

const TONE_IDS = TONES.map((tone) => tone.id);

function parseInput(raw: unknown): GenerationInput {
  if (!raw || typeof raw !== "object") throw new Error("Invalid request.");
  const record = raw as Record<string, unknown>;
  const asText = (value: unknown, limit: number): string =>
    typeof value === "string" ? value.trim().slice(0, limit) : "";

  const productName = asText(record.productName, 160);
  const rawNotes = asText(record.rawNotes, 4000);
  const tone = asText(record.tone, 24) as ToneId;

  if (!productName) throw new Error("Add the product name first.");
  if (rawNotes.length < 15) {
    throw new Error(
      "Add a bit more detail in the product notes (a few words about what it is).",
    );
  }
  if (!TONE_IDS.includes(tone)) throw new Error("Pick a tone.");

  return {
    productName,
    category: asText(record.category, 120),
    rawNotes,
    targetCustomer: asText(record.targetCustomer, 200),
    tone,
    includeWords: asText(record.includeWords, 200),
  };
}

async function callModel(args: {
  endpoint: string;
  apiKey: string;
  model: string;
  userMessage: string;
  log: RequestLogger;
}): Promise<ModelReply> {
  const url = resolveChatUrl(args.endpoint);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.apiKey}`,
      },
      body: JSON.stringify({
        model: args.model,
        temperature: 0.7,
        max_tokens: 1000,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: args.userMessage },
        ],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    args.log.error("model request could not complete", error, { stage: "fetch", errorName: name });
    if (name === "TimeoutError" || name === "AbortError") {
      return {
        error: "The writing service took too long to answer. Please try again.",
      };
    }
    return {
      error:
        "We couldn't reach the writing service. Please try again in a moment.",
    };
  }

  if (!response.ok) {
    args.log.error("model provider returned an error", undefined, {
      stage: "provider_response",
      providerStatus: response.status,
    });
    if (response.status === 401 || response.status === 403) {
      return {
        error:
          "We couldn't sign in to our writing service, so nothing was generated.",
      };
    }
    if (response.status === 429) {
      return {
        error:
          "The writing service is busy right now. Give it a moment and try again.",
      };
    }
    return {
      error:
        "The writing service had a problem, so nothing was generated. Please try again.",
    };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    args.log.error("model provider reply was not readable JSON", error, { stage: "provider_json" });
    return {
      error:
        "The writing service sent something we couldn't read. Please try again.",
    };
  }

  const choices = (payload as { choices?: unknown }).choices;
  const first = Array.isArray(choices)
    ? (choices[0] as Record<string, unknown> | undefined)
    : undefined;
  const message = first?.message as { content?: unknown } | undefined;
  const content = typeof message?.content === "string" ? message.content : "";
  if (!content.trim()) {
    args.log.error("model provider returned an empty reply", undefined, { stage: "provider_content" });
    return {
      error: "The writing service returned an empty reply. Please try again.",
    };
  }
  return { content };
}

/** Set the wire status for refusals so bots and monitors see a real status code. */
async function setRefusalStatus(status: number, log?: RequestLogger): Promise<void> {
  try {
    const { setResponseStatus } = await import("@tanstack/react-start/server");
    setResponseStatus(status);
  } catch (error) {
    if (log) log.error("could not set response status", error);
    else console.error("[copyshelf] could not set response status", error);
  }
}

async function performGeneration(data: GenerationInput, log: RequestLogger): Promise<GenerationResult> {
    // Cost guard first: it must hold whether or not the model is reachable, and it
    // must never let a burst of requests through to the paid provider.
    //
    // The free credit lives on an ACCOUNT (one successful generation per
    // account, ever), so a signed-out visitor gets the sign-in prompt instead
    // of a generation — nothing is metered per cookie, header or device.
    // Resolving the session is best-effort: no database or a bad cookie simply
    // means "anonymous", never an error for the visitor.
    const account = isDatabaseConfigured() ? await resolveSessionUser(log) : null;

    if (!account) {
      await setRefusalStatus(403, log);
      return {
        ok: false,
        code: "signin_required",
        message: SIGNIN_REQUIRED_MESSAGE,
      };
    }

    // The site-wide hourly ceiling applies to every signed-in caller, free and
    // Pro alike — one account must not be able to spend the whole site's budget.
    const siteDecision = reserveSiteSlot();
    if (!siteDecision.allowed) {
      log.warn(
        `[copyshelf] generation refused by site-wide limit (wait=${String(siteDecision.retryAfterMinutes)}m)`,
      );
      await setRefusalStatus(429, log);
      return {
        ok: false,
        code: "rate_limited",
        message: limitMessage(siteDecision),
      };
    }

    // The account's own allowance. For Pro this is the 100/day abuse guard
    // (unchanged); for a free account it is a read-only look at the one
    // credit, which refuses an already-spent or in-flight account with the
    // credit's own copy before anything is claimed.
    let allowance;
    try {
      allowance = await resolveGenerationAllowance({ db, user: account });
    } catch (error) {
      // Refuse rather than uncap when the allowance can't be checked. For a
      // free account this is the credit look itself, so the server cannot say
      // whether the credit is there — unknown, never "released".
      log.error("[copyshelf] could not check account allowance", error);
      await setRefusalStatus(429, log);
      return {
        ok: false,
        code: "rate_limited",
        message:
          "We couldn't confirm your account's allowance just now, so nothing was generated. Please try again in a moment.",
        freeCredit: account.isPro ? undefined : "unknown",
      };
    }

    if (!allowance.allowed) {
      await setRefusalStatus(429, log);
      // A free account whose generation is merely in flight gets the
      // try-again panel, not the upgrade panel — nothing is spent yet.
      if (allowance.reason === "free_credit_busy") {
        log.warn(
          `[copyshelf] generation refused: free credit in use (${String(allowance.used)}/${String(allowance.cap)})`,
        );
        return {
          ok: false,
          code: "rate_limited",
          message: allowance.message,
          freeCredit: "busy",
        };
      }
      log.warn(
        `[copyshelf] generation refused: account allowance reached (${String(allowance.used)}/${String(allowance.cap)})`,
      );
      const refusal = accountCapFailure(allowance, account.isPro);
      // A Pro refusal is its own 100/day abuse guard — the free-credit verdict
      // does not apply. A free refusal here is a spent credit.
      return account.isPro ? refusal : { ...refusal, freeCredit: "spent" };
    }

    // Free accounts claim their one credit atomically BEFORE any model call —
    // the database's primary key on the claim is what keeps two concurrent
    // requests from both generating. Pro has no claim to take.
    let activeClaim: FreeCreditClaim | null = null;
    if (!account.isPro) {
      let claim;
      try {
        claim = await claimFreeGeneration(db, account.id);
      } catch (error) {
        log.error("[copyshelf] could not claim the free generation credit", error);
        await setRefusalStatus(429, log);
        return {
          ok: false,
          code: "rate_limited",
          message:
            "We couldn't confirm your account's free generation just now, so nothing was generated. Please try again in a moment.",
          freeCredit: "unknown",
        };
      }
      if (!claim.claimed) {
        await setRefusalStatus(429, log);
        if (claim.reason === "spent") {
          log.warn(
            `[copyshelf] generation refused: free credit already spent (${String(account.id)})`,
          );
          return {
            ...accountCapFailure(
              {
                allowed: false,
                mode: "account",
                used: 1,
                cap: 1,
                message: claim.message,
                reason: "free_credit_spent",
              },
              false,
            ),
            freeCredit: "spent",
          };
        }
        log.warn("[copyshelf] generation refused: free credit in use");
        return {
          ok: false,
          code: "rate_limited",
          message: claim.message,
          freeCredit: "busy",
        };
      }
      activeClaim = claim.claim;
    }

    const endpoint = process.env.OPENLLM_ENDPOINT?.trim();
    const apiKey = process.env.OPENLLM_API_KEY?.trim();

    let outcome: AttemptOutcome | undefined;
    /**
     * The credit verdict carried on a post-claim failure return, decided when
     * the finally settles the claim (every post-claim failure has a claim to
     * settle). Undefined on Pro paths and on refusals that never claimed.
     */
    let failureFreeCredit: GenerationFailure["freeCredit"];
    /** The not-configured refusal is built inside the try but returned after the finally, so the settle decides its verdict. */
    let earlyFailure: { code: "not_configured"; message: string } | undefined;
    /** Set when the late-settlement guard replaced the outcome: the verdict then comes from the fresh inspect, not from this request's settle. */
    let lateGuardFired = false;
    /** The inspect result at the guard site — null when the inspect itself errored. */
    let lateInspectState: FreeCreditState | null = null;
    try {
      if (!endpoint || !apiKey) {
        // Detail stays in the server log; the browser gets plain, non-technical wording.
        log.error(
          "[copyshelf] generate called without model credentials configured",
        );
        earlyFailure = {
          code: "not_configured",
          message:
            "CopyShelf isn't connected to its writing service yet, so it can't write your copy right now. The generator goes live shortly — nothing was generated.",
        };
      } else {
        const model = resolveModel();
        const baseMessage = buildUserMessage(data);

        // The validation path (format gate, post-generation fact check, one retry,
        // safe failure) lives in ~/lib/generation-core and is unit-tested there.
        // The loop only ever hands back copy that passed both gates, so failing
        // copy can never reach the user; nothing is saved for a rejected attempt,
        // and the credit claim is released in the finally below so a failed or
        // rejected generation never spends the account's one free generation.
        // The save itself happens below, only after a free request's claim is
        // confirmed still held — see the late-settlement guard there.
        outcome = await runGenerationAttempts({
          log,
          baseMessage,
          productName: data.productName,
          category: data.category || undefined,
          rawNotes: data.rawNotes,
          call: (userMessage) =>
            callModel({ endpoint, apiKey, model, userMessage, log }),
        });

        if (outcome.ok) {
          if (activeClaim) {
            // The owner's merge blocker (2026-11-25): for a free account the
            // credit spend and the history save are ONE statement, conditional
            // on this request's claim row — `spendAndSaveGeneration`. A
            // committed statement means the credit is spent AND the copy is in
            // History, so a process dying between the two can no longer leave
            // the claim spent with nothing saved.
            const spent = await spendAndSaveGeneration(
              db,
              activeClaim,
              account.id,
              data,
              outcome.copy,
              log,
            );
            if (!spent.held) {
              // The late-settlement guard. The statement affected zero rows:
              // this request's claim was reclaimed as stale while the model
              // call ran (or the statement failed, which also reports "not
              // held" and releases the claim in the finally for a retry), so a
              // newer request owns the account's one generation and this late
              // success must neither save a second row nor deliver copy as if
              // it had spent the credit. Fail closed — an error checking the
              // claim counts as not held.
              log.warn(
                `[copyshelf] late free generation refused: its claim was reclaimed while the model ran (${String(account.id)})`,
              );
              lateInspectState = await inspectFreeCredit(db, account.id).catch(
                () => null,
              );
              lateGuardFired = true;
              outcome = {
                ok: false,
                kind: "rejected",
                reason: "format",
                problem: "claim reclaimed while generating",
                message:
                  lateInspectState && lateInspectState.credit === "spent"
                    ? lateInspectState.message
                    : FREE_CREDIT_RECLAIMED_MESSAGE,
              };
            }
          } else {
            // Pro: no free claim to spend — save best-effort as before. The
            // save never throws: a storage problem must not cost the merchant
            // the copy that is already on its way to their screen.
            await saveGeneration(db, account.id, data, outcome.copy, log);
          }
        }
      }
    } finally {
      // The atomic statement has already marked a successful free spend (the
      // success settle below re-affirms it — same state, never an undo); any
      // failure (model error, rejected output, timeout, nothing configured,
      // a spend-and-save statement that reported "not held") releases the
      // claim — the credit is only ever spent together with its saved result.
      // The settle's own outcome decides the verdict a failure return carries:
      // released only when the release statement actually ran, unknown when it
      // errored (the server cannot say), and at the late-settlement guard the
      // fresh inspect decides — this request's claim no longer exists to
      // release.
      if (activeClaim) {
        const success = !earlyFailure && outcome?.ok === true;
        const settled = await settleFreeGeneration(
          db,
          activeClaim,
          success ? "success" : "failure",
          log,
        );
        if (!success) {
          if (lateGuardFired) {
            failureFreeCredit =
              lateInspectState === null
                ? "unknown"
                : lateInspectState.credit === "spent"
                  ? "spent"
                  : lateInspectState.credit === "busy"
                    ? "busy"
                    : "released";
          } else {
            failureFreeCredit = settled ? "released" : "unknown";
          }
        }
      }
    }

    if (earlyFailure) {
      return {
        ok: false,
        code: earlyFailure.code,
        message: earlyFailure.message,
        freeCredit: failureFreeCredit,
      };
    }

    if (outcome?.ok) {
      return {
        ok: true,
        copy: outcome.copy,
        analysis: {
          model: resolveModel(),
          attempts: outcome.attempts,
          descriptionWords: wordCount(outcome.copy.description),
        },
      };
    }
    if (outcome && outcome.kind === "model_error") {
      return { ok: false, code: "model_error", message: outcome.message, freeCredit: failureFreeCredit };
    }
    // Safe failure for both rejection reasons; the message distinguishes a
    // format problem from notes too thin to support honest copy (F1).
    return {
      ok: false,
      code: "bad_output",
      message:
        outcome && outcome.kind === "rejected"
          ? outcome.message
          : "The writing service had a problem, so nothing was generated. Please try again.",
      freeCredit: failureFreeCredit,
    };
}

export const generateCopy = createServerFn({ method: "POST" })
  // Parse inside the handler so malformed requests also receive and log an ID.
  .inputValidator((data: unknown) => data)
  .handler(async ({ data: raw }): Promise<GenerationResult> => {
    const { requestId, log } = await beginRequest("generation");
    let data: GenerationInput;
    try {
      data = parseInput(raw);
    } catch (error) {
      log.warn("generation input refused", {
        stage: "input_validation",
        reason: error instanceof Error ? error.message : "invalid input",
      });
      await setRefusalStatus(400, log);
      return {
        ok: false,
        code: "invalid_input",
        message: error instanceof Error ? error.message : "Invalid request.",
        requestId,
      };
    }

    try {
      const result = await performGeneration(data, log);
      if (result.ok) {
        log.info("generation completed", { outcome: "generated", attempts: result.analysis.attempts });
      } else {
        log.warn("generation refused", {
          outcome: "refused",
          code: result.code,
          used: result.used,
          cap: result.cap,
          freeCredit: result.freeCredit,
        });
      }
      return { ...result, requestId };
    } catch (error) {
      log.error("generation failed unexpectedly", error, { stage: "handler" });
      await setRefusalStatus(500, log);
      return {
        ok: false,
        code: "model_error",
        message: "Something went wrong while writing your copy. Please try again in a moment.",
        requestId,
      };
    }
  });
