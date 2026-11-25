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
 * fact check then rejects. At 60 the honest short listing ships; a stub
 * still refuses.
 */
export const DESCRIPTION_MIN_WORDS = 60;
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
 * grounded as value+unit pairs (`extractMeasurements` — "500 ml" does not
 * ground from notes "350 ml"), colours joined the physical list, and a term
 * the notes only mention negated ("not dishwasher safe") cannot ground an
 * affirmative copy occurrence (`negatedPositions`). Round 2 (2026-11-18)
 * closed the three escapes the owner's reproduction found: attached units
 * ("500ml" — tokenization now splits digit↔letter boundaries), numbers written
 * as words ("five ml", "five hundred ml" — composed into the same value+unit
 * pairs), and one-directional negation (affirmative notes now also reject a
 * copy occurrence that sits wholly inside a negation window). Round 3
 * (2026-11-18) closed what the manager's 220-case probe caught next: the six
 * missed contraction negators in both directions ("isn't dishwasher safe"
 * from affirmative notes rejects; notes "not dishwasher safe" + copy "isn't
 * dishwasher safe" ships — polarity is compared, straight ' and curly ’
 * alike), and millilitre↔litre normalisation ("0.5 l capacity" from notes
 * "350 ml" rejects; the same amount in either spelling grounds). Round 4
 * (2026-11-18, owner decision) closed the four silent wrong-claim paths the
 * expanded audit found: dimension chains ("40 x 20 x 10 cm" from notes "30 x
 * 20 x 10 cm" rejects — every figure, in order), bare product counts ("set
 * of 6" from notes "set of 4" rejects), the partial colour lexicon ("forest
 * green" from notes "sage green" rejects) and the missing kitchen units
 * ("two and a half cups" from notes "350 ml" rejects). The same round turned
 * refused conversions into arithmetic comparisons: every amount normalises to
 * a canonical base (ml/g/mm) and equivalent spellings compare numerically
 * within a tight tolerance ("1 kg" grounds "1000 grams", "12 oz" grounds
 * "340 grams", "1/2 inch" grounds "0.5 inch", "half a liter" grounds
 * "0.5 liter"), while invented values still reject ("350 ml" → "0.5 liter").
 * All still denylist-shaped heuristics, not fact verification: a plausible-
 * but-wrong claim phrased in words this vocabulary never uses (a material
 * noun like "porcelain" when the notes say "ceramic" IS caught — porcelain is
 * a term — but a spec word outside the lexicon, e.g. "rattan" from notes
 * "bamboo", still passes), word numerals beyond the parser's zero-to-thousand
 * integer vocabulary ("a million") are not read, and "quarter"/"third" word
 * fractions are deliberately unparsed (they miscompose after a numeral; the
 * digit-fraction and glyph forms cover them). Round 9 (2026-11-18) closed the
 * family the owner originally reported: an adjective allowlist that shipped
 * ungrounded. "warm", "warmth", "cool", "slip", "lightweight", "comfortable"
 * and "easy … clean" were simply absent from this list, so no term ever fired
 * on them — "keeps drinks warm" reached a listing whose notes never mention
 * temperature while "keeps drinks hot" rejected. They are claim words now,
 * grounded like every other term; "warm" and "cool" keep their colour-modifier
 * sense working through the same word grounding ("cool grey" ships when the
 * notes say "cool grey").
 */
export const CLAIM_TERMS: ReadonlyArray<{
  family: ClaimFamily;
  words: readonly string[];
}> = [
  // physical — weight and heft (the weigh/weight family grounds them) and the
  // unit words below. 2026-11-25 narrowing (the fact-check regression,
  // reviews/factcheck-regression-2026-11-25.md): the bare descriptive
  // adjectives and generic nouns this list had grown to include —
  // "substantial", "feel", "solid", "sturdy", "durable", "durability",
  // "balance", "comfortable", "comfort", and the kitchen noun "cup" — are
  // prose, not claims, and a model writing ordinary e-commerce language
  // tripped the gate on almost every product (three realistic listings
  // returned no copy at all on the release preview). They are out of the
  // claim set; the owner's families remain — figures and dimensions,
  // materials, certifications, superlatives and invented social proof — and
  // the plain-restatement last resort in `runGenerationAttempts` covers copy
  // that still trips what is left ("weight", "warm", "ceramic", …).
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
  { family: "physical", words: ["thick"] },
  { family: "physical", words: ["thin"] },
  { family: "physical", words: ["matte"] },
  { family: "physical", words: ["glossy"] },
  { family: "physical", words: ["smooth"] },
  { family: "physical", words: ["textured"] },
  // Round 9 (2026-11-18): "lightweight" joined as the heft family's other
  // pole. The comfort family ("comfortable"/"comfort") left with the
  // 2026-11-25 narrowing — bare prose, and it tripped every soft-goods
  // listing. The irregular group below still bridges the weigh family for
  // grounding ("weighs 400 g" grounds the copy claim word "weight").
  { family: "physical", words: ["lightweight"] },
  // A stated dimension is only honest if the notes carry the unit (e.g. "350 ml").
  { family: "physical", words: ["ml"] },
  { family: "physical", words: ["oz"] },
  { family: "physical", words: ["ounce"] },
  { family: "physical", words: ["liter"] },
  { family: "physical", words: ["litre"] },
  // Bare "l" (round 3): copy "0.5 l capacity" carries no "ml"/"liter" token,
  // so without this term the converted-volume invention never even fired.
  { family: "physical", words: ["l"] },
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
  // Round 4 (2026-11-18): common colour modifiers. "forest green" from notes
  // "sage green" shipped because "forest" was no term at all (audit K01 — the
  // lexicon was partial, so any colour outside it passed). These are grounded
  // word-by-word like every colour: a *shorter* colour the notes contain still
  // ships ("green" from notes "sage green"), an unnamed one does not.
  { family: "physical", words: ["forest"] },
  { family: "physical", words: ["sage"] },
  { family: "physical", words: ["olive"] },
  { family: "physical", words: ["slate"] },
  { family: "physical", words: ["dusty"] },
  { family: "physical", words: ["muted"] },
  { family: "physical", words: ["pastel"] },
  { family: "physical", words: ["neon"] },
  { family: "physical", words: ["metallic"] },
  // Round 4 (2026-11-18): the kitchen/liquid units the vocabulary lacked.
  // The matte/glossy finishes above double as the finish modifiers of the
  // colour vocabulary ("glossy black" from notes "matte black" rejects).
  // 2026-11-25 narrowing: "cup" is out — as a term it fired on prose ("your
  // morning cup") and tripped every mug listing. An invented cup amount is
  // now outside this check's reach like any other out-of-vocabulary unit
  // ("rattan" from notes "bamboo"); the remaining unit words still cover
  // their own values.
  { family: "physical", words: ["tablespoon"] },
  { family: "physical", words: ["tbsp"] },
  { family: "physical", words: ["teaspoon"] },
  { family: "physical", words: ["tsp"] },
  { family: "physical", words: ["pint"] },
  { family: "physical", words: ["pt"] },
  { family: "physical", words: ["quart"] },
  { family: "physical", words: ["qt"] },
  { family: "physical", words: ["gallon"] },
  { family: "physical", words: ["gal"] },
  { family: "physical", words: ["fl"] },
  { family: "physical", words: ["fluid", "ounce"] },
  { family: "physical", words: ["fl", "oz"] },
  { family: "physical", words: ["g"] },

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
  // Round 9 (2026-11-18): the ungrounded-adjective allowlist. "warm", "cool",
  // "slip" and "easy … clean" shipped on copy whose notes never mentioned them
  // — the owner's original live complaint ("keeps drinks warm" reaching a
  // listing whose notes say nothing about temperature, while "keeps drinks
  // hot" correctly rejected). They join the claim vocabulary and require
  // grounding like every term. "warmth" is its own term: shallow stemming
  // never connects it to "warm" (the irregular group below carries the
  // grounding bridge). "slip" is the bare claim word so "non slip",
  // "non-slip", "anti slip" and "slip-resistant" all fire — and the phrase's own
  // "non" is a negator that marks notes and copy alike, so notes "non slip
  // base" still ground copy "Non slip base" (the polarity rule compares like
  // with like). "easy … clean" stays a phrase: bare "easy" is puffery
  // vocabulary far beyond this claim ("an easy pour"), and bare "clean" would
  // fire on "wipes clean" and "pours cleanly". "warm" and "cool" double as
  // colour modifiers ("cool grey", "warm white"): word grounding keeps the
  // colour path honest — notes "cool grey" ground copy "cool grey" exactly
  // like the sage/forest modifiers above, while a colour the notes state
  // without the modifier ("grey" → copy "cool grey") now rejects as the
  // invented modifier it is.
  { family: "performance", words: ["warm"] },
  { family: "performance", words: ["warmth"] },
  { family: "performance", words: ["cool"] },
  { family: "performance", words: ["slip"] },
  { family: "performance", words: ["easy", "clean"] },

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

// ---------------------------------------------------------------------------
// Comparative and positioning frames (2026-11-18 round 6). D01 and D06 are
// not negation problems and no claim word fires on them — the invented part
// is the FRAME'S OBJECT: "keeps drinks warm longer than thinner materials"
// invents "thinner materials" (the notes never mention another material),
// "suits both home and office settings" invents "home" and "office". The
// frame shapes — `<comparative> than <X>` and `<suits / perfect for / ideal
// for> <X>` — must have the object's first content words grounded in the
// notes word by word; function words carry no claim. Deliberately NOT a
// blanket ban on the frame words or on warm/solid/sturdy: those stay claim
// words under the usual vocabulary, and an explicitly supported frame (E01 —
// the notes state the whole comparison) passes untouched. Comparative marker
// shape: the word before "than" ends in "er" (longer, warmer, better);
// "more/less than" are quantity phrasing, not quality comparatives, and stay
// outside. Known safe-direction costs (a retry, never a wrong claim): an
// ungrounded object after "other than"/"rather than" also rejects, puffery
// like "better than ever" is no longer outside this check's reach, and an
// invented word sitting third-or-later in a long object slips past the
// two-content-word window.
//
// Round 7 closes the frame's other half: a grounded object does not make
// the comparison TRUE — the notes must also ASSERT it. "Keeps drinks warm
// longer than stainless steel mugs" shipped from notes that merely mention
// a "stainless steel base" (round-7 probe J01–J05): the object's words
// grounded, the comparison never made. A frame now passes only when the
// merchant's input carries its kind's comparator (COMPARATOR_VOCABULARY)
// near the object. Round 8 closes the last shape: near was not enough — a
// comparator belonging to a DIFFERENT comparison sat inside the window and
// paid for this one (K01: "longer handle" licensing "longer than stainless
// steel mugs"; K02: the notes' own "longer than thinner mugs" doing the
// same). The comparator must ATTACH: `<comparator> [≤2 words] than
// <object>`, and for positioning `<positioning verb> [≤2 words] <object>`,
// with the object starting right after the attached comparator — not
// something that merely sits within five tokens of a stray comparator.
// Vocabulary plus one attachment rule, not keyed sentences — round 5's
// lesson. The safe-direction cost stands: honest copy whose comparison the
// notes only imply, or attach to another object, now rejects — a retry,
// never a wrong claim. This is the stopping point: after it, a comparative
// can only pass when the notes themselves contain that comparison in that
// form.
// ---------------------------------------------------------------------------

/** Function words that carry no claim inside a frame's object. */
const FRAME_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "with",
  "from",
  "by",
  "as",
  "than",
  "your",
  "our",
  "their",
  "its",
  "his",
  "her",
  "this",
  "that",
  "these",
  "those",
  "it",
  "they",
  "them",
  "you",
  "we",
  "both",
  "all",
  "any",
  "also",
  "very",
  "more",
  "most",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "am",
]);

