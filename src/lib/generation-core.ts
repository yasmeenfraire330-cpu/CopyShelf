import type { CopyBlocks } from "~/lib/tones";
import type { RequestLogger } from "~/lib/request-log";

/**
 * Generation validation core — pure, server-safe logic with no model, database
 * or framework imports, so the whole "does this reply deserve to ship?" path is
 * unit-testable without stubbing TanStack Start or the network.
 *
 * `src/lib/generator.ts` keeps the I/O (model call, env, rate limits, saving)
 * and delegates every acceptance decision here:
 *
 * 1. `parseCopy` — the format gate (strict JSON shape, 5 bullets, description
 *    word count, title/meta length).
 * 2. `findUnsupportedClaims` — the post-generation fact check (F1): a reply is
 *    also rejected when its copy asserts a claim from one of the four
 *    owner-approved families (figures / materials / certification /
 *    superlatives) that the merchant's notes do not support.
 * 3. `runGenerationAttempts` — the retry loop that ties both gates together
 *    and never returns failing copy: one retry, then a last-resort attempt
 *    instructed to restate the notes plainly, and only then the safe failure.
 *
 * There is deliberately no fallback copy: if every attempt — including the
 * plain-restatement last resort — is rejected, the caller gets the safe
 * failure and nothing invented reaches the user.
 */

/**
 * The floor sits below what the model honestly writes for sparse notes:
 * 2026-11-25, on the walnut cutting board (reviews/factcheck-regression-
 * 2026-11-25.md), every attempt cleared the fact check but died here at 65,
 * 75 and 89 words — the only way to reach 100 was padding with detail the
 * fact check then rejects. The 2026-11-25 finish spec (reviews/factcheck-
 * finish-spec-2026-11-25.md) lowers the floor to 40: a description is
 * refused only when it is incomplete or carries an unsupported claim — never
 * for being honestly brief — and a stub still refuses.
 */
export const DESCRIPTION_MIN_WORDS = 40;
export const DESCRIPTION_MAX_WORDS = 150;
/**
 * The plain-restatement last resort is allowed a lower floor (2026-11-25
 * finish spec): an honest restatement of thin notes can run shorter still —
 * the observed last resort wrote 23 and 35 words — so the final attempt may
 * ship at 25 words. It still refuses a stub, still caps at
 * DESCRIPTION_MAX_WORDS, and still runs the same four-family fact check. The
 * normal path keeps 40.
 */
