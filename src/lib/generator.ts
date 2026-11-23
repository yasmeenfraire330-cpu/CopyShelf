import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import {
  accountCapFailure,
  resolveGenerationAllowance,
} from "~/lib/accounts/quota";
import { saveGeneration } from "~/lib/accounts/save";
import { resolveSessionUser } from "~/lib/accounts/server";
import {
  type ModelReply,
  runGenerationAttempts,
  wordCount,
} from "~/lib/generation-core";
import {
  limitMessage,
  reserveGenerationSlot,
  reserveSiteSlot,
} from "~/lib/rate-limit";
import {
  TONES,
  type CopyBlocks,
  type GenerationInput,
  type ToneId,
} from "~/lib/tones";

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
 */

export type GenerationSuccess = {
  ok: true;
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
  | "account_cap";

export type GenerationFailure = {
  ok: false;
  code: GenerationFailureCode;
  message: string;
  /**
   * Present only on `account_cap`: the caller's own numbers for the day and
   * which plan they are on, so the UI can show the upgrade panel for a free
   * account and the plain message for a Pro account hitting its abuse guard.
   */
  used?: number;
  cap?: number;
  isPro?: boolean;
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
  "description": "string, 100 to 150 words, 2-3 short paragraphs separated by \\n\\n",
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
    const detail = await response.text().catch(() => "");
    console.error(
      `[copyshelf] model request failed: ${String(response.status)} ${detail.slice(0, 300)}`,
    );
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
  } catch {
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
    return {
      error: "The writing service returned an empty reply. Please try again.",
    };
  }
  return { content };
}

/**
 * Identify the caller for the in-memory limiter. Behind the platform's proxy the
 * real address is in `x-forwarded-for`, so ask h3 for that variant; if it can't be
 * read we fall back to a single shared bucket rather than failing the request.
 */
async function callerKey(): Promise<string> {
  try {
    const { getRequestIP } = await import("@tanstack/react-start/server");
    const ip = getRequestIP({ xForwardedFor: true });
    return ip?.trim() || "unknown";
  } catch (error) {
    console.error(
      "[copyshelf] could not read caller address for rate limiting",
      error,
    );
    return "unknown";
  }
}

/** Set the wire status for refusals so bots and monitors see a real 429. */
async function setRefusalStatus(status: number): Promise<void> {
  try {
    const { setResponseStatus } = await import("@tanstack/react-start/server");
    setResponseStatus(status);
  } catch (error) {
    console.error("[copyshelf] could not set response status", error);
  }
}

export const generateCopy = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => parseInput(data))
  .handler(async ({ data }): Promise<GenerationResult> => {
    // Cost guard first: it must hold whether or not the model is reachable, and it
    // must never let a burst of requests through to the paid provider.
    //
    // Signed-in merchants are governed by their account's daily allowance (and the
    // site-wide ceiling); anonymous visitors stay on the per-IP limiter. Resolving
    // the session is best-effort: no database or a bad cookie simply means
    // "anonymous", never an error for the visitor.
    const account = isDatabaseConfigured() ? await resolveSessionUser() : null;

    if (account) {
      let allowance;
      try {
        allowance = await resolveGenerationAllowance({ db, user: account });
      } catch (error) {
        // Refuse rather than uncap when the allowance can't be checked.
        console.error("[copyshelf] could not check account allowance", error);
        await setRefusalStatus(429);
        return {
          ok: false,
          code: "rate_limited",
          message:
            "We couldn't confirm your account's allowance just now, so nothing was generated. Please try again in a moment.",
        };
      }

      if (!allowance.allowed) {
        console.warn(
          `[copyshelf] generation refused: account daily cap reached (${String(allowance.used)}/${String(allowance.cap)})`,
        );
        await setRefusalStatus(429);
        return accountCapFailure(allowance, account.isPro);
      }

      const siteDecision = reserveSiteSlot();
      if (!siteDecision.allowed) {
        console.warn(
          `[copyshelf] generation refused by site-wide limit (wait=${String(siteDecision.retryAfterMinutes)}m)`,
        );
        await setRefusalStatus(429);
        return {
          ok: false,
          code: "rate_limited",
          message: limitMessage(siteDecision),
        };
      }
    } else {
      const visitor = await callerKey();
      const decision = reserveGenerationSlot(visitor);
      if (!decision.allowed) {
        console.warn(
          `[copyshelf] generation refused by rate limit (scope=${decision.scope}, wait=${String(decision.retryAfterMinutes)}m)`,
        );
        await setRefusalStatus(429);
        return {
          ok: false,
          code: "rate_limited",
          message: limitMessage(decision),
        };
      }
    }

    const endpoint = process.env.OPENLLM_ENDPOINT?.trim();
    const apiKey = process.env.OPENLLM_API_KEY?.trim();

    if (!endpoint || !apiKey) {
      // Detail stays in the server log; the browser gets plain, non-technical wording.
      console.error(
        "[copyshelf] generate called without model credentials configured",
      );
      return {
        ok: false,
        code: "not_configured",
        message:
          "CopyShelf isn't connected to its writing service yet, so it can't write your copy right now. The generator goes live shortly — nothing was generated.",
      };
    }

    const model = resolveModel();
    const baseMessage = buildUserMessage(data);

    // The validation path (format gate, post-generation fact check, one retry,
    // safe failure) lives in ~/lib/generation-core and is unit-tested there.
    // The loop only ever hands back copy that passed both gates, so failing
    // copy can never reach the user; nothing is saved for a rejected attempt,
    // so a rejected attempt never counts against the account's daily cap.
    const outcome = await runGenerationAttempts({
      baseMessage,
      productName: data.productName,
      category: data.category || undefined,
      rawNotes: data.rawNotes,
      call: (userMessage) =>
        callModel({ endpoint, apiKey, model, userMessage }),
      // Saved for signed-in merchants only, and only after a validated success.
      // saveGeneration never throws: a storage problem must not cost the
      // merchant the copy that is already on its way to their screen.
      onSave: account
        ? (copy) => saveGeneration(db, account.id, data, copy)
        : undefined,
    });

    if (outcome.ok) {
      return {
        ok: true,
        copy: outcome.copy,
        analysis: {
          model,
          attempts: outcome.attempts,
          descriptionWords: wordCount(outcome.copy.description),
        },
      };
    }
    if (outcome.kind === "model_error") {
      return { ok: false, code: "model_error", message: outcome.message };
    }
    // Safe failure for both rejection reasons; the message distinguishes a
    // format problem from notes too thin to support honest copy (F1).
    return { ok: false, code: "bad_output", message: outcome.message };
  });