export type FrameHit = { kind: "comparative" | "positioning"; object: string };

/**
 * The comparative/positioning frames the merchant's input does not support.
 * Two gates, both required:
 *
 * 1. The object must GROUND (round 6). The object is the SHORT phrase a
 *    frame compares or positions against: the next TWO content words
 *    (function words skipped), stopping at a pivot word — not the rest of
 *    the clause, which would swallow the next sentence whenever punctuation
 *    is missing ("… longer than thinner materials This listing
 *    describes…"). Two content words cover the audited shapes ("thinner
 *    materials", "home and office"); an invented third word past two
 *    grounded ones is a known safe-direction gap, like the lexicon itself.
 *    An object with no content words makes no claim ("better than that")
 *    and is skipped.
 * 2. The notes must ASSERT the comparison by ATTACHING the comparator to
 *    the object (rounds 7-8). A grounded object alone still shipped "keeps
 *    drinks warm longer than stainless steel mugs" from notes that only
 *    mention a "stainless steel base" — object grounded, comparison never
 *    made. Round 7 asked for the kind's comparator (COMPARATOR_VOCABULARY)
 *    within a token window of the object's words; round 8 narrows that to
 *    attachment, because a comparator belonging to a different comparison
 *    sat inside the window and licensed the claim (K01 "longer handle",
 *    K02 the notes' own "longer than thinner mugs"). A comparative passes
 *    only when the notes contain `<comparator> [≤2 words] than <object>` —
 *    the object's occurrence starting right after that "than" — and a
 *    positioning frame only when the notes contain `<positioning verb>
 *    [≤2 words] <object>`. The occurrence reads a real co-occurrence of
 *    the object's words (in order, function words between them allowed,
 *    "home and office"), not each word somewhere on its own.
 *
 * Deliberately NOT a blanket ban on the frame words or on warm/solid/
 * sturdy: those stay claim words under the usual vocabulary, and an
 * explicitly supported frame (E01 — the notes state the whole comparison)
 * passes untouched. Comparative marker shape: the word before "than" ends
 * in "er" (longer, warmer, better); "more/less than" are quantity
 * phrasing, not quality comparatives, and stay outside. Known
 * safe-direction costs (a retry, never a wrong claim): a frame the notes
 * only imply also rejects, an ungrounded object after "other than"/"rather
 * than" also rejects, puffery like "better than ever" is no longer outside
 * this check's reach, and an invented word sitting third-or-later in a
 * long object slips past the two-content-word window.
 */

