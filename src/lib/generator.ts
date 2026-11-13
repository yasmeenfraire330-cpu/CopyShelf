import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import { accountCapFailure, resolveGenerationAllowance } from "~/lib/accounts/quota";
import { saveGeneration } from "~/lib/accounts/save";
import { resolveSessionUser } from "~/lib/accounts/server";
import { limitMessage, reserveGenerationSlot, reserveSiteSlot } from "~/lib/rate-limit";

/**
 * CopyShelf generation layer.
 *
 * Everything that touches a secret lives inside a `createServerFn` handler, so it
 * only ever runs on the server. The model endpoint and key are read from
 * `process.env` at call time (never from a .env file, never sent to the client).
 *
 * There is deliberately no fallback copy: if the model is unreachable or not
 * configured, the caller gets a typed error and the UI says so plainly.
 */

export type ToneId = "confident" | "friendly" | "technical" | "playful";

export const TONES: { id: ToneId; label: string; hint: string }[] = [
  { id: "confident", label: "Confident & premium", hint: "Assured, understated, no hype" },
  { id: "friendly", label: "Friendly & casual", hint: "Warm, everyday, like a shop owner talking" },
  { id: "technical", label: "Technical & precise", hint: "Spec-led, matter-of-fact, for considered buyers" },
  { id: "playful", label: "Playful", hint: "Light and witty, still clear" },
];

export type GenerationInput = {
  productName: string;
  category: string;
  rawNotes: string;
  targetCustomer: string;
  tone: ToneId;
  includeWords: string;
};

export type CopyBlocks = {
  title: string;
  bullets: string[];
  description: string;
  metaDescription: string;
};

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
const MAX_ATTEMPTS = 2; // one initial call plus one retry
const REQUEST_TIMEOUT_MS = 90_000;
const DESCRIPTION_MIN_WORDS = 100;
const DESCRIPTION_MAX_WORDS = 150;
const TITLE_MAX = 60;
const META_MAX = 155;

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

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Cut to `limit` characters without slicing a word in half where possible. */
function clampText(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  const hard = clean.slice(0, limit);
  const lastSpace = hard.lastIndexOf(" ");
  const cut = lastSpace > limit * 0.6 ? hard.slice(0, lastSpace) : hard;
  return cut.replace(/[\s,;:.\-–—]+$/, "").trim();
}

function coerceBullets(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "text" in item) {
        const text = (item as { text: unknown }).text;
        if (typeof text === "string") return text;
      }
      return "";
    })
    .map((item) => item.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim())
    .filter((item) => item.length > 0);
  if (items.length < 5) return null;
  return items.slice(0, 5);
}