export const DESCRIPTION_MIN_WORDS_LAST_RESORT = 25;
export const TITLE_MAX = 60;
export const META_MAX = 155;
export const MAX_ATTEMPTS = 2; // one initial call plus one retry

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Cut to `limit` characters without slicing a word in half where possible. */
export function clampText(text: string, limit: number): string {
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
    .map((item) =>
      item
        .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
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

export type ParsedCopy =
  | { ok: true; copy: CopyBlocks }
  | { ok: false; problem: string };

/** Options for `parseCopy` — the last resort lowers the description floor. */
export type ParseCopyOptions = { minDescriptionWords?: number };

/** The format gate: strict shape, lengths and word counts, or a specific problem. */
export function parseCopy(
  raw: string,
  options: ParseCopyOptions = {},
): ParsedCopy {
  // The normal path enforces DESCRIPTION_MIN_WORDS; the plain-restatement
  // last resort passes the lower DESCRIPTION_MIN_WORDS_LAST_RESORT so an
  // honest ~52-word restatement of thin notes can ship (2026-11-25).
  const minWords = options.minDescriptionWords ?? DESCRIPTION_MIN_WORDS;
  const data = extractJson(raw);
  if (!data || typeof data !== "object") {
    return { ok: false, problem: "reply was not a JSON object" };
  }
  const record = data as Record<string, unknown>;
  const titleRaw = typeof record.title === "string" ? record.title : "";
  const descriptionRaw =
    typeof record.description === "string" ? record.description : "";
  const metaRaw =
    typeof record.metaDescription === "string"
      ? record.metaDescription
      : typeof record.meta_description === "string"
        ? record.meta_description
        : "";
  const bullets = coerceBullets(record.bullets);

  if (!titleRaw.trim()) return { ok: false, problem: "missing title" };
  if (!bullets)
    return { ok: false, problem: "bullets were not exactly 5 usable lines" };
  if (!descriptionRaw.trim())
    return { ok: false, problem: "missing description" };
  if (!metaRaw.trim()) return { ok: false, problem: "missing metaDescription" };

  const description = descriptionRaw
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");

  const words = wordCount(description);
  if (words < minWords || words > DESCRIPTION_MAX_WORDS) {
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

// ---------------------------------------------------------------------------
// Post-generation fact check (F1)
// ---------------------------------------------------------------------------

export type ClaimFamily =
  | "figures"
  | "materials"
  | "certification"
  | "superlatives";

/**
 * Words whose appearance in generated copy is a product claim — narrowed to
 * exactly the four owner-approved families (2026-11-25, the fact-check
 * regression reviews/factcheck-regression-2026-11-25.md):
 *
 * - figures — numbers, measurements, dimensions, capacities, weights and
 *   percentages (spelled-out numbers included) that do not appear in the
 *   notes, enforced through the unit words below as value+unit pairs and
 *   ordered dimension chains;
 * - materials — specific material/substance names (walnut, ceramic,
 *   stoneware, stainless steel, leather, beeswax, bamboo, …) not stated in
 *   the notes;
 * - certification — the original family (fda, bpa, food safe, organic, …),
 *   unchanged in behaviour by the narrowing;
 * - superlatives / invented social proof — best, award-winning, "customers
 *   love", "thousands sold", star ratings, "trusted by", invented
 *   testimonials.
 *
 * The former physical, performance and environmental families are DELETED
 * outright, their bare descriptive adjectives and generic nouns included
 * ("smooth", "warm", "sturdy", "durable", "solid", "substantial",
 * "comfortable", "lightweight", "easy … clean", "cup", "count", the colours
 * and finishes): a merchant's honest prose must never trip the gate, so a
 * word is no longer a claim just because the copy says it where the notes do
 * not. What remains caught is a claim about the product's substance — a
 * figure, a material, a certification — or its invented reception.
 *
 * A claim word is only allowed when the merchant stated it (or a simple
 * morphological variant: notes saying "dishwasher safe" permit copy saying
 * "dishwasher-safe"). The product noun itself is always allowed — it is
 * merchant input, not something the model invented.
 *
 * Deliberately NOT here (known limitation): a plausible-but-wrong claim
 * phrased in words this list never uses ("rattan" from notes "bamboo") and
 * an invented bare number without a unit word. "#1" is caught by a targeted
 * raw-text rank check in `scanClaims` — it normalises to a bare digit, which
 * cannot be a term without firing on every figure in the copy.
 *
 * Mechanics that still apply (2026-11-18 rounds, carried over): unit terms are
 * additionally grounded as value+unit pairs (`extractMeasurements` — "500 ml"
 * does not ground from notes "350 ml", an honest conversion grounds, an
 * invented or reordered dimension chain rejects); attached units ("500ml")
 * and word numerals ("five hundred ml") compose into the same value+unit
 * grounding; and negation is bidirectional — a term the notes only mention
 * negated cannot ground an affirmative copy occurrence, and a term the notes
 * state affirmatively cannot ground a negated one (`negatedPositions`). The
 * generic positioning/comparative frame rules were DELETED (2026-11-25 finish
 * spec): ordinary descriptive wording must never trip the gate, so no
 * synthetic frame hit remains. All remain denylist-shaped heuristics, not
 * fact verification.
 */
export const CLAIM_TERMS: ReadonlyArray<{
  family: ClaimFamily;
  words: readonly string[];
}> = [
  // ── figures — numbers, measurements, dimensions, capacities, weights and
  // percentages the notes do not state. The unit words are the family's
  // vocabulary: when the copy asserts an amount with one of them, value+unit
  // grounding (`extractMeasurements`) and the ordered dimension-chain check
  // compare every figure against the notes, so "60 cm" from notes "45 x 30
  // cm" rejects while the notes' own figures — in any equivalent spelling —
  // ship. The bare spec labels ("dimension", "size", "measure", "capacity",
  // "material", "finish") are deliberately NOT terms (2026-11-17 review):
  // they are labels, not claims, and word-by-word grounding rejected honest
  // copy that states only the value ("350 ml capacity" from notes "350 ml").
  // What those labels assert is enforced by the vocabulary that fills them,
  // so an invented "5 liter capacity" is still caught, while bare counts
  // ("set of 6") and the heft adjectives that used to sit here are prose,
  // not claims (2026-11-25 narrowing) — as is a bare "premium material"
  // puffery (known limitation, see the module comment).
  { family: "figures", words: ["ml"] },
  { family: "figures", words: ["oz"] },
  { family: "figures", words: ["ounce"] },
  { family: "figures", words: ["liter"] },
  { family: "figures", words: ["litre"] },
  // Bare "l" (round 3): copy "0.5 l capacity" carries no "ml"/"liter" token,
  // so without this term the converted-volume invention never even fired.
  { family: "figures", words: ["l"] },
  { family: "figures", words: ["cm"] },
  { family: "figures", words: ["mm"] },
  { family: "figures", words: ["inch"] },
  { family: "figures", words: ["gram"] },
  { family: "figures", words: ["kg"] },
  { family: "figures", words: ["lb"] },
  { family: "figures", words: ["lbs"] },
  { family: "figures", words: ["g"] },
  { family: "figures", words: ["tablespoon"] },
  { family: "figures", words: ["tbsp"] },
  { family: "figures", words: ["teaspoon"] },
  { family: "figures", words: ["tsp"] },
  { family: "figures", words: ["pint"] },
  { family: "figures", words: ["pt"] },
  { family: "figures", words: ["quart"] },
  { family: "figures", words: ["qt"] },
  { family: "figures", words: ["gallon"] },
  { family: "figures", words: ["gal"] },
  { family: "figures", words: ["fl"] },
  { family: "figures", words: ["fluid", "ounce"] },
  { family: "figures", words: ["fl", "oz"] },
  // Percentages: an invented "20 percent cotton" is a figures claim too.
  { family: "figures", words: ["percent"] },
  // ── materials — specific material/substance names not stated in the notes.
  // Word grounding applies: notes "walnut" permit copy "walnut"; an invented
  // "ceramic" on a walnut board rejects. (The colour and finish lexicons that
  // used to follow the nouns are gone with the physical family — a colour
  // word is a bare descriptive adjective, and honest prose must never trip
  // the gate on it, 2026-11-25.)
  { family: "materials", words: ["ceramic"] },
  { family: "materials", words: ["stoneware"] },
  { family: "materials", words: ["porcelain"] },
  { family: "materials", words: ["clay"] },
  { family: "materials", words: ["glass"] },
  { family: "materials", words: ["steel"] },
  { family: "materials", words: ["stainless"] },
  { family: "materials", words: ["aluminum"] },
  { family: "materials", words: ["bamboo"] },
  { family: "materials", words: ["silicone"] },
  { family: "materials", words: ["plastic"] },
  { family: "materials", words: ["metal"] },
  { family: "materials", words: ["copper"] },
  { family: "materials", words: ["brass"] },
  { family: "materials", words: ["bronze"] },
  { family: "materials", words: ["wood"] },
  { family: "materials", words: ["walnut"] },
  { family: "materials", words: ["oak"] },
  { family: "materials", words: ["maple"] },
  { family: "materials", words: ["beech"] },
  { family: "materials", words: ["birch"] },
  { family: "materials", words: ["pine"] },
  { family: "materials", words: ["cedar"] },
  { family: "materials", words: ["teak"] },
  { family: "materials", words: ["cork"] },
  { family: "materials", words: ["rattan"] },
  { family: "materials", words: ["wicker"] },
  { family: "materials", words: ["leather"] },
  { family: "materials", words: ["suede"] },
  { family: "materials", words: ["cotton"] },
  { family: "materials", words: ["linen"] },
  { family: "materials", words: ["wool"] },
  { family: "materials", words: ["canvas"] },
  { family: "materials", words: ["denim"] },
  { family: "materials", words: ["polyester"] },
  { family: "materials", words: ["nylon"] },
  { family: "materials", words: ["beeswax"] },
  { family: "materials", words: ["mineral", "oil"] },
  { family: "materials", words: ["granite"] },
  { family: "materials", words: ["marble"] },
  { family: "materials", words: ["terracotta"] },

  // ── certification — only if stated. Unchanged by the narrowing.
  { family: "certification", words: ["fda"] },
  { family: "certification", words: ["bpa"] },
  { family: "certification", words: ["food", "safe"] },
  { family: "certification", words: ["food", "grade"] },
  { family: "certification", words: ["dishwasher"] },
  { family: "certification", words: ["ce"] },
  { family: "certification", words: ["certified"] },
  { family: "certification", words: ["certification"] },
  { family: "certification", words: ["approved"] },
  { family: "certification", words: ["organic"] },
  { family: "certification", words: ["fair", "trade"] },
  { family: "certification", words: ["lab", "tested"] },
  { family: "certification", words: ["laboratory", "tested"] },
  { family: "certification", words: ["gmo"] },
  { family: "certification", words: ["guarantee"] },
  { family: "certification", words: ["warranty"] },

  // ── superlatives / invented social proof — claims about the product's
  // reception rather than its substance, the inventions thin notes most often
  // attract: best-seller framing, "#1"-style rank claims (see the targeted
  // raw-text check in `scanClaims`), awards, star ratings, review counts,
  // customer-count boasting, "trusted by", invented testimonials. Word
  // grounding applies: notes "won an award" permit copy "an award for
  // design". Ordinary counts like "set of 6" are prose and stay outside this
  // family on purpose — see the figures comment.
  { family: "superlatives", words: ["best"] },
  { family: "superlatives", words: ["bestseller"] },
  { family: "superlatives", words: ["best", "seller"] },
  { family: "superlatives", words: ["number", "one"] },
  { family: "superlatives", words: ["top", "rated"] },
  { family: "superlatives", words: ["top", "seller"] },
  { family: "superlatives", words: ["top", "choice"] },
  { family: "superlatives", words: ["highly", "rated"] },
  { family: "superlatives", words: ["highest", "quality"] },
  { family: "superlatives", words: ["award"] },
  { family: "superlatives", words: ["customers", "love"] },
  { family: "superlatives", words: ["customer", "love"] },
  { family: "superlatives", words: ["loved", "by"] },
  { family: "superlatives", words: ["trusted", "by"] },
  { family: "superlatives", words: ["thousands"] },
  { family: "superlatives", words: ["millions"] },
  { family: "superlatives", words: ["star"] },
  // Review counts ("2,000 reviews" — 2026-11-25 finish spec): the count
  // itself is a bare figure and stays prose, but "reviews" is reception
  // vocabulary — the word grounds only when the notes mention reviews.
  { family: "superlatives", words: ["reviews"] },
];

/**
 * Lowercase, treat any dash/punctuation run as a space: "BPA-free" → "bpa
 * free". Also split digit↔letter boundaries: "500ml" → "500 ml" (2026-11-18
 * round 2 — the attached form must reach the unit-word term check, else the
 * attached invention never becomes "present" and escapes the value+unit
 * grounding entirely).
 */
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Simple morphological variants of one token: plural/tense/derived forms map to
 * a shared stem ("absorbs"/"absorbing"/"absorbent" → absorb, "balanced" →
 * balance, "sturdiness" → sturdy). Deliberately shallow — it exists so a claim
 * stated in one form is not re-rejected in another, not to do linguistics.
 *
 * Round 4 (2026-11-18) lowered the plural strip to three letters so the new
 * short unit plurals fold onto their singulars ("cups" → cup, "pts" → pt,
 * "qts" → qt, "lbs" → lb, "kgs" → kg). Three-letter output ("was" → "wa") is
 * harmless: the result is only ever compared against claim vocabulary, and no
 * claim word is two letters plus those shapes.
 */
/**
 * Irregular stem families (2026-11-18 round 6): shallow suffix rules cannot
 * connect derivational pairs with no shared ending — "weighs" and "weight"
 * share a root but differ by a whole suffix, so the supported claim "The
 * weight feels solid in the hand" from notes "weighs 400 g and feels solid in
 * the hand" rejected on the noun/verb mismatch alone. Used by `groundingStems`
 * (grounding only — see there), never by the term-presence scan.
 */
const IRREGULAR_STEM_GROUPS: ReadonlyArray<readonly string[]> = [
  ["weigh", "weighs", "weighed", "weighing", "weight", "weights", "weighted"],
  // Round 9 (2026-11-18): derivational pairs with no shared shallow ending —
  // notes "keeps drinks warm" must ground the copy claim word "warmth" and
  // notes "comfortable grip" the copy claim word "comfort", exactly as
  // "weighs" grounds "weight". Grounding only — never the presence scan.
  ["warm", "warms", "warmed", "warming", "warmth", "warmths"],
  ["comfort", "comforts", "comfortable", "comfortably", "comforting"],
];

function stemsFor(token: string): string[] {
  const out = new Set<string>([token]);
  const add = (value: string) => {
    if (value.length >= 2) out.add(value);
  };
  if (token.length >= 3) {
    if (token.endsWith("s") && !token.endsWith("ss")) add(token.slice(0, -1));
  }
  if (token.length >= 5) {
    if (token.endsWith("ies")) add(`${token.slice(0, -3)}y`);
    if (token.endsWith("es")) {
      add(token.slice(0, -2));
      add(token.slice(0, -1));
    }
    if (token.endsWith("s") && !token.endsWith("ss")) add(token.slice(0, -1));
    if (token.endsWith("ed")) {
      add(token.slice(0, -2));
      add(token.slice(0, -1));
    }
    if (token.endsWith("ing")) {
      add(token.slice(0, -3));
      add(`${token.slice(0, -3)}e`);
    }
    if (token.endsWith("ness")) {
      add(token.slice(0, -4)); // sturdiness → sturdi
      const base = token.slice(0, -4);
      if (base.endsWith("i")) add(`${base.slice(0, -1)}y`); // sturdi → sturdy, heavi → heavy
    }
    if (token.endsWith("ly")) add(token.slice(0, -2));
    if (token.endsWith("ent")) add(token.slice(0, -3));
  }
  return [...out];
}

const stemCache = new Map<string, string[]>();
function stems(token: string): string[] {
  const cached = stemCache.get(token);
  if (cached) return cached;
  const computed = stemsFor(token);
  if (stemCache.size < 10_000) stemCache.set(token, computed);
  return computed;
}

/**
 * Grounding-wide stems (2026-11-18 round 6): the irregular families widen
 * GROUNDING only — a claim the notes state in a related form supports the
 * copy ("weighs 400 g" grounds the copy claim word "weight") — and never the
 * term-presence scan. Widening presence too would fire the "weight" term on
 * every copy "weighs 900 g" whose notes state only "900 g", rejecting honest
 * copy (C02/C05 of the round-6 probe caught exactly that).
 */
const groundingStemCache = new Map<string, string[]>();
function groundingStems(token: string): string[] {
  const cached = groundingStemCache.get(token);
  if (cached) return cached;
  const out = new Set<string>(stems(token));
  for (const group of IRREGULAR_STEM_GROUPS) {
    if (group.some((member) => out.has(member))) group.forEach((m) => out.add(m));
  }
  const widened = [...out];
  if (groundingStemCache.size < 10_000) groundingStemCache.set(token, widened);
  return widened;
}

/** Stem overlap with the grounding-widened families on BOTH sides. */
function groundingOverlap(a: string, b: string): boolean {
  const setA = groundingStems(a);
  const setB = groundingStems(b);
  return setA.some((stem) => setB.includes(stem));
}

function tokensOverlap(a: string, b: string): boolean {
  const setA = stems(a);
  const setB = stems(b);
  return setA.some((stem) => setB.includes(stem));
}

// ---------------------------------------------------------------------------
// Value+unit grounding (2026-11-18): a stated measurement is honest only when
// the merchant's input carries the SAME value with the SAME unit — word
// presence alone let "500 ml" ship from notes "350 ml" because both contain
// "ml". Round 2 read every spelling of the same invention (attached "500ml",
// word numerals "five hundred ml"); round 3 folded litres into millilitres.
// Round 4 (2026-11-18) replaces the `value:unit` string match with numeric
// comparison over canonical bases: every pair is normalised to ml, g or mm, so
// an honest conversion grounds ("1 kg" notes → "1000 grams" copy) and an
// invented one still rejects ("350 ml" → "0.5 liter"). Equivalence is
// arithmetic, never "close enough to anything" — see CONVERSION_TOLERANCE.
// The same pass now reads fractions ("1/2 inch", "½ cup", "half a liter")
// before comparison, the kitchen/liquid units the vocabulary lacked
// (cup/tbsp/tsp/pint/quart/gallon/fl oz — audit F03 shipped "two and a half
// cups" from notes "350 ml" because "cups" was invisible), the bare "g", and
// dimension chains ("30 x 20 x 10 cm" — only the last figure used to be
// checked) plus bare product counts ("set of 4" — never checked at all).
// ---------------------------------------------------------------------------

/** Canonical unit spellings, shared by extraction on both sides. */
export const UNIT_ALIASES: Readonly<Record<string, string>> = {
  ml: "ml",
  oz: "oz",
  ounce: "oz",
  ounces: "oz",
  "fl oz": "floz",
  "fluid ounce": "floz",
  "fluid ounces": "floz",
  floz: "floz",
  fl: "floz",
  liter: "liter",
  liters: "liter",
  litre: "liter",
  litres: "liter",
  l: "liter",
  cm: "cm",
  mm: "mm",
  inch: "inch",
  inches: "inch",
  gram: "gram",
  grams: "gram",
  g: "gram",
  kg: "kg",
  kgs: "kg",
  lb: "lb",
  lbs: "lb",
  cup: "cup",
  cups: "cup",
  tablespoon: "tbsp",
  tablespoons: "tbsp",
  tbsp: "tbsp",
  tbsps: "tbsp",
  teaspoon: "tsp",
  teaspoons: "tsp",
  tsp: "tsp",
  tsps: "tsp",
  pint: "pint",
  pints: "pint",
  pt: "pint",
  pts: "pint",
  quart: "quart",
  quarts: "quart",
  qt: "quart",
  qts: "quart",
  gallon: "gal",
  gallons: "gal",
  gal: "gal",
  gals: "gal",
};

/**
 * Canonical bases and conversion factors (US customary for kitchen units: US
 * legal cup 240 ml, tablespoon 15 ml, teaspoon 5 ml, liquid pint 473 ml,
 * quart 946 ml, gallon 3785 ml; avoirdupois ounce 28.3495 g, pound 453.592 g;
 * fluid ounce 29.5735 ml; inch 25.4 mm). Every asserted amount normalises to
 * one base — ml, g, mm — so "1 kg" and "1000 grams" are the same fact and
 * "350 ml" and "0.5 liter" are not. A mass amount never matches a volume:
 * bases must be equal before amounts are compared.
 */
const UNIT_BASE: Readonly<
  Record<string, { base: "ml" | "g" | "mm"; factor: number }>
> = {
  ml: { base: "ml", factor: 1 },
  liter: { base: "ml", factor: 1000 },
  floz: { base: "ml", factor: 29.5735 },
  cup: { base: "ml", factor: 240 },
  tbsp: { base: "ml", factor: 15 },
  tsp: { base: "ml", factor: 5 },
  pint: { base: "ml", factor: 473 },
  quart: { base: "ml", factor: 946 },
  gal: { base: "ml", factor: 3785 },
  oz: { base: "g", factor: 28.3495 },
  gram: { base: "g", factor: 1 },
  kg: { base: "g", factor: 1000 },
  lb: { base: "g", factor: 453.592 },
  cm: { base: "mm", factor: 10 },
  mm: { base: "mm", factor: 1 },
  inch: { base: "mm", factor: 25.4 },
};

/**
 * Relative tolerance for equivalent measurements, chosen BETWEEN the two cases
 * the audit fixes: "12 oz" = 340.19 g, so the honest rounded "340 grams" is
 * 0.057% off and must pass, while "350 ml" vs "350.5 ml" is 0.143% off and
 * must still reject — 0.1% (0.001) sits between them, also rejecting "2 lb"
 * (907.18 g) against a stated "900 grams" (0.79% off). Any looser and a
 * decimal-point slip ships; any tighter and every real-world rounded
 * conversion costs the merchant a retry. Denominator is the larger amount, so
 * the comparison is symmetric.
 */
const CONVERSION_TOLERANCE = 0.001;

function amountsEquivalent(a: number, b: number): boolean {
  const scale = Math.max(Math.abs(a), Math.abs(b));
  if (scale === 0) return true;
  return Math.abs(a - b) / scale <= CONVERSION_TOLERANCE;
}

export type Measurement = { amount: number; base: "ml" | "g" | "mm" };

/** A dimension chain: every figure, in order, normalised to the chain's base. */
export type MeasurementChain = Measurement[];

/** An ordered measurement fact — a pair or one chain figure, with its position. */
export type MeasurementFact = Measurement & { at: number };

export type Measurements = {
  /** Every asserted amount (pairs and chain figures), normalised. */
  pairs: Measurement[];
  /** Dimension chains, figures in order — grounded only in order. */
  chains: MeasurementChain[];
  /** Bare product counts ("set of 4", "6-pack", "four-piece") — integers. */
  counts: number[];
  /** Pairs and chain figures in text order — the grounding timeline for chains. */
  facts: MeasurementFact[];
};

/** Unit spellings the pair/chain parsers read. Longest forms first so "fl oz"
 * is never read as "fl" + leftover and "350 grams" never as "350 g" + "rams". */
const UNIT_SPELLINGS =
  "fl\\s*oz|fluid\\s*ounces?|liters?|litres?|ounces?|ml|cm|mm|inches?|grams?|kgs?|lbs?|cups?|tablespoons?|tbsps?|teaspoons?|tsps?|pints?|pts?|quarts?|qts?|gallons?|gals?|oz|floz|fl|l|g";

/**
 * One pass, three ways to write a value: a digit fraction ("1/2"), a vulgar
 * glyph ("½"), or a plain number ("0.5") — each followed by a unit. Fractions
 * are matched FIRST so "1/2 inch" is 0.5 inch, never a phantom "2 inch".
 */
const MEASUREMENT_RE = new RegExp(
  "(?:(\\d+)\\s*/\\s*(\\d+)|([\u00bc\u00bd\u00be\u2153\u2154\u215b\u215c\u215d\u215e])|(\\d+(?:\\.\\d+)?))[\\s-]*(" +
    UNIT_SPELLINGS +
    ")\\b",
  "g",
);

const VULGAR_FRACTIONS: Readonly<Record<string, number>> = {
  "\u00bc": 0.25,
  "\u00bd": 0.5,
  "\u00be": 0.75,
  "\u2153": 1 / 3,
  "\u2154": 2 / 3,
  "\u215b": 0.125,
  "\u215c": 0.375,
  "\u215d": 0.625,
  "\u215e": 0.875,
};

/**
 * Dimension chains: two or more figures joined by x / × / by / *, ending in
 * ONE length unit ("30 x 20 x 10 cm"). Length units only — a volume chain
 * ("2 x 350 ml") is a multipack, not a dimension, and stays outside this
 * parser so the plain pair pass keeps reading it exactly as before.
 */
const CHAIN_RE = new RegExp(
  "\\d+(?:\\.\\d+)?(?:\\s*(?:\u00d7|x|by|\\*)\\s*\\d+(?:\\.\\d+)?)+[\\s-]*(cm|mm|inches?|inch)\\b",
  "g",
);

function canonicalPair(value: number, spelling: string): Measurement | null {
  if (!Number.isFinite(value)) return null;
  const alias = UNIT_ALIASES[spelling.replace(/\s+/g, " ")];
  const entry = alias ? UNIT_BASE[alias] : undefined;
  if (!entry) return null;
  return { amount: value * entry.factor, base: entry.base };
}

/**
 * Number words the word-numeral parser composes into a value: zero through
 * nineteen, the tens, "hundred" and "thousand", plus "half" (0.5) so "two and
 * a half cups" and "half a liter" parse into the same value their digit
 * spelling would. Deliberately small — "quarter"/"third" are excluded (they
 * miscompose after a numeral: "three quarter inch" is 0.75, not 3.25 — the
 * glyph and digit-fraction forms cover them) and scales beyond a thousand
 * ("a million") stay outside this check's reach (documented limitation).
 */
const WORD_NUMBERS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
  thousand: 1000,
  half: 0.5,
};

/**
 * Compose a run of number words into a number: "three hundred and fifty" →
 * 350, "five hundred" → 500, "twenty-five" → 25 (runs are split on hyphens
 * before this sees them), "two and a half" → 2.5, "half" → 0.5. Scales
 * multiply what precedes them ("hundred") or fold it into the total
 * ("thousand"); a bare scale word counts as one ("a hundred ml"). "and" joins
 * a run and adds nothing; a lone "a"/"an" before "half" is dropped ("two and
 * a half" composes 2.5, not 2 + nothing). Words outside `WORD_NUMBERS` end
 * the run before this is called.
 */
function parseWordNumber(words: readonly string[]): number {
  let total = 0;
  let current = 0;
  for (const word of words) {
    const value = WORD_NUMBERS[word];
    if (value === undefined) continue; // "and"/"a"/"an" join a run, add nothing
    if (value === 100) {
      current = (current || 1) * 100;
    } else if (value === 1000) {
      total += (current || 1) * 1000;
      current = 0;
    } else {
      current += value;
    }
  }
  return total + current;
}

const FRACTION_WORDS = new Set(["half"]);

/** Number-word runs also admit a lone article directly before a fraction word
 * ("two and A HALF cups"), which parseWordNumber then drops. */
function runAdmits(token: string, next: string | undefined): boolean {
  return (
    WORD_NUMBERS[token] !== undefined ||
    token === "and" ||
    ((token === "a" || token === "an") &&
      next !== undefined &&
      FRACTION_WORDS.has(next))
  );
}

/**
 * Every measurement the text asserts, however it is written — the grounding
 * and assertion pass for value+unit pairs, dimension chains and product
 * counts alike, run identically on the merchant's input and the copy.
 *
 * Order of passes matters: dimension chains are read FIRST and their spans
 * blanked, so the plain pair pass never re-reads a chain's last figure as a
 * standalone pair and the chain's figures stay attributable to the chain
 * (in-order grounding). Chain figures still enter `pairs` — every figure of a
 * chain is its own value+unit assertion, so a wrong figure rejects even before
 * the in-order check runs. A volume "chain" ("2 x 350 ml") is not a dimension
 * chain: the plain pass reads its "350 ml" exactly as it always did.
 */
export function extractMeasurements(text: string): Measurements {
  const prepared = text
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/,/g, "");
  const pairs: Measurement[] = [];
  const chains: MeasurementChain[] = [];
  const facts: MeasurementFact[] = [];
  const counts: number[] = [];

  const chainMatches = [...prepared.matchAll(CHAIN_RE)];
  for (const match of chainMatches) {
    const entry = UNIT_BASE[UNIT_ALIASES[match[1]!] ?? ""];
    if (!entry) continue;
    const figures = (match[0].match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
    if (figures.length < 2) continue;
    const chain = figures.map((figure) => ({
      amount: figure * entry.factor,
      base: entry.base,
    }));
    chains.push(chain);
    chain.forEach((measurement, position) => {
      pairs.push(measurement);
      // Position nudges keep the figures ordered within the chain while the
      // chain itself stays ordered against the plain pairs around it.
      facts.push({ at: match.index! + position * 0.01, ...measurement });
    });
  }
  const stripped = chainMatches.reduceRight(
    (acc, match) =>
      acc.slice(0, match.index!) + " " + acc.slice(match.index! + match[0].length),
    prepared,
  );

  // Plain pairs: digit values, digit fractions ("1/2 inch" — 0.5, never a
  // phantom "2 inch") and vulgar glyphs ("½ cup"), each with its unit.
  for (const match of stripped.matchAll(MEASUREMENT_RE)) {
    const [, num, den, vulgar, plain, unit] = match;
    let value: number;
    if (num !== undefined && den !== undefined) {
      const denominator = Number(den);
      value = denominator === 0 ? NaN : Number(num) / denominator;
    } else if (vulgar !== undefined) {
      value = VULGAR_FRACTIONS[vulgar] ?? NaN;
    } else {
      value = Number(plain);
    }
    const pair = canonicalPair(value, unit!);
    if (!pair) continue;
    pairs.push(pair);
    facts.push({ at: match.index!, ...pair });
  }

  // Word numerals (round 2): "five ml", "three hundred and fifty ml", and —
  // round 4 — "half a liter", "two and a half cups". A maximal run of number
  // words (tolerating "and", a lone article before "half", hyphens already
  // split) followed by a unit word — possibly across an article ("half A
  // liter") — yields the same pair its digit spelling would. Trailing
  // punctuation is stripped from each token ("set of 6." keeps its full stop,
  // "five ml." its unit): a count or unit glued to sentence punctuation is
  // the same assertion.
  const wordTokens: { token: string; at: number }[] = [];
  for (const match of stripped.matchAll(/[^\s-]+/g)) {
    const token = match[0].replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (token) wordTokens.push({ token, at: match.index! });
  }
  for (let index = 0; index < wordTokens.length; index++) {
    if (WORD_NUMBERS[wordTokens[index]!.token] === undefined) continue;
    let end = index;
    while (
      end < wordTokens.length &&
      runAdmits(
        wordTokens[end]!.token,
        wordTokens[end + 1]?.token,
      )
    ) {
      end++;
    }
    while (end > index && WORD_NUMBERS[wordTokens[end - 1]!.token] === undefined) {
      end--;
    }
    const value = parseWordNumber(wordTokens.slice(index, end).map((w) => w.token));
    let unitIndex = end;
    if (
      wordTokens[unitIndex] &&
      (wordTokens[unitIndex]!.token === "a" || wordTokens[unitIndex]!.token === "an")
    ) {
      unitIndex++; // "half a liter" — the article sits between run and unit
    }
    const alias = wordTokens[unitIndex]
      ? UNIT_ALIASES[wordTokens[unitIndex]!.token]
      : undefined;
    if (alias) {
      const pair = canonicalPair(value, alias);
      if (pair) {
        pairs.push(pair);
        facts.push({ at: wordTokens[index]!.at, ...pair });
      }
    }
    index = end - 1;
  }

  // Bare product counts (round 4): "set of 4", "pack of 6", "6-pack",
  // "four-piece set", "6 pcs". Digits or word numerals; no unit involved.
  const COUNT_CONTAINERS = new Set(["set", "sets", "pack", "packs"]);
  const COUNT_SUFFIXES = new Set(["pack", "packs", "piece", "pieces", "pcs"]);
  const tokens = wordTokens.map((w) => w.token);
  const readCountAt = (start: number): { value: number; end: number } | null => {
    const token = tokens[start];
    if (token === undefined) return null;
    if (/^\d+$/.test(token)) return { value: Number(token), end: start + 1 };
    if (WORD_NUMBERS[token] === undefined) return null;
    let end = start;
    while (end < tokens.length && runAdmits(tokens[end]!, tokens[end + 1])) end++;
    while (end > start && WORD_NUMBERS[tokens[end - 1]!] === undefined) end--;
    return { value: parseWordNumber(tokens.slice(start, end)), end };
  };
  for (let index = 0; index < tokens.length; index++) {
    if (COUNT_CONTAINERS.has(tokens[index]!) && tokens[index + 1] === "of") {
      const read = readCountAt(index + 2);
      if (read) counts.push(read.value);
    } else {
      const read = readCountAt(index);
      if (read && COUNT_SUFFIXES.has(tokens[read.end] ?? "")) {
        counts.push(read.value);
      }
    }
  }

  facts.sort((a, b) => a.at - b.at);
  return { pairs, chains, counts, facts };
}

/**
 * Is a copy chain grounded in the notes' measurement facts? Every figure must
 * match, IN ORDER, some fact of the same base (greedy scan) — notes "30 x 20
 * x 10 cm" grounds "20 x 10 cm" (an honest contiguous restatement) but not
 * "20 x 30 x 10 cm" (swapped) nor "40 x 20 x 10 cm" (an invented figure).
 * Amounts compare with the conversion tolerance, so "300 x 200 x 100 mm"
 * grounds from notes "30 x 20 x 10 cm".
 */
function chainGrounded(
  chain: MeasurementChain,
  facts: readonly MeasurementFact[],
): boolean {
  let cursor = 0;
  for (const figure of chain) {
    let found = false;
    for (let index = cursor; index < facts.length; index++) {
      const fact = facts[index]!;
      if (
        fact.base === figure.base &&
        amountsEquivalent(fact.amount, figure.amount)
      ) {
        cursor = index + 1;
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Negation polarity (2026-11-18, bidirectional as of round 2): notes "not
// dishwasher safe" must not ground an affirmative "dishwasher safe" —
// normalization used to strip "not" and make the contradiction invisible.
// A term the notes only ever mention negated rejects affirmative copy, while
// the copy restating the negation ("not dishwasher safe", "hand wash only")
// still ships. Round 2 closes the mirror direction: a term the notes state
// affirmatively must not ship negated either — copy "not dishwasher safe"
// from notes "dishwasher safe" contradicts the merchant just as much.
// Round 3 closes it for contractions in BOTH directions: "isn't dishwasher
// safe" from affirmative notes rejects (was PASS), and the honest twin —
// notes "not dishwasher safe", copy "isn't dishwasher safe" — ships (was
// REJECTED). Polarity is compared on both sides, never keyword-matched, and
// straight ' and curly ’ normalize to the same tokens.
// Round 4 closes the round-3 residual (verified at 436df10): the fixed
// contraction window reached only 4 tokens, so every natural phrasing with a
// longer prepositional tail shipped — "don't put it in the dishwasher",
// "shouldn't be put in the dishwasher", "can't be washed in the dishwasher",
// "won't survive a trip through the dishwasher". Auxiliary negations now run
// to the CLAUSE BOUNDARY (the same . ! ? ; : , boundaries round 2 already
// uses, plus an em/en dash — marketing punctuation, not a word joiner) under
// a 10-token safety cap, and pivot words end the scope early ("isn't just
// for coffee but also keeps drinks hot" keeps "keeps drinks hot" outside the
// negation). Plain "not/no/never/without" keep their short 3-token window:
// their negations are phrase-local ("not dishwasher safe"), and a clause-wide
// plain window would swallow honest copy like "not only holds 350 ml but
// also pours cleanly". "cannot" widens with the auxiliaries ("cannot be
// washed in the dishwasher").
// Round 5 closes the inverse residual (verified at 8138265): the contractions
// worked but their SPELLED-OUT twins did not — "don't put it in" rejected
// while "do not put it in" shipped — and several negators were missing
// entirely ("avoid", "never" past three tokens, "keep … out of", "not
// suitable for", "instead of", "not recommended for", "not safe in"). Every
// auxiliary that negates contracted now negates spelled out (<aux> "not"),
// and the new negators open the same clause-wide window under the cap —
// vocabulary, not sentences; the 16-phrase regression table is the test, not
// the implementation. Two deliberate narrowings, both safe-direction: plain
// "not/no/without" keep their phrase-local 3-token window, and "is/are not"
// stay phrase-local too — the plain adjacency already covers them ("is not
// dishwasher safe"), and a clause-wide window would swallow the honest
// no-punctuation pivot "it is not gift wrapped and it is dishwasher safe".
// "not only" now opens no window at all: it asserts what follows ("not only
// dishwasher safe but also holds 350 ml" is honest copy, was refused).
// ---------------------------------------------------------------------------

/** The short phrase-local negation forms: "not X", "no X", "non-X" and
 * "without X". "never" moved out in round 5 — its object sits past any fixed
 * window ("never put it in the dishwasher") — and the "X-free" form keeps its
 * own tiny window below. */
const NEGATOR_TOKENS = new Set(["not", "no", "non", "without"]);

/**
 * Contraction negators (2026-11-18 round 3), as normalizeText leaves them: an
 * apostrophe — straight ' or curly ’, both normalize to a space — splits
 * "isn't dishwasher safe" into the two-token negation "isn t", so the negator
 * is the PAIR <fragment> + "t", never a bare fragment. "can hold", "won an
 * award" and "a haven for mornings" contain real words that only negate in
 * the pair form; "cannot" is one token and is handled like an auxiliary.
 */
const CONTRACTION_NEGATOR_FRAGMENTS = new Set([
  "isn",
  "aren",
  "wasn",
  "weren",
  "doesn",
  "don",
  "didn",
  "can",
  "couldn",
  "shouldn",
  "wouldn",
  "hasn",
  "haven",
  "hadn",
  "won",
]);

/**
 * Full-word auxiliary negators (2026-11-18 round 5): the spelled-out twin of
 * every contraction pair. "don't put it in the dishwasher" rejected while
 * "do not put it in the dishwasher" shipped — any auxiliary that negates
 * contracted must negate spelled out, with the same clause-wide window from
 * the token after "not". "is"/"are" are deliberately absent: the plain "not"
 * adjacency already covers them ("is not dishwasher safe"), and a clause-wide
 * "is not" window would swallow honest coordinated copy — "it is not gift
 * wrapped and it is dishwasher safe" asserts the claim after "and". "cannot"
 * is one token and keeps its own branch below; "can not" (two words) is
 * covered by "can".
 */
const AUXILIARY_NOT_NEGATORS = new Set([
  "do",
  "does",
  "did",
  "was",
  "were",
  "has",
  "have",
  "had",
  "will",
  "would",
  "should",
  "could",
  "can",
  "must",
  "may",
]);

/**
 * Multiword negators (2026-11-18 round 5, extended round 6): the negation is
 * the PHRASE, and the refused thing follows it — "not suitable for the
 * dishwasher", "hand washing is recommended instead of the dishwasher", "it is
 * not safe in the dishwasher". Exact token sequences, no stemming; the window
 * starts at the first token after the phrase and runs clause-wide under the
 * cap. Checked before the plain "not" branch, which would otherwise open its
 * short window and leave the tail unchecked.
 *
 * Round 6 (2026-11-18) adds the shapes the owner's round-6 brief caught
 * shipping, not their sentences: "rather than" (B09 — "hand washing is
 * recommended rather than the dishwasher"), "not safe to" (B10 — the refused
 * thing sits after the "to", across an "in": "not safe to put this board in
 * the dishwasher"), and the for-phrases "not rated for" / "not intended for"
 * (the engineer's disclosed gap plus its sixth-phrasing neighbour). The plain
 * three-token "not" window already covers the phrase head; these phrases
 * matter because their object sits past it.
 */
const MULTIWORD_NEGATORS: ReadonlyArray<readonly string[]> = [
  ["not", "suitable", "for"],
  ["not", "recommended", "for"],
  ["not", "intended", "for"],
  ["not", "rated", "for"],
  ["not", "safe", "in"],
  ["not", "safe", "to"],
  ["instead", "of"],
  ["rather", "than"],
];

/**
 * "Keep … out of the dishwasher" (2026-11-18 round 5): the negation is the
 * frame, not a word — "keep" alone is a claim verb ("keeps drinks hot") and
 * must never negate by itself. The frame fires only when "out of" — or, round
 * 6 (2026-11-18), the shorter twin "off" ("keep this kettle off induction
 * hobs") — follows within four tokens, and the window starts after it, where
 * the refused thing sits ("keep it out of the dishwasher" → "the dishwasher",
 * "keep this kettle off induction hobs" → "induction hobs").
 */
function keepOutOfWindowStart(
  tokens: readonly string[],
  index: number,
): number {
  for (let j = index + 1; j <= index + 4 && j + 1 < tokens.length; j++) {
    if (tokens[j] === "out" && tokens[j + 1] === "of") return j + 2;
    if (tokens[j] === "off") return j + 1;
  }
  return -1;
}

/**
 * Clause boundaries (round 2) — periods, exclamation/question marks,
 * semicolons, colons, commas and newlines — plus em and en dashes, which
 * marketing copy uses as clause breaks. The ASCII hyphen is deliberately NOT
 * a boundary: "BPA-free" is one negated phrase, not two clauses.
 */
const CLAUSE_BOUNDARY = /[.!?;:\n,\u2010-\u2015]+/;

/**
 * Pivot words that end a negation's scope inside a clause: "isn't just for
 * coffee but also keeps drinks hot" asserts the heat-keeping, it does not
 * negate it. "and"/"or" are deliberately absent — "won't chip or crack" and
 * "no chips and no cracks" negate across them.
 */
const SCOPE_BREAKS = new Set([
  "but",
  "however",
  "although",
  "though",
  "yet",
  "unless",
  "except",
  "besides",
]);

/** Safety cap for the clause-wide negation windows (rounds 4-5): a
 * pathological run-on sentence cannot swallow a whole paragraph. */
const NEGATION_WINDOW = 10;

/**
 * Token indexes a negation reaches. Plain negators mark the 3 tokens after
 * the negator ("not dishwasher safe") — phrase-local, unchanged since round
 * 2. Auxiliary negations ("cannot", contraction pairs, their spelled-out
 * <aux> "not" twins, "never", "avoid", the multiword phrases and the
 * "keep … out of" frame) run clause-wide: from the first token after the
 * negation ("isn t" occupies two, so from fragment+2; a multiword phrase
 * marks from its end) up to 10 tokens, stopping at a pivot word. The "free"
 * form keeps its tiny window (the token before "free", two after). Deliberately
 * shallow — it marks a window, not a parse.
 * Windows do not cross clause boundaries (2026-11-18 round 2, found by the
 * honest-copy controls): "Not dishwasher safe. Stoneware mug." must not mark
 * "stoneware", and notes "BPA-free glaze, eco-friendly studio packaging" must
 * not mark "eco" — a window that ran past the negated phrase swallowed the
 * next clause's honest words and rejected them. Each clause piece is
 * tokenized with the same normalizeText, so the concatenated tokens equal the
 * whole-text tokens and the indexes stay aligned with `phraseMatches`.
 */
function negatedPositions(rawText: string): Set<number> {
  const negated = new Set<number>();
  let offset = 0;
  for (const piece of rawText.split(CLAUSE_BOUNDARY)) {
    const tokens = normalizeText(piece).split(" ").filter(Boolean);
    const mark = (index: number) => {
      if (index >= 0 && index < tokens.length) negated.add(offset + index);
    };
    // Marks `count` tokens from `from`, stopping before a pivot word — the
    // pivot itself is never marked.
    const markWindow = (from: number, count: number) => {
      for (let index = from; index < tokens.length && index < from + count; index++) {
        if (SCOPE_BREAKS.has(tokens[index]!)) break;
        mark(index);
      }
    };
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      // Multiword negators fire first: they begin with "not", which would
      // otherwise take the short plain branch and leave the tail unchecked.
      const multiword = MULTIWORD_NEGATORS.find((phrase) =>
        phrase.every((word, wordOffset) => tokens[index + wordOffset] === word),
      );
      if (multiword) {
        markWindow(index + multiword.length, NEGATION_WINDOW);
        continue;
      }
      if (NEGATOR_TOKENS.has(token)) {
        // "not only X but also Y" asserts X — "not only dishwasher safe but
        // also holds 350 ml" is honest copy that was refused. The
        // construction negates nothing, so it opens no window at all.
        if (tokens[index + 1] === "only") continue;
        markWindow(index + 1, 3);
      } else if (token === "never") {
        // Round 5: clause-wide like the auxiliaries — "never put it in the
        // dishwasher" puts the refused thing five tokens out, past any fixed
        // window.
        markWindow(index + 1, NEGATION_WINDOW);
      } else if (token === "cannot") {
        markWindow(index + 1, NEGATION_WINDOW);
      } else if (
        CONTRACTION_NEGATOR_FRAGMENTS.has(token) &&
        tokens[index + 1] === "t"
      ) {
        // "isn't dishwasher safe" normalizes to "isn t dishwasher safe": the
        // negation occupies two tokens, so the window starts at fragment+2
        // and runs clause-wide under the cap — far enough for "won't survive
        // a trip through the dishwasher", still clause-bounded so an honest
        // claim in the next clause is never swallowed.
        markWindow(index + 2, NEGATION_WINDOW);
      } else if (
        AUXILIARY_NOT_NEGATORS.has(token) &&
        tokens[index + 1] === "not"
      ) {
        // "do not put it in the dishwasher": the spelled-out twin of the
        // contraction pair, the same clause-wide window from after "not".
        markWindow(index + 2, NEGATION_WINDOW);
      } else if (tokensOverlap(token, "avoid")) {
        // "avoid the dishwasher", "avoid putting it in the dishwasher": the
        // refused thing is the object, clause-wide under the cap. Stem
        // overlap so "avoids"/"avoiding" negate identically; "unavoidable"
        // shares no stem and never fires.
        markWindow(index + 1, NEGATION_WINDOW);
      } else if (tokensOverlap(token, "keep")) {
        const from = keepOutOfWindowStart(tokens, index);
        if (from >= 0) markWindow(from, NEGATION_WINDOW);
      } else if (token === "free") {
        mark(index - 1);
        mark(index + 1);
        mark(index + 2);
      }
    }
    offset += tokens.length;
  }
  return negated;
}

/** Contiguous stem-matched occurrences of a term's words in a token list. */
function phraseMatches(
  tokens: string[],
  words: readonly string[],
): number[][] {
  const matches: number[][] = [];
  for (let start = 0; start + words.length <= tokens.length; start++) {
    let matched = true;
    const positions: number[] = [];
    for (let offset = 0; offset < words.length; offset++) {
      if (!tokensOverlap(tokens[start + offset]!, words[offset]!)) {
        matched = false;
        break;
      }
      positions.push(start + offset);
    }
    if (matched) matches.push(positions);
  }
  return matches;
}

/**
 * Does the term occur at all, and does every occurrence sit inside a negation
 * window? A term stated affirmatively anywhere in the notes is merchant fact.
 */
function occursOnlyNegated(
  tokens: string[],
  negated: Set<number>,
  words: readonly string[],
): boolean {
  const matches = phraseMatches(tokens, words);
  return (
    matches.length > 0 &&
    matches.every((positions) =>
      positions.every((position) => negated.has(position)),
    )
  );
}

export type ClaimHit = {
  family: ClaimFamily;
  term: string;
  grounded: boolean;
};

export type ClaimScanArgs = {
  /** The merchant's raw notes — the only source of product facts. */
  notes: string;
  /** The product noun: always allowed, it is merchant input. */
  productName: string;
  /** Merchant-supplied category, also merchant input. */
  category?: string;
};

/**
 * Scan generated copy for claim-family vocabulary and say, for every claim it
 * makes, whether the merchant's input supports it. Single-word terms hit on
 * their morphological variants; multi-word terms (e.g. "keeps drinks hot")
 * require all their words in order, tolerating small gaps ("keeps your drinks
 * hot"). Grounding is word-by-word: every word of a multi-word claim must be
 * grounded in the notes.
 *
 * Refinements on top of word grounding (all 2026-11-18, round 4 state):
 * - a measurement term ("ml") whose copy occurrence asserts a number+unit
 *   ("500 ml", attached "500ml", word-numeral "five hundred ml", fraction
 *   "1/2 inch" / "½" / "half a liter") is grounded only when the merchant's
 *   input states the same AMOUNT in the same canonical base — an honest
 *   conversion grounds ("1 kg" → "1000 grams"), an invented one rejects
 *   ("350 ml" → "0.5 liter");
 * - every figure of a dimension chain ("30 x 20 x 10 cm") must ground, in
 *   order — the last-figure-only check let "40 x 20 x 10 cm" ship;
 * - a bare product count ("set of 4", "6-pack", "four-piece set") used to
 *   have to match a count the notes state — it left the claim set with the
 *   2026-11-25 narrowing (ordinary counts are prose, not claims);
 * - negation is bidirectional — a term the notes only ever mention negated
 *   cannot ground an affirmative copy occurrence, and a term the notes state
 *   affirmatively cannot ground a copy occurrence that sits wholly inside a
 *   negation window.
 * - the "#1" rank marker is a targeted raw-text check (it normalises to a
 *   bare digit and cannot ride the vocabulary); the generic positioning and
 *   comparative frame rules left the claim set with the 2026-11-25 finish
 *   spec — ordinary descriptive wording is never a claim.
 * All remain denylist-shaped heuristics, not fact verification.
 */
export function scanClaims(copy: CopyBlocks, args: ClaimScanArgs): ClaimHit[] {
  const groundingSource = [
    args.productName || "",
    args.category || "",
    args.notes || "",
  ].join(" ");
  const grounding = normalizeText(groundingSource);
  const groundingTokens = grounding ? grounding.split(" ") : [];
  // Grounding uses the widened irregular families (round 6): notes "weighs
  // 400 g" support the copy claim word "weight". Presence above stays narrow.
  const grounded = (word: string): boolean =>
    groundingTokens.some((token) => groundingOverlap(token, word));

  // Every measurement the merchant's input states, normalised to a canonical
  // base: "350 ml" grounds copy "350 ml" and copy "0.35 l", but not copy
  // "500 ml", a converted "12 oz", or an invented "set of 6".
  const notesMeasurements = extractMeasurements(groundingSource);
  const notesAmounts = new Map<string, number[]>();
  for (const pair of notesMeasurements.pairs) {
    const list = notesAmounts.get(pair.base) ?? [];
    list.push(pair.amount);
    notesAmounts.set(pair.base, list);
  }

  const copyText = [
    copy.title,
    ...copy.bullets,
    copy.description,
    copy.metaDescription,
  ].join("\n");
  const copyTokens = normalizeText(copyText).split(" ").filter(Boolean);
  const copyMeasurements = extractMeasurements(copyText);
  const copyNegated = negatedPositions(copyText);
  const groundingNegated = negatedPositions(groundingSource);

  const hits: ClaimHit[] = [];
  const seen = new Set<string>();
  for (const term of CLAIM_TERMS) {
    // Find the term in the copy. Presence: every word (or any morphological
    // variant) must appear somewhere in the copy. Order: multi-word phrases
    // additionally need their words in sequence, with the first word searchable
    // anywhere and a two-token gap allowance ("keeps your drinks hot").
    const present = term.words.every((word) =>
      copyTokens.some((token) => tokensOverlap(token, word)),
    );
    if (!present) continue;
    const inOrder = ((): boolean => {
      if (term.words.length === 1) return true;
      let searchFrom = 0;
      for (let wordIndex = 0; wordIndex < term.words.length; wordIndex++) {
        const word = term.words[wordIndex]!;
        const limit =
          wordIndex === 0
            ? copyTokens.length - 1
            : Math.min(copyTokens.length - 1, searchFrom + 2);
        let found = false;
        for (let i = searchFrom; i <= limit; i++) {
          if (tokensOverlap(copyTokens[i]!, word)) {
            searchFrom = i + 1;
            found = true;
            break;
          }
        }
        if (!found) return false;
      }
      return true;
    })();
    if (!inOrder) continue;

    const key = `${term.family}:${term.words.join(" ")}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // Word grounding (as before): the notes carry the term's words.
    let isGrounded = term.words.every(grounded);

    // Value grounding for measurement terms: when the copy asserts numbers
    // with the term's unit, each asserted amount must equal one the merchant's
    // input states IN THE SAME BASE — numeric comparison with a tight relative
    // tolerance, so an honest conversion ("1 kg" → "1000 grams") grounds and
    // an invented or slipped value ("350 ml" → "0.5 liter" or "350.5 ml")
    // still rejects. The pair match subsumes word grounding (a matched pair
    // came from that input, whatever its spelling). A unit word without a
    // number ("measured in ml") makes no numeric assertion and stays on word
    // grounding.
    const termBases = new Set<string>();
    for (const word of term.words) {
      const entry = UNIT_BASE[UNIT_ALIASES[word] ?? ""];
      if (!entry) continue;
      termBases.add(entry.base);
      // "Ounce" is ambiguous between avoirdupois ounces (g) and fluid ounces
      // (ml): a term spelled either way may ground a fluid-ounce amount
      // restated in ml, provided the amounts match — "12 fl oz" notes ground
      // "12 fluid ounces" copy. Bases still differ for a real mix-up
      // ("12 oz" mass from "12 fl oz" volume never matches).
      if (UNIT_ALIASES[word] === "oz") termBases.add("ml");
    }
    if (termBases.size > 0) {
      const asserted = copyMeasurements.pairs.filter((pair) =>
        termBases.has(pair.base),
      );
      if (asserted.length > 0) {
        isGrounded = asserted.every((pair) =>
          (notesAmounts.get(pair.base) ?? []).some((amount) =>
            amountsEquivalent(amount, pair.amount),
          ),
        );
        // Dimension chains (round 4): length figures must also ground IN
        // ORDER — "30 x 20 x 10 cm" notes do not ground "20 x 30 x 10 cm".
        if (isGrounded && termBases.has("mm") && copyMeasurements.chains.length > 0) {
          isGrounded = copyMeasurements.chains.every((chain) =>
            chainGrounded(chain, notesMeasurements.facts),
          );
        }
      }
    }

    // Polarity, bidirectional (2026-11-18 round 2): a term the notes mention
    // only negated rejects an affirmative copy occurrence, and a term the
    // notes state affirmatively rejects a copy occurrence that sits wholly
    // inside a negation window — either way the copy contradicts the
    // merchant. The copy restating the notes' own negation ("not dishwasher
    // safe" from notes "not dishwasher safe") still ships on both sides.
    const notesOnlyNegated = occursOnlyNegated(
      groundingTokens,
      groundingNegated,
      term.words,
    );
    if (isGrounded) {
      if (
        notesOnlyNegated &&
        phraseMatches(copyTokens, term.words).some((positions) =>
          positions.every((position) => !copyNegated.has(position)),
        )
      ) {
        isGrounded = false;
      } else if (
        !notesOnlyNegated &&
        phraseMatches(copyTokens, term.words).some((positions) =>
          positions.every((position) => copyNegated.has(position)),
        )
      ) {
        isGrounded = false;
      }
    }

    hits.push({
      family: term.family,
      term: term.words.join(" "),
      grounded: isGrounded,
    });
  }

  // Bare product counts left the claim set with the 2026-11-25 narrowing
  // (reviews/factcheck-regression-2026-11-25.md): the synthetic "count" hit
  // fired on ordinary listing prose ("sold individually" → one) and was part
  // of every refusal in the regression. Counts are prose here now; the stated
  // figures still gate through the unit words and dimension chains below.
  // Known limitation, accepted with the narrowing: an invented count ("set of
  // 6" from notes "set of 4") no longer rejects on its own.

  // The "#1" rank claim (2026-11-25 finish spec, reviews/factcheck-finish-
  // spec-2026-11-25.md): "#1" normalises to a bare digit, which cannot ride
  // the vocabulary without firing on every figure in the copy, so the raw
  // text is scanned for the rank shape itself. It grounds only when the
  // merchant's input states the same marker. The generic positioning and
  // comparative frame rules that used to sit here were deleted with the
  // finish spec — ordinary wording ("kitchen shelf", "displayed shelf",
  // "daily routines") is never a claim, so no synthetic frame hit remains.
  const rankShape = /#\s*1(?![0-9])/;
  if (rankShape.test(copyText)) {
    hits.push({
      family: "superlatives",
      term: "#1",
      grounded: rankShape.test(groundingSource),
    });
  }
  return hits;
}

/** Only the claims the merchant's notes do not support — the rejection set. */
export function findUnsupportedClaims(
  copy: CopyBlocks,
  args: ClaimScanArgs,
): ClaimHit[] {
  return scanClaims(copy, args).filter((hit) => !hit.grounded);
}

/** Group hits by family for the retry message, e.g. `physical: "weight"`. */
function describeViolations(hits: ClaimHit[]): string {
  const byFamily = new Map<ClaimFamily, string[]>();
  for (const hit of hits) {
    const list = byFamily.get(hit.family) ?? [];
    list.push(`"${hit.term}"`);
    byFamily.set(hit.family, list);
  }
  return [...byFamily.entries()]
    .map(([family, terms]) => `${family}: ${terms.join(", ")}`)
    .join("; ");
}

// ---------------------------------------------------------------------------
// The retry loop: format gate + fact gate, one retry, never ships failing copy
// ---------------------------------------------------------------------------

export type ModelReply = { content: string } | { error: string };

export type AttemptOutcome =
  | { ok: true; copy: CopyBlocks; attempts: number }
  | { ok: false; kind: "model_error"; message: string }
  | {
      ok: false;
      kind: "rejected";
      /** "format" — failed parseCopy; "facts" — failed the unsupported-claims gate. */
      reason: "format" | "facts";
      problem: string;
      /** The user-facing safe-failure message (never blames the merchant vaguely). */
      message: string;
    };

const FORMAT_REQUIREMENTS = `Reply again with ONLY the JSON object: exactly 5 bullets, a description of ${String(DESCRIPTION_MIN_WORDS)}-${String(DESCRIPTION_MAX_WORDS)} words, a title of at most ${String(TITLE_MAX)} characters and a meta description of at most ${String(META_MAX)} characters.`;

/**
 * The last resort's own requirements (2026-11-25): the same shape with the
 * description floor lowered to DESCRIPTION_MIN_WORDS_LAST_RESORT, so an
 * honest plain restatement of thin notes (~52 words) can ship. The parse for
 * this call uses the same lower floor — see `runGenerationAttempts`.
 */
const LAST_RESORT_FORMAT_REQUIREMENTS = `Reply again with ONLY the JSON object: exactly 5 bullets, a description of ${String(DESCRIPTION_MIN_WORDS_LAST_RESORT)}-${String(DESCRIPTION_MAX_WORDS)} words, a title of at most ${String(TITLE_MAX)} characters and a meta description of at most ${String(META_MAX)} characters.`;

const FACTS_TOO_THIN_MESSAGE =
  "Your notes don't include enough verified product facts to write honest copy — every attempt added claims your notes don't support. Nothing was generated. Add a few specifics you know are true (what it's made of, its size or capacity, how it's used or cleaned) and try again.";

/**
 * The last-resort instruction (2026-11-25): both normal attempts were
 * rejected, so one final call asks for a plain restatement of the notes —
 * no adjective or claim word the notes do not contain — instead of giving up,
 * and it is parsed against the lower last-resort description floor (40 words:
 * an honest restatement of thin notes runs ~52, spec
 * factcheck-narrow-spec-2026-11-25). It still runs the same four-family fact
 * check. Only if this attempt also fails does the merchant see the refusal
 * message.
 */
const LAST_RESORT_INSTRUCTION = `This is the final attempt. Your previous replies were rejected by the fact check. Restate ONLY what the merchant's notes literally say: use no adjective and no claim word the notes do not contain, and add no detail, figure, comparison or certification the notes do not state. Write no comparative phrasing ("-er than") and no "suits", "ideal for" or "perfect for" phrasing at all. If the notes are thin, write plainly and generally about the product instead of inventing specifics.`;

/**
 * The validation path that decides whether a model reply ships:
 * parseCopy (format) first, then the unsupported-claims gate (facts). A
 * rejected reply gets ONE clean retry with a specific correction message,
 * then — if that is rejected too — ONE last-resort call instructed to
 * restate the notes plainly. A reply only ships when it passed both gates,
 * so failing copy can never reach the user, and `onSave` runs only for
 * shipped copy — the account's daily counter counts saved generations, so a
 * rejected attempt costs the merchant nothing.
 */
export async function runGenerationAttempts(args: {
  baseMessage: string;
  productName: string;
  category?: string;
  rawNotes: string;
  call: (userMessage: string) => Promise<ModelReply>;
  /** Runs only for copy that passed both gates (storage/counter accounting). */
  onSave?: (copy: CopyBlocks) => unknown;
  log?: RequestLogger;
}): Promise<AttemptOutcome> {
  const warn = (message: string) => {
    if (args.log) args.log.warn(message);
    else console.warn(message);
  };
  let userMessage = args.baseMessage;
  let lastReason: "format" | "facts" = "format";
  let lastProblem = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const reply = await args.call(userMessage);
    if ("error" in reply) {
      return { ok: false, kind: "model_error", message: reply.error };
    }

    const parsed = parseCopy(reply.content);
    if (parsed.ok) {
      const unsupported = findUnsupportedClaims(parsed.copy, {
        notes: args.rawNotes,
        productName: args.productName,
        category: args.category,
      });
      if (unsupported.length === 0) {
        if (args.onSave) await args.onSave(parsed.copy);
        return { ok: true, copy: parsed.copy, attempts: attempt };
      }
      lastReason = "facts";
      lastProblem = describeViolations(unsupported);
      warn(
        `[copyshelf] attempt ${String(attempt)} rejected (fact check): ${lastProblem}`,
      );
      userMessage = `${args.baseMessage}\n\nYour previous reply was rejected by the fact check (${lastProblem}). Remove every claim that is not supported by the merchant's notes — use only what the notes state, and stay general and honest where the notes are thin rather than inventing detail. ${FORMAT_REQUIREMENTS}`;
      continue;
    }

    lastReason = "format";
    lastProblem = parsed.problem;
    warn(
      `[copyshelf] attempt ${String(attempt)} rejected: ${parsed.problem}`,
    );
    // One clean retry with the requirements restated, rather than shipping
    // off-spec copy or calling the merchant's input at fault.
    userMessage = `${args.baseMessage}\n\nYour previous reply could not be used (${parsed.problem}). ${FORMAT_REQUIREMENTS}`;
  }

  // The last-resort attempt (2026-11-25): both normal attempts were rejected,
  // so make one final call instructed to restate the notes with no adjective
  // the notes do not contain. This is what keeps an ordinary product whose
  // prose tripped the vocabulary from returning nothing at all (the
  // fact-check regression): only if this attempt also fails does the user get
  // the refusal message. onSave still runs only for copy that passed both
  // gates, so a last-resort rejection charges the merchant nothing.
  warn(
    "[copyshelf] both attempts rejected — trying the plain-restatement last resort",
  );
  const lastReply = await args.call(
    `${args.baseMessage}\n\n${LAST_RESORT_INSTRUCTION} ${LAST_RESORT_FORMAT_REQUIREMENTS}`,
  );
  if (!("error" in lastReply)) {
    const lastParsed = parseCopy(lastReply.content, {
      minDescriptionWords: DESCRIPTION_MIN_WORDS_LAST_RESORT,
    });
    if (lastParsed.ok) {
      const unsupported = findUnsupportedClaims(lastParsed.copy, {
        notes: args.rawNotes,
        productName: args.productName,
        category: args.category,
      });
      if (unsupported.length === 0) {
        if (args.onSave) await args.onSave(lastParsed.copy);
        return { ok: true, copy: lastParsed.copy, attempts: MAX_ATTEMPTS + 1 };
      }
      lastReason = "facts";
      lastProblem = describeViolations(unsupported);
      warn(
        `[copyshelf] last resort rejected (fact check): ${lastProblem}`,
      );
    } else {
      lastReason = "format";
      lastProblem = lastParsed.problem;
      warn(
        `[copyshelf] last resort rejected: ${lastParsed.problem}`,
      );
    }
  }

  return {
    ok: false,
    kind: "rejected",
    reason: lastReason,
    problem: lastProblem,
    message:
      lastReason === "facts"
        ? FACTS_TOO_THIN_MESSAGE
        : `The model's reply didn't match the required format (${lastProblem}). Try generating again — rewording the notes slightly usually helps.`,
  };
}
