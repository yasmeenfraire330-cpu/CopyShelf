import type { CopyBlocks } from "~/lib/tones";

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
 *    also rejected when its copy asserts a claim from one of four families
 *    (physical / performance / certification / environmental) that the
 *    merchant's notes do not support.
 * 3. `runGenerationAttempts` — the single-retry loop that ties both gates
 *    together and never returns failing copy.
 *
 * There is deliberately no fallback copy: if both attempts are rejected, the
 * caller gets the safe failure and nothing invented reaches the user.
 */

export const DESCRIPTION_MIN_WORDS = 100;
export const DESCRIPTION_MAX_WORDS = 150;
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

/** The format gate: strict shape, lengths and word counts, or a specific problem. */
export function parseCopy(raw: string): ParsedCopy {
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

// ---------------------------------------------------------------------------
// Post-generation fact check (F1)
// ---------------------------------------------------------------------------

export type ClaimFamily =
  | "physical"
  | "performance"
  | "certification"
  | "environmental";

/**
 * Words whose appearance in generated copy is a product claim. A claim word is
 * only allowed when the merchant stated it (or a simple morphological variant:
 * notes saying "dishwasher safe" permit copy saying "dishwasher-safe"; "stated
 * absorbs" permits "absorbent"). The product noun itself is always allowed —
 * it is merchant input, not something the model invented.
 *
 * Deliberately NOT here (known limitation, reported in the PR): a
 * plausible-but-wrong claim phrased in words this list never uses — e.g. a
 * different material noun ("porcelain" when the notes say "ceramic") or an
 * invented bare number without a unit word. This check catches the listed
 * claim vocabulary, not arbitrary falsehoods.
 *
 * 2026-11-18 additions on top of word presence: unit terms are additionally
 * grounded as value+unit pairs (`extractValueUnitPairs` — "500 ml" does not
 * ground from notes "350 ml"), colours joined the physical list, and a term
 * the notes only mention negated ("not dishwasher safe") cannot ground an
 * affirmative copy occurrence (`negatedPositions`). All still denylist-shaped
 * heuristics, not fact verification: colour synonyms ("golden", "scarlet"),
 * word-numbers ("five liters") and unit conversions ("12 oz" from "350 ml" —
 * rejected as the safe side) stay outside or on the safe side of this check.
 */
export const CLAIM_TERMS: ReadonlyArray<{
  family: ClaimFamily;
  words: readonly string[];
}> = [
  // physical — weight, heft, feel, thickness, "solid"/"sturdy"/"durable", plus
  // the wording the live audit actually caught ("substantial feel", "balanced
  // weight", "sturdiness").
  //
  // The bare spec labels ("dimension", "size", "measure", "capacity",
  // "material", "finish") are deliberately NOT terms (2026-11-17 review): they
  // are labels, not claims, and word-by-word grounding rejected honest copy
  // that states only the value ("350 ml capacity" from notes "350 ml"). What
  // those labels assert is enforced by the vocabulary that fills them — unit
  // words, material nouns and finish adjectives below — so an invented
  // "5 liter capacity", "porcelain" or "matte finish" is still caught while a
  // bare "premium material" puffery stays outside this check's reach (known
  // limitation, see the module comment).
  { family: "physical", words: ["weight"] },
  { family: "physical", words: ["heavy"] },
  { family: "physical", words: ["hefty"] },
  { family: "physical", words: ["heft"] },
  { family: "physical", words: ["substantial"] },
  { family: "physical", words: ["feel"] },
  { family: "physical", words: ["solid"] },
  { family: "physical", words: ["sturdy"] },
  { family: "physical", words: ["durable"] },
  { family: "physical", words: ["durability"] },
  { family: "physical", words: ["balance"] },
  { family: "physical", words: ["thick"] },
  { family: "physical", words: ["thin"] },
  { family: "physical", words: ["matte"] },
  { family: "physical", words: ["glossy"] },
  { family: "physical", words: ["smooth"] },
  { family: "physical", words: ["textured"] },
  // A stated dimension is only honest if the notes carry the unit (e.g. "350 ml").
  { family: "physical", words: ["ml"] },
  { family: "physical", words: ["oz"] },
  { family: "physical", words: ["ounce"] },
  { family: "physical", words: ["liter"] },
  { family: "physical", words: ["litre"] },
  { family: "physical", words: ["cm"] },
  { family: "physical", words: ["mm"] },
  { family: "physical", words: ["inch"] },
  { family: "physical", words: ["gram"] },
  { family: "physical", words: ["kg"] },
  { family: "physical", words: ["lb"] },
  { family: "physical", words: ["lbs"] },
  // Common material nouns — an invented material is exactly the audit's harm.
  { family: "physical", words: ["ceramic"] },
  { family: "physical", words: ["stoneware"] },
  { family: "physical", words: ["porcelain"] },
  { family: "physical", words: ["glass"] },
  { family: "physical", words: ["steel"] },
  { family: "physical", words: ["stainless"] },
  { family: "physical", words: ["aluminum"] },
  { family: "physical", words: ["bamboo"] },
  { family: "physical", words: ["silicone"] },
  { family: "physical", words: ["plastic"] },
  { family: "physical", words: ["metal"] },
  { family: "physical", words: ["copper"] },
  { family: "physical", words: ["wood"] },
  { family: "physical", words: ["leather"] },
  { family: "physical", words: ["cotton"] },
  { family: "physical", words: ["linen"] },
  { family: "physical", words: ["wool"] },
  // Colours — an invented or contradictory colour ("red glaze" from notes
  // "blue glaze", 2026-11-18) used to ship because no colour term existed.
  // Same grounding rule as the material nouns above. The lexicon is small and
  // deliberate: exact colour words only, no synonyms ("golden", "scarlet",
  // "bluish" stay outside this check's reach — known limitation).
  { family: "physical", words: ["red"] },
  { family: "physical", words: ["orange"] },
  { family: "physical", words: ["yellow"] },
  { family: "physical", words: ["green"] },
  { family: "physical", words: ["blue"] },
  { family: "physical", words: ["purple"] },
  { family: "physical", words: ["pink"] },
  { family: "physical", words: ["brown"] },
  { family: "physical", words: ["black"] },
  { family: "physical", words: ["white"] },
  { family: "physical", words: ["grey"] },
  { family: "physical", words: ["gray"] },
  { family: "physical", words: ["gold"] },
  { family: "physical", words: ["silver"] },
  { family: "physical", words: ["beige"] },
  { family: "physical", words: ["navy"] },
  { family: "physical", words: ["teal"] },
  { family: "physical", words: ["turquoise"] },
  { family: "physical", words: ["burgundy"] },
  { family: "physical", words: ["cream"] },
  { family: "physical", words: ["ivory"] },
  { family: "physical", words: ["charcoal"] },

  // performance — absorbs, insulates, lasts, never chips, keeps drinks hot for
  // hours, withstands, machine-washable claims beyond what was stated.
  { family: "performance", words: ["absorb"] },
  { family: "performance", words: ["absorbent"] },
  { family: "performance", words: ["absorbency"] },
  { family: "performance", words: ["insulate"] },
  { family: "performance", words: ["insulation"] },
  { family: "performance", words: ["retain", "heat"] },
  { family: "performance", words: ["heat", "retention"] },
  { family: "performance", words: ["hold", "temperature"] },
  { family: "performance", words: ["keep", "drink", "hot"] },
  { family: "performance", words: ["keep", "drink", "cold"] },
  { family: "performance", words: ["stay", "hot"] },
  { family: "performance", words: ["stay", "cold"] },
  { family: "performance", words: ["withstand"] },
  { family: "performance", words: ["chip"] },
  { family: "performance", words: ["resistant"] },
  { family: "performance", words: ["warp"] },
  { family: "performance", words: ["crack"] },
  { family: "performance", words: ["fade"] },
  { family: "performance", words: ["rust"] },
  { family: "performance", words: ["tarnish"] },
  { family: "performance", words: ["leak"] },
  { family: "performance", words: ["leakproof"] },
  { family: "performance", words: ["waterproof"] },
  { family: "performance", words: ["shatterproof"] },
  { family: "performance", words: ["washable"] },
  { family: "performance", words: ["last"] },
  { family: "performance", words: ["lifetime"] },
  { family: "performance", words: ["oven"] },
  { family: "performance", words: ["freezer"] },
  { family: "performance", words: ["microwave"] },
  { family: "performance", words: ["induction"] },

  // certification — only if stated.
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

  // environmental.
  { family: "environmental", words: ["eco"] },
  { family: "environmental", words: ["environmental"] },
  { family: "environmental", words: ["sustainable"] },
  { family: "environmental", words: ["sustainability"] },
  { family: "environmental", words: ["biodegradable"] },
  { family: "environmental", words: ["compostable"] },
  { family: "environmental", words: ["recycle"] },
  { family: "environmental", words: ["recyclable"] },
  { family: "environmental", words: ["toxic"] },
  { family: "environmental", words: ["toxin"] },
  { family: "environmental", words: ["carbon"] },
  { family: "environmental", words: ["footprint"] },
  { family: "environmental", words: ["waste"] },
];

/** Lowercase, treat any dash/punctuation run as a space: "BPA-free" → "bpa free". */
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Simple morphological variants of one token: plural/tense/derived forms map to
 * a shared stem ("absorbs"/"absorbing"/"absorbent" → absorb, "balanced" →
 * balance, "sturdiness" → sturdy). Deliberately shallow — it exists so a claim
 * stated in one form is not re-rejected in another, not to do linguistics.
 */
function stemsFor(token: string): string[] {
  const out = new Set<string>([token]);
  const add = (value: string) => {
    if (value.length >= 3) out.add(value);
  };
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

function tokensOverlap(a: string, b: string): boolean {
  const setA = stems(a);
  const setB = stems(b);
  return setA.some((stem) => setB.includes(stem));
}

// ---------------------------------------------------------------------------
// Value+unit grounding (2026-11-18): a stated measurement is honest only when
// the merchant's input carries the SAME value with the SAME unit — word
// presence alone let "500 ml" ship from notes "350 ml" because both contain
// "ml". Unit spellings are canonicalized ("ounces" grounds "oz") so a value is
// not rejected over spelling. A converted value ("12 oz" from "350 ml") is an
// assertion the notes do not make and is rejected — the safe side.
// ---------------------------------------------------------------------------

/** Canonical unit spellings, shared by extraction on both sides. */
export const UNIT_ALIASES: Readonly<Record<string, string>> = {
  ml: "ml",
  oz: "oz",
  ounce: "oz",
  ounces: "oz",
  liter: "liter",
  liters: "liter",
  litre: "liter",
  litres: "liter",
  cm: "cm",
  mm: "mm",
  inch: "inch",
  inches: "inch",
  gram: "gram",
  grams: "gram",
  kg: "kg",
  kgs: "kg",
  lb: "lb",
  lbs: "lb",
};

const VALUE_UNIT_RE = new RegExp(
  "(\\d+(?:\\.\\d+)?)[\\s-]*(ml|ounces?|oz|liters?|litres?|cm|mm|inches?|inch|grams?|kgs?|lbs?)\\b",
  "g",
);

export type ValueUnitPair = { value: number; unit: string };

/** Every "number unit" pair in the text ("350 ml", "12-ounce", "500ml"). */
export function extractValueUnitPairs(text: string): ValueUnitPair[] {
  const prepared = text
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/,/g, "");
  const pairs: ValueUnitPair[] = [];
  for (const match of prepared.matchAll(VALUE_UNIT_RE)) {
    const value = Number(match[1]!);
    const unit = UNIT_ALIASES[match[2]!];
    if (Number.isFinite(value) && unit) pairs.push({ value, unit });
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// Negation polarity (2026-11-18): notes "not dishwasher safe" must not ground
// an affirmative "dishwasher safe" — normalization used to strip "not" and
// make the contradiction invisible. A term the notes only ever mention negated
// rejects affirmative copy, while the copy restating the negation ("not
// dishwasher safe", "hand wash only") still ships.
// ---------------------------------------------------------------------------

/** The negation forms the notes use: "not X", "no X", "non-X", "without X",
 * "never X" and the "X-free" form. */
const NEGATOR_TOKENS = new Set(["not", "no", "non", "without", "never"]);

/**
 * Token indexes a negation reaches: the 1–3 tokens after a negator ("not
 * dishwasher safe"), the token before "free" ("bpa free") and up to two after
 * it ("free of bpa"). Deliberately shallow — it marks a window, not a parse.
 */
function negatedPositions(tokens: string[]): Set<number> {
  const negated = new Set<number>();
  const mark = (index: number) => {
    if (index >= 0 && index < tokens.length) negated.add(index);
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (NEGATOR_TOKENS.has(token)) {
      for (let reach = 1; reach <= 3; reach++) mark(index + reach);
    } else if (token === "free") {
      mark(index - 1);
      mark(index + 1);
      mark(index + 2);
    }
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
 * Two 2026-11-18 refinements on top of word grounding: a measurement term
 * ("ml") whose copy occurrence asserts a number+unit ("500 ml") is grounded
 * only when the merchant's input states the same value with the same unit;
 * and a term the notes only ever mention negated ("not dishwasher safe")
 * cannot ground an affirmative copy occurrence. Both remain denylist-shaped
 * heuristics, not fact verification.
 */
export function scanClaims(copy: CopyBlocks, args: ClaimScanArgs): ClaimHit[] {
  const groundingSource = [
    args.productName || "",
    args.category || "",
    args.notes || "",
  ].join(" ");
  const grounding = normalizeText(groundingSource);
  const groundingTokens = grounding ? grounding.split(" ") : [];
  const grounded = (word: string): boolean =>
    groundingTokens.some((token) => tokensOverlap(token, word));

  // Every number+unit the merchant's input states, canonicalized: "350 ml"
  // grounds copy "350 ml" but not copy "500 ml" or a converted "12 oz".
  const groundingPairs = new Set(
    extractValueUnitPairs(groundingSource).map(
      (pair) => `${String(pair.value)}:${pair.unit}`,
    ),
  );

  const copyText = [
    copy.title,
    ...copy.bullets,
    copy.description,
    copy.metaDescription,
  ].join("\n");
  const copyTokens = normalizeText(copyText).split(" ").filter(Boolean);
  const copyPairs = extractValueUnitPairs(copyText);
  const copyNegated = negatedPositions(copyTokens);
  const groundingNegated = negatedPositions(groundingTokens);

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
    // with the term's unit, each asserted pair must appear in the merchant's
    // input — the pair match subsumes word grounding (a matched pair came
    // from that input, whatever its spelling). A unit word without a number
    // ("measured in ml") makes no numeric assertion and stays on word
    // grounding.
    const termUnits = new Set(
      term.words
        .map((word) => UNIT_ALIASES[word])
        .filter((unit): unit is string => unit !== undefined),
    );
    if (termUnits.size > 0) {
      const asserted = copyPairs.filter((pair) => termUnits.has(pair.unit));
      if (asserted.length > 0) {
        isGrounded = asserted.every((pair) =>
          groundingPairs.has(`${String(pair.value)}:${pair.unit}`),
        );
      }
    }

    // Polarity: when the notes mention the term only negated, affirmative
    // copy is a contradiction; the copy restating the negation stays fine.
    if (
      isGrounded &&
      occursOnlyNegated(groundingTokens, groundingNegated, term.words) &&
      phraseMatches(copyTokens, term.words).some((positions) =>
        positions.every((position) => !copyNegated.has(position)),
      )
    ) {
      isGrounded = false;
    }

    hits.push({
      family: term.family,
      term: term.words.join(" "),
      grounded: isGrounded,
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

const FACTS_TOO_THIN_MESSAGE =
  "Your notes don't include enough verified product facts to write honest copy — every attempt added claims your notes don't support. Nothing was generated. Add a few specifics you know are true (what it's made of, its size or capacity, how it's used or cleaned) and try again.";

/**
 * The validation path that decides whether a model reply ships:
 * parseCopy (format) first, then the unsupported-claims gate (facts). A
 * rejected reply gets ONE clean retry with a specific correction message; a
 * second rejection ends in the safe failure. A reply only ships when it passed
 * both gates, so failing copy can never reach the user, and `onSave` runs only
 * for shipped copy — the account's daily counter counts saved generations, so
 * a rejected attempt costs the merchant nothing.
 */
export async function runGenerationAttempts(args: {
  baseMessage: string;
  productName: string;
  category?: string;
  rawNotes: string;
  call: (userMessage: string) => Promise<ModelReply>;
  /** Runs only for copy that passed both gates (storage/counter accounting). */
  onSave?: (copy: CopyBlocks) => unknown;
}): Promise<AttemptOutcome> {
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
      console.warn(
        `[copyshelf] attempt ${String(attempt)} rejected (fact check): ${lastProblem}`,
      );
      userMessage = `${args.baseMessage}\n\nYour previous reply was rejected by the fact check (${lastProblem}). Remove every claim that is not supported by the merchant's notes — use only what the notes state, and stay general and honest where the notes are thin rather than inventing detail. ${FORMAT_REQUIREMENTS}`;
      continue;
    }

    lastReason = "format";
    lastProblem = parsed.problem;
    console.warn(
      `[copyshelf] attempt ${String(attempt)} rejected: ${parsed.problem}`,
    );
    // One clean retry with the requirements restated, rather than shipping
    // off-spec copy or calling the merchant's input at fault.
    userMessage = `${args.baseMessage}\n\nYour previous reply could not be used (${parsed.problem}). ${FORMAT_REQUIREMENTS}`;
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