/** Pull the first JSON object out of a model reply (tolerates fences/preamble). */
function extractJson(raw: string): unknown {
  const text = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

type ParsedCopy =
  | { ok: true; copy: CopyBlocks }
  | { ok: false; problem: string };

function parseCopy(raw: string): ParsedCopy {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") {
    return { ok: false, problem: "reply was not a JSON object" };
  }
  const record = data as Record<string, unknown>;
  const titleRaw = typeof record.title === "string" ? record.title : "";
  const descriptionRaw = typeof record.description === "string" ? record.description : "";
  const metaRaw =
    typeof record.metaDescription === "string"
      ? record.metaDescription
      : typeof record.meta_description === "string"
        ? record.meta_description
        : "";
  const bullets = coerceBullets(record.bullets);

  if (!titleRaw.trim()) return { ok: false, problem: "missing title" };
  if (!bullets) return { ok: false, problem: "bullets were not exactly 5 usable lines" };
  if (!descriptionRaw.trim()) return { ok: false, problem: "missing description" };
  if (!metaRaw.trim()) return { ok: false, problem: "missing metaDescription" };

  const description = descriptionRaw
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");

  const words = wordCount(description);
  if (words < DESCRIPTION_MIN_WORDS || words > DESCRIPTION_MAX_WORDS) {
    return { ok: false, problem: `description was ${String(words)} words` };
  }

  return {
    ok: true,
    copy: {
      title: clampText(titleRaw, TITLE_MAX),
      bullets,
      description,
      metaDescription: clampText(metaRaw, META_MAX),
    },
  };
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
    throw new Error("Add a bit more detail in the product notes (a few words about what it is).");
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

type ModelReply = { content: string } | { error: string };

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
      return { error: "The writing service took too long to answer. Please try again." };
    }
    return { error: "We couldn't reach the writing service. Please try again in a moment." };
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error(
      `[copyshelf] model request failed: ${String(response.status)} ${detail.slice(0, 300)}`,
    );
    if (response.status === 401 || response.status === 403) {
      return { error: "We couldn't sign in to our writing service, so nothing was generated." };
    }
    if (response.status === 429) {
      return { error: "The writing service is busy right now. Give it a moment and try again." };
    }
    return { error: "The writing service had a problem, so nothing was generated. Please try again." };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { error: "The writing service sent something we couldn't read. Please try again." };
  }

  const choices = (payload as { choices?: unknown }).choices;
  const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined;
  const message = first?.message as { content?: unknown } | undefined;
  const content = typeof message?.content === "string" ? message.content : "";
  if (!content.trim()) {
    return { error: "The writing service returned an empty reply. Please try again." };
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
    console.error("[copyshelf] could not read caller address for rate limiting", error);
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
        return { ok: false, code: "rate_limited", message: limitMessage(siteDecision) };
      }
    } else {
      const visitor = await callerKey();
      const decision = reserveGenerationSlot(visitor);
      if (!decision.allowed) {
        console.warn(
          `[copyshelf] generation refused by rate limit (scope=${decision.scope}, wait=${String(decision.retryAfterMinutes)}m)`,
        );
        await setRefusalStatus(429);
        return { ok: false, code: "rate_limited", message: limitMessage(decision) };
      }
    }

    const endpoint = process.env.OPENLLM_ENDPOINT?.trim();
    const apiKey = process.env.OPENLLM_API_KEY?.trim();

    if (!endpoint || !apiKey) {
      // Detail stays in the server log; the browser gets plain, non-technical wording.
      console.error("[copyshelf] generate called without model credentials configured");
      return {
        ok: false,
        code: "not_configured",
        message:
          "CopyShelf isn't connected to its writing service yet, so it can't write your copy right now. The generator goes live shortly — nothing was generated.",
      };
    }

    const model = resolveModel();
    const baseMessage = buildUserMessage(data);
    let userMessage = baseMessage;
    let lastProblem = "";

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const reply = await callModel({ endpoint, apiKey, model, userMessage });
      if ("error" in reply) {
        return { ok: false, code: "model_error", message: reply.error };
      }

      const parsed = parseCopy(reply.content);
      if (parsed.ok) {
        // Saved for signed-in merchants only, and only after a validated success.
        // saveGeneration never throws: a storage problem must not cost the
        // merchant the copy that is already on its way to their screen.
        if (account) {
          await saveGeneration(db, account.id, data, parsed.copy);
        }
        return {
          ok: true,
          copy: parsed.copy,
          analysis: {
            model,
            attempts: attempt,
            descriptionWords: wordCount(parsed.copy.description),
          },
        };
      }

      lastProblem = parsed.problem;
      console.warn(`[copyshelf] attempt ${String(attempt)} rejected: ${parsed.problem}`);
      // One clean retry with the requirements restated, rather than shipping
      // off-spec copy or calling the merchant's input at fault.
      userMessage = `${baseMessage}\n\nYour previous reply could not be used (${parsed.problem}). Reply again with ONLY the JSON object: exactly 5 bullets, a description of ${String(DESCRIPTION_MIN_WORDS)}-${String(DESCRIPTION_MAX_WORDS)} words, a title of at most ${String(TITLE_MAX)} characters and a meta description of at most ${String(META_MAX)} characters.`;
    }

    return {
      ok: false,
      code: "bad_output",
      message: `The model's reply didn't match the required format (${lastProblem}). Try generating again — rewording the notes slightly usually helps.`,
    };
  });