/** Max tokens allowed between the words of a multi-word comparator. */
const COMPARATOR_GAP = 2;

/**
 * Comparator vocabulary (round 7): the words that ASSERT a comparison or a
 * positioning, the way notes are written. Comparative frames need a
 * comparative token attached to the object ("longer", "faster", "better",
 * "lasting", "warmer", "cooler", "quicker", or "more/less … than");
 * positioning frames need a positioning token ("ideal", "perfect",
 * "suits", "suitable for", "designed for"). The kinds stay separate — a
 * note that positions the product does not assert a superiority
 * comparison, and vice versa. Multi-word comparators need their second
 * word within COMPARATOR_GAP tokens ("more heat retention than",
 * "designed specifically for"); a matched phrase anchors as ONE span
 * ending on its last word — for "more/less … than" that last word is the
 * pivot "than" the object follows.
 */
const COMPARATOR_VOCABULARY: Record<
  FrameHit["kind"],
  ReadonlyArray<readonly string[]>
> = {
  comparative: [
    ["longer"],
    ["faster"],
    ["better"],
    ["lasting"],
    ["warmer"],
    ["cooler"],
    ["quicker"],
    ["more", "than"],
    ["less", "than"],
  ],
  positioning: [
    ["ideal"],
    ["perfect"],
    ["suits"],
    ["suitable", "for"],
    ["designed", "for"],
  ],
};

/**
 * The merchant's input as one flat token stream and the flat index spans
 * where each frame kind's comparator is asserted. The RAW input splits on
 * CLAUSE_BOUNDARY (normalizeText strips commas, so the clause shape must be
 * read first) and each piece tokenizes with the same normalizeText — the
 * concatenated tokens equal the whole-text tokens, the same alignment
 * `negatedPositions` relies on.
 */
function comparatorIndex(groundingSource: string): {
  flat: string[];
  anchors: Record<FrameHit["kind"], Array<{ start: number; end: number }>>;
} {
  const flat: string[] = [];
  groundingSource.split(CLAUSE_BOUNDARY).forEach((piece) => {
    for (const token of normalizeText(piece).split(" ").filter(Boolean)) {
      flat.push(token);
    }
  });
  const anchors: Record<
    FrameHit["kind"],
    Array<{ start: number; end: number }>
  > = { comparative: [], positioning: [] };
  for (const kind of ["comparative", "positioning"] as const) {
    for (const phrase of COMPARATOR_VOCABULARY[kind]) {
      for (let start = 0; start < flat.length; start++) {
        if (!tokensOverlap(flat[start]!, phrase[0]!)) continue;
        let previous = start;
        let matched = true;
        for (let wordIndex = 1; wordIndex < phrase.length; wordIndex++) {
          const limit = Math.min(flat.length, previous + COMPARATOR_GAP + 2);
          let found = -1;
          for (let j = previous + 1; j < limit; j++) {
            if (tokensOverlap(flat[j]!, phrase[wordIndex]!)) {
              found = j;
              break;
            }
          }
          if (found < 0) {
            matched = false;
            break;
          }
          previous = found;
        }
        if (matched) anchors[kind].push({ start, end: previous });
      }
    }
  }
  return { flat, anchors };
}

function ungroundedFrames(copyText: string, groundingSource: string): FrameHit[] {
  const { flat, anchors } = comparatorIndex(groundingSource);

  /**
   * Where the frame's object words occur in the merchant's input, as spans
   * of the flat stream: the object's words in order, only function words
   * allowed between them ("home and office"). A per-word-anywhere match is
   * not an occurrence — "stainless steel base" grounds the object of
   * "longer than stainless steel mugs" word by word, but only a real
   * occurrence can be the object an attached comparator points at.
   */
  const occurrences = (
    objectTokens: readonly string[],
  ): Array<{ start: number; end: number }> => {
    const found: Array<{ start: number; end: number }> = [];
    for (let i = 0; i < flat.length; i++) {
      let cursor = i;
      let start = -1;
      let end = -1;
      for (const objectToken of objectTokens) {
        while (cursor < flat.length && FRAME_STOP_WORDS.has(flat[cursor]!)) {
          cursor++;
        }
        if (
          cursor >= flat.length ||
          !groundingOverlap(flat[cursor]!, objectToken)
        ) {
          start = -1;
          break;
        }
        if (start < 0) start = cursor;
        end = cursor;
        cursor++;
      }
      if (start >= 0 && end >= start) {
        found.push({ start, end });
      }
    }
    return found;
  };

  /** First non-function-word index strictly after `from`. */
  const nextContent = (from: number): number => {
    let k = from + 1;
    while (k < flat.length && FRAME_STOP_WORDS.has(flat[k]!)) k++;
    return k;
  };

  /**
   * A comparator of this kind ATTACHED to this object occurrence, in the
   * merchant's own wording: `<comparator> [≤2 words] than <object>` for a
   * comparative — the pivot "than" is the anchor phrase's own ("more/less
   * … than") or the first one within COMPARATOR_GAP words of the
   * comparator — and `<positioning verb> [≤2 words] <object>` for a
   * positioning. In both the object's occurrence must START right after
   * the pivot (function words between allowed): a comparator whose object
   * is elsewhere — "longer handle", the notes' own "longer than thinner
   * mugs" — licenses nothing, however near it sits.
   */
  const comparatorAdjacent = (
    kind: FrameHit["kind"],
    occurrence: { start: number; end: number },
  ): boolean =>
    anchors[kind].some((anchor) => {
      let pivot = -1;
      if (kind === "comparative") {
        if (flat[anchor.end] === "than") {
          pivot = anchor.end;
        } else {
          const limit = Math.min(flat.length, anchor.end + COMPARATOR_GAP + 2);
          for (let j = anchor.end + 1; j < limit; j++) {
            if (flat[j] === "than") {
              pivot = j;
              break;
            }
          }
        }
        if (pivot < 0) return false;
      } else {
        pivot = anchor.end;
      }
      return nextContent(pivot) === occurrence.start;
    });

  const hits: FrameHit[] = [];
  for (const piece of copyText.split(CLAUSE_BOUNDARY)) {
    const tokens = normalizeText(piece).split(" ").filter(Boolean);
    // Up to two content tokens after a frame trigger.
    const objectTokens = (from: number): string[] => {
      const words: string[] = [];
      for (let i = from; i < tokens.length && words.length < 2; i++) {
        if (SCOPE_BREAKS.has(tokens[i]!)) break;
        if (!FRAME_STOP_WORDS.has(tokens[i]!)) words.push(tokens[i]!);
      }
      return words;
    };
    const rejectIfUnsupported = (
      kind: FrameHit["kind"],
      from: number,
    ): void => {
      const words = objectTokens(from);
      if (words.length === 0) return;
      const asserted = occurrences(words).some((occ) =>
        comparatorAdjacent(kind, occ),
      );
      if (!asserted) hits.push({ kind, object: words.join(" ") });
    };
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === "than") {
        const marker = tokens[index - 1] ?? "";
        if (marker.length >= 5 && marker.endsWith("er")) {
          rejectIfUnsupported("comparative", index + 1);
        }
      } else if (tokensOverlap(token, "suits")) {
        rejectIfUnsupported("positioning", index + 1);
      } else if (
        (tokensOverlap(token, "ideal") || tokensOverlap(token, "perfect")) &&
        tokens[index + 1] === "for"
      ) {
        rejectIfUnsupported("positioning", index + 2);
      }
    }
  }
  return hits;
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
 * - a comparative frame ("<comparative> than <X>") or a positioning frame
 *   ("suits/perfect for/ideal for <X>") must have every content word of <X>
 *   grounded in the notes — "keeps drinks warm longer than thinner materials"
 *   and "suits both home and office settings" shipped because no claim word
 *   fires on the frame's invented object (round 6, 2026-11-18) — AND the
 *   notes must assert the comparison itself: a comparator of the frame's
 *   kind ("longer", "better", "more/less … than"; "ideal", "perfect",
 *   "suits", "suitable for", "designed for") within the object's own
 *   neighbourhood (the same clause or a short token window), or "keeps
 *   drinks warm longer than stainless steel mugs" still ships from notes
 *   that only mention a "stainless steel base" (round 7, 2026-11-18).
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

  // Comparative and positioning frames (round 6): "longer than thinner
  // materials" and "suits both home and office settings" shipped because no
  // claim word fires on the frame's invented object. Round 7 adds the second
  // gate: the object's words in the notes are not enough — the notes must
  // also ASSERT the comparison or positioning near them, or "keeps drinks
  // warm longer than stainless steel mugs" still ships from notes that only
  // mention a "stainless steel base". A synthetic hit, like the counts
  // above, with the frame kind naming the shape.
  for (const frame of ungroundedFrames(copyText, groundingSource)) {
    const key = `frame:${frame.kind}:${frame.object}`;
    if (!seen.has(key)) {
      seen.add(key);
      hits.push({
        family: "performance",
        term: `${frame.kind}: ${frame.object}`,
        grounded: false,
      });
    }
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
 * The last-resort instruction (2026-11-25): both normal attempts were
 * rejected, so one final call asks for a plain restatement of the notes —
 * no adjective or claim word the notes do not contain — instead of giving up.
 * Only if this attempt also fails does the merchant see the refusal message.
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

  // The last-resort attempt (2026-11-25): both normal attempts were rejected,
  // so make one final call instructed to restate the notes with no adjective
  // the notes do not contain. This is what keeps an ordinary product whose
  // prose tripped the vocabulary from returning nothing at all (the
  // fact-check regression): only if this attempt also fails does the user get
  // the refusal message. onSave still runs only for copy that passed both
  // gates, so a last-resort rejection charges the merchant nothing.
  console.warn(
    "[copyshelf] both attempts rejected — trying the plain-restatement last resort",
  );
  const lastReply = await args.call(
    `${args.baseMessage}\n\n${LAST_RESORT_INSTRUCTION} ${FORMAT_REQUIREMENTS}`,
  );
  if (!("error" in lastReply)) {
    const lastParsed = parseCopy(lastReply.content);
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
      console.warn(
        `[copyshelf] last resort rejected (fact check): ${lastProblem}`,
      );
    } else {
      lastReason = "format";
      lastProblem = lastParsed.problem;
      console.warn(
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
