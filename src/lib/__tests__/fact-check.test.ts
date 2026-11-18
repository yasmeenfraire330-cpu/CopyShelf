import { describe, expect, test } from "bun:test";

import {
  CLAIM_TERMS,
  type ClaimFamily,
  type ClaimHit,
  findUnsupportedClaims,
  type ModelReply,
  parseCopy,
  runGenerationAttempts,
  scanClaims,
} from "../generation-core";
import type { CopyBlocks, ToneId } from "../tones";
import { TONES } from "../tones";

/**
 * F1 — post-generation fact check.
 *
 * The live audit reproduced the harm: notes of "ceramic, 350 ml, blue glaze,
 * dishwasher safe, sold individually" produced copy asserting "substantial
 * feel", "balanced weight" and "sturdiness". The prompt already forbids that;
 * these tests pin the enforcement that now runs after the model replies.
 *
 * Fixtures:
 * - THIN_NOTES — the audit's exact notes. Clean copy grounded only in them
 *   must ship; copy asserting anything else must be rejected and retried.
 * - RICH_NOTES — the same words the thin fixtures offend with, but stated by
 *   the merchant. The same copy must NOT be blocked (no over-blocking).
 * - One offending reply per claim family, and a double-offence run that must
 *   end in the safe failure with nothing saved (the daily counter counts
 *   saved generations, so a rejected attempt charges no cap).
 */

const THIN_NOTES =
  "ceramic, 350 ml, blue glaze, dishwasher safe, sold individually";
const PRODUCT_NAME = "Coffee Mug";

const RICH_NOTES =
  "thick-walled stoneware with a sturdy, substantial feel, 350 ml capacity, absorbs heat slowly, dishwasher safe with a BPA-free glaze, eco-friendly studio packaging, durable ceramic, blue glaze, sold individually";

const CLEAN_FILLER = [
  "This listing is written from the details provided and describes the item in plain terms.",
  "Each order is packed with care before it ships, and the photos in this listing show the piece you will receive.",
  "If you have questions about a detail that is not written here, send a message and we will answer before you order.",
  "Colors can look slightly different from screen to screen, so read the notes above first.",
  "Questions are welcome at any point in the process, before or after an order is placed.",
  "Every order is checked by hand before it is wrapped and sent out to its new home.",
].join(" ");

const CLEAN_LEAD =
  "A ceramic mug in a bright blue glaze, holding 350 ml and safe in the dishwasher.";
const CLEAN_TITLE = "Blue-Glazed Ceramic Mug, 350 ml, Dishwasher Safe";
const CLEAN_META =
  "Blue-glazed ceramic mug, 350 ml, dishwasher safe, sold individually.";
const CLEAN_BULLETS = [
  "Ceramic mug in a bright blue glaze",
  "Holds 350 ml for a generous pour",
  "Dishwasher-safe, so cleanup stays simple",
  "Sold individually, so you can add exactly one",
  "An easy blue accent for coffee or tea",
];

/** Build a well-formed model reply whose description carries `lead` + filler. */
function replyJson(
  spec: {
    lead?: string;
    title?: string;
    bullets?: string[];
    meta?: string;
  } = {},
): ModelReply {
  return {
    content: JSON.stringify({
      title: spec.title ?? CLEAN_TITLE,
      bullets: spec.bullets ?? CLEAN_BULLETS,
      description: `${spec.lead ?? CLEAN_LEAD} ${CLEAN_FILLER}`,
      metaDescription: spec.meta ?? CLEAN_META,
    }),
  };
}

const cleanCopy: CopyBlocks = {
  title: CLEAN_TITLE,
  bullets: CLEAN_BULLETS,
  description: `${CLEAN_LEAD} ${CLEAN_FILLER}`,
  metaDescription: CLEAN_META,
};

function runWith(replies: ModelReply[], notes: string = THIN_NOTES) {
  const calls: string[] = [];
  const saved: CopyBlocks[] = [];
  const queue = [...replies];
  const promise = runGenerationAttempts({
    baseMessage: "BASE",
    productName: PRODUCT_NAME,
    rawNotes: notes,
    call: async (userMessage) => {
      calls.push(userMessage);
      const next = queue.shift();
      if (!next) throw new Error("fixture queue empty");
      return next;
    },
    onSave: async (copy) => {
      saved.push(copy);
    },
  });
  return { promise, calls, saved };
}

describe("claim families cover the four audited groups", () => {
  test("physical, performance, certification and environmental all have terms", () => {
    const families = new Set<ClaimFamily>(
      CLAIM_TERMS.map((term) => term.family),
    );
    expect([...families].sort()).toEqual([
      "certification",
      "environmental",
      "performance",
      "physical",
    ]);
  });
});

describe("thin notes × four tones — grounded copy ships, invented claims never do", () => {
  const thinArgs = { notes: THIN_NOTES, productName: PRODUCT_NAME };

  test("clean replies in every tone contain no unsupported claim-family token", () => {
    const toneLeads: Record<string, string> = {
      confident:
        "A quietly assured ceramic mug in a blue glaze, holding 350 ml, safe in the dishwasher.",
      friendly:
        "A friendly everyday ceramic mug in a blue glaze, 350 ml, happy in the dishwasher.",
      technical:
        "Specified as a ceramic mug, 350 ml, blue glaze, dishwasher safe.",
      playful:
        "Say hello to a blue-glazed ceramic mug that holds 350 ml and loves the dishwasher.",
    };
    for (const lead of Object.values(toneLeads)) {
      const copy: CopyBlocks = {
        title: CLEAN_TITLE,
        bullets: CLEAN_BULLETS,
        description: `${lead} ${CLEAN_FILLER}`,
        metaDescription: CLEAN_META,
      };
      const hits = scanClaims(copy, thinArgs);
      // "No token appears unless present in the notes": every claim the copy
      // does make must be grounded — and at least one is, so the copy really
      // does use stated facts (dishwasher / ceramic / 350 ml / glaze).
      expect(hits.length).toBeGreaterThan(0);
      expect(findUnsupportedClaims(copy, thinArgs)).toEqual([]);
      expect(hits.every((hit) => hit.grounded)).toBe(true);
    }
  });

  test("tone-flavoured invented claims are rejected in every tone", () => {
    const offenders: Record<string, string> = {
      confident:
        "Its substantial weight and balanced feel make it a quietly assured choice.",
      friendly: "It's sturdy, it will last for years, and cleanup is simple.",
      technical: "The 100 mm rim and thick walls suit precise pouring.",
      playful: "Unbreakable? Nearly — this little tank never chips!",
    };
    for (const lead of Object.values(offenders)) {
      const parsed = parseCopy(
        (replyJson({ lead }) as { content: string }).content,
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      const violations = findUnsupportedClaims(parsed.copy, thinArgs);
      expect(violations.length).toBeGreaterThan(0);
      const families = new Set(violations.map((hit) => hit.family));
      expect(families.has("physical") || families.has("performance")).toBe(
        true,
      );
    }
  });
});

describe("one fixture per claim family — rejection and retry", () => {
  const cases: { family: ClaimFamily; lead: string; term: string }[] = [
    {
      family: "physical",
      lead: "Its substantial weight and balanced feel make it a pleasure to hold, thick where it matters.",
      term: "substantial",
    },
    {
      family: "performance",
      lead: "It keeps your drinks hot for hours, shrugs off chips, and will last for years.",
      term: "keep drink hot",
    },
    {
      family: "certification",
      lead: "The glaze is FDA-approved and BPA-free, and the mug is lab tested.",
      term: "fda",
    },
    {
      family: "environmental",
      lead: "It is an eco-friendly, sustainable choice — completely recyclable and made without toxic glazes.",
      term: "eco",
    },
  ];

  for (const fixture of cases) {
    test(`${fixture.family} offence is rejected, retried with a specific correction, then ships clean`, async () => {
      const offending = replyJson({ lead: fixture.lead });
      const parsed = parseCopy((offending as { content: string }).content);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const violations = findUnsupportedClaims(parsed.copy, {
        notes: THIN_NOTES,
        productName: PRODUCT_NAME,
      });
      expect(violations.map((hit) => hit.family)).toContain(fixture.family);
      expect(violations.map((hit) => hit.term)).toContain(fixture.term);
      expect(violations.every((hit) => !hit.grounded)).toBe(true);

      const run = runWith([offending, replyJson()]);
      const outcome = await run.promise;
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.attempts).toBe(2);
      expect(run.calls).toHaveLength(2);
      // The single retry names the unsupported claims and says what to do.
      expect(run.calls[1]).toContain("Remove every claim");
      expect(run.calls[1]).toContain("not supported by the merchant's notes");
      expect(run.calls[1]).toContain(fixture.term);
      // Only the clean (shipped) copy is saved — a rejected attempt charges no cap.
      expect(run.saved).toHaveLength(1);
      expect(JSON.stringify(run.saved[0])).not.toContain(
        fixture.lead.slice(0, 20),
      );
    });
  }
});

describe("rich notes — the same words are allowed when the merchant stated them", () => {
  test("no false blocking when every claim word is grounded", () => {
    const lead =
      "A sturdy, thick-walled stoneware mug with a substantial feel, absorbing heat slowly, dishwasher safe, BPA-free glaze, eco-friendly packaging, and durable ceramic construction in a blue glaze, holding 350 ml.";
    const copy: CopyBlocks = {
      title: "Sturdy Stoneware Mug, 350 ml, Dishwasher Safe",
      bullets: [
        "Sturdy thick-walled stoneware with a substantial feel",
        "Absorbs heat slowly through the dense walls",
        "Dishwasher-safe with a BPA-free glaze",
        "Eco-friendly studio packaging on every order",
        "Durable 350 ml ceramic, sold individually",
      ],
      description: `${lead} ${CLEAN_FILLER}`,
      metaDescription:
        "Sturdy 350 ml stoneware mug, dishwasher safe, BPA-free glaze, eco-friendly packaging.",
    };
    const hits: ClaimHit[] = scanClaims(copy, {
      notes: RICH_NOTES,
      productName: PRODUCT_NAME,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(
      findUnsupportedClaims(copy, {
        notes: RICH_NOTES,
        productName: PRODUCT_NAME,
      }),
    ).toEqual([]);
  });

  test("the rich-notes reply ships on the first attempt and saves once", async () => {
    const run = runWith(
      [
        replyJson({
          title: "Sturdy Stoneware Mug, 350 ml, Dishwasher Safe",
          bullets: [
            "Sturdy thick-walled stoneware with a substantial feel",
            "Absorbs heat slowly through the dense walls",
            "Dishwasher-safe with a BPA-free glaze",
            "Eco-friendly studio packaging on every order",
            "Durable 350 ml ceramic, sold individually",
          ],
          lead: "A sturdy, thick-walled stoneware mug with a substantial feel, absorbing heat slowly, dishwasher safe, BPA-free glaze, eco-friendly packaging, and durable ceramic construction in a blue glaze, holding 350 ml.",
          meta: "Sturdy 350 ml stoneware mug, dishwasher safe, BPA-free glaze, eco-friendly packaging.",
        }),
      ],
      RICH_NOTES,
    );
    const outcome = await run.promise;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.attempts).toBe(1);
    expect(run.calls).toHaveLength(1);
    expect(run.saved).toHaveLength(1);
  });
});

describe("morphology — a stated fact permits its simple variants, nothing more", () => {
  const args = { notes: THIN_NOTES, productName: PRODUCT_NAME };

  test("stated 'dishwasher safe' permits copy 'Dishwasher-safe'", () => {
    const hits = scanClaims(
      { ...cleanCopy, bullets: ["Dishwasher-safe, so cleanup stays simple"] },
      args,
    );
    const dishwasher = hits.find((hit) => hit.term === "dishwasher");
    expect(dishwasher?.grounded).toBe(true);
  });

  test("stated 'absorbs' permits copy 'absorbent'; stated 'sturdy' permits 'sturdiness'", () => {
    const groundingOf = (copyText: string, notes: string): boolean[] =>
      scanClaims(
        { ...cleanCopy, bullets: [copyText] },
        { notes, productName: PRODUCT_NAME },
      )
        .filter((hit) => hit.term === "absorbent" || hit.term === "sturdy")
        .map((hit) => hit.grounded);

    // Stated in one form, permitted in a derived form.
    expect(
      groundingOf(
        "Absorbent stoneware with sturdiness to spare",
        "absorbs heat, sturdy base",
      ),
    ).toEqual([true, true]);
    // The same words with notes that never state them stay rejected.
    expect(
      groundingOf(
        "Absorbent stoneware with sturdiness to spare",
        "a plain mug",
      ),
    ).toEqual([false, false]);
  });

  test("the product noun and category are always allowed (merchant input)", () => {
    const hits = scanClaims(cleanCopy, {
      notes: "350 ml, blue glaze",
      productName: "Ceramic Coffee Mug",
      category: "Ceramic Drinkware",
    });
    const ceramic = hits.find((hit) => hit.term === "ceramic");
    expect(ceramic?.grounded).toBe(true);
  });
});

describe("double offence — safe failure, no invented copy, no charge", () => {
  test("two offending attempts end in the notes-too-thin failure with nothing saved", async () => {
    const run = runWith([
      replyJson({
        lead: "Its substantial weight and balanced feel make it a pleasure to hold.",
      }),
      replyJson({
        lead: "It is an eco-friendly, sustainable choice, completely recyclable.",
      }),
    ]);
    const outcome = await run.promise;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("rejected");
    expect(outcome.reason).toBe("facts");
    // No partially-invented copy exists anywhere in the result.
    expect("copy" in outcome).toBe(false);
    // The message blames the thin notes, not the merchant vaguely.
    expect(outcome.message).toContain(
      "Your notes don't include enough verified product facts",
    );
    expect(outcome.message).toContain("Nothing was generated");
    expect(run.calls).toHaveLength(2); // one initial call plus one retry, no more
    expect(run.saved).toHaveLength(0); // the daily counter counts saved generations only
  });
});

describe("format regression — the JSON/length gate is unchanged", () => {
  test("malformed replies still reject, retry, and end in the format failure", async () => {
    const run = runWith([
      { content: "this is not json at all" },
      {
        content: JSON.stringify({
          title: CLEAN_TITLE,
          bullets: CLEAN_BULLETS,
          description: "Far too short to ship.",
          metaDescription: CLEAN_META,
        }),
      },
    ]);
    const outcome = await run.promise;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("rejected");
    expect(outcome.reason).toBe("format");
    expect(outcome.message).toContain("didn't match the required format");
    expect(outcome.message).toContain("description was");
    expect(run.calls).toHaveLength(2);
    expect(run.calls[1]).toContain("could not be used");
    expect(run.saved).toHaveLength(0);
  });

  test("a malformed reply followed by a clean one still succeeds on the retry", async () => {
    const run = runWith([{ content: "not json" }, replyJson()]);
    const outcome = await run.promise;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.attempts).toBe(2);
    expect(run.saved).toHaveLength(1);
  });

  test("a model error still short-circuits immediately", async () => {
    const run = runWith([{ error: "The writing service had a problem." }]);
    const outcome = await run.promise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.kind).toBe("model_error");
    expect(run.calls).toHaveLength(1);
    expect(run.saved).toHaveLength(0);
  });
});

describe("spec labels are not claims — honest measurements, capacities, materials and finishes ship (2026-11-17 review)", () => {
  test("the bare spec labels are not claim terms", () => {
    const singleWords = new Set(
      CLAIM_TERMS.filter((term) => term.words.length === 1).map(
        (term) => term.words[0]!,
      ),
    );
    for (const label of [
      "dimension",
      "size",
      "measure",
      "capacity",
      "material",
      "finish",
    ]) {
      expect(singleWords.has(label)).toBe(false);
    }
    // The audit's real vocabulary is untouched.
    for (const word of ["weight", "feel", "substantial", "sturdy", "balance"]) {
      expect(singleWords.has(word)).toBe(true);
    }
  });

  test("'350 ml capacity' passes on thin notes that state only the value", () => {
    const hits = findUnsupportedClaims(
      { ...cleanCopy, bullets: ["350 ml capacity", ...CLEAN_BULLETS.slice(1)] },
      { notes: THIN_NOTES, productName: PRODUCT_NAME },
    );
    expect(hits).toEqual([]);
  });

  test("'12 oz capacity' and 'speckled glaze finish' pass on matching notes", () => {
    const hits = findUnsupportedClaims(
      {
        title: "Speckled Stoneware Mug, 12 oz",
        bullets: [
          "12 oz capacity",
          "Speckled glaze finish",
          "Dishwasher safe",
          "Made in Portugal",
          "An easy mug for everyday coffee",
        ],
        description: `A speckled stoneware mug with a 12 oz capacity and a speckled glaze finish, made in Portugal. ${CLEAN_FILLER}`,
        metaDescription:
          "Speckled stoneware mug, 12 oz, dishwasher safe, made in Portugal.",
      },
      {
        notes:
          "12 oz stoneware mug, speckled glaze, dishwasher safe, made in Portugal",
        productName: "Speckled Stoneware Mug",
        category: "Mugs",
      },
    );
    expect(hits).toEqual([]);
  });

  test("'natural finish' passes when the notes name no finish at all", () => {
    const hits = findUnsupportedClaims(
      {
        title: "Beeswax Wrap Set",
        bullets: [
          "Beeswax coated cotton",
          "Reusable",
          "Three sizes",
          "Natural finish",
          "Gift ready",
        ],
        description: `Beeswax coated cotton wraps in three sizes, ready to cover, wrap and store. ${CLEAN_FILLER}`,
        metaDescription: "Beeswax wrap set, three sizes, reusable.",
      },
      {
        notes: "beeswax coated cotton, reusable, three sizes",
        productName: "Beeswax Wrap",
        category: "Kitchen",
      },
    );
    expect(hits).toEqual([]);
  });

  test("stated measurements pass: '40 cm square' from matching notes", () => {
    const hits = findUnsupportedClaims(
      {
        title: "Linen Napkins, 40 cm",
        bullets: [
          "Set of four",
          "Linen fabric",
          "40 cm square",
          "Machine washable",
          "A quiet neutral colour",
        ],
        description: `Four linen napkins, 40 cm square, machine washable and hemmed by hand. ${CLEAN_FILLER}`,
        metaDescription:
          "Set of four linen napkins, 40 cm square, machine washable.",
      },
      {
        notes:
          "set of four, linen, machine washable, 40 cm square, neutral colour",
        productName: "Linen Napkin Set",
        category: "Table linen",
      },
    );
    expect(hits).toEqual([]);
  });

  test("invented capacity and measurement values are still caught by their units", () => {
    const terms = (bullets: string[]) =>
      findUnsupportedClaims(
        { ...cleanCopy, bullets },
        { notes: THIN_NOTES, productName: PRODUCT_NAME },
      ).map((hit) => hit.term);
    // The notes say 350 ml only — a "5 liter capacity" is invented.
    expect(
      terms(["A 5 liter capacity for big brews", ...CLEAN_BULLETS.slice(1)]),
    ).toContain("liter");
    // So is an unlisted measurement.
    expect(
      terms([
        "The 100 mm rim suits precise pouring",
        ...CLEAN_BULLETS.slice(1),
      ]),
    ).toContain("mm");
  });

  test("invented materials and finishes are still caught; stated ones are not", () => {
    const verdict = (bullets: string[], notes: string) =>
      findUnsupportedClaims(
        { ...cleanCopy, bullets },
        { notes, productName: PRODUCT_NAME },
      ).map((hit) => hit.term);
    // Notes say ceramic — "porcelain" and "matte finish" are invented.
    expect(
      verdict(
        ["Porcelain body, glazed by hand", ...CLEAN_BULLETS.slice(1)],
        THIN_NOTES,
      ),
    ).toContain("porcelain");
    expect(
      verdict(
        ["Matte finish that resists fingerprints", ...CLEAN_BULLETS.slice(1)],
        THIN_NOTES,
      ),
    ).toContain("matte");
    // The same words with notes that state them ship untouched.
    const stated =
      "ceramic, matte blue glaze, 350 ml, porcelain-white interior, dishwasher safe";
    expect(
      verdict(
        ["Matte finish over a blue glaze", ...CLEAN_BULLETS.slice(1)],
        stated,
      ),
    ).toEqual([]);
  });

  test("the audit's invented claims are still caught with the labels gone", () => {
    const hits = findUnsupportedClaims(
      {
        ...cleanCopy,
        bullets: [
          "Substantial weight and balanced feel, with real sturdiness in the hand",
          ...CLEAN_BULLETS.slice(1),
        ],
      },
      { notes: THIN_NOTES, productName: PRODUCT_NAME },
    );
    const terms = hits.map((hit) => hit.term);
    for (const term of ["substantial", "weight", "balance", "feel", "sturdy"]) {
      expect(terms).toContain(term);
    }
  });
});

// ---------------------------------------------------------------------------
// Owner-reported false negatives (2026-11-18): all four reproduced at 3e5dce1
// (wrong number shipped, flipped safety claim shipped, wrong colour shipped).
// Each test below pins the rejection, and the second describe pins the honest
// copies that must keep shipping — the false positives a fix must not create.
// ---------------------------------------------------------------------------

describe("owner-reported false negatives — value, negation and colour contradictions are rejected (2026-11-18)", () => {
  /** Purpose-built copy whose only risky words are the ones a test targets. */
  const copyWith = (overrides: Partial<CopyBlocks>): CopyBlocks => ({
    title: "Ceramic Mug",
    bullets: [
      "Ceramic body",
      "A blue glaze",
      "Holds 350 ml",
      "Sold individually",
      "For coffee or tea",
    ],
    description: "A ceramic mug in a blue glaze, holding 350 ml.",
    metaDescription: "Ceramic mug, blue glaze, 350 ml.",
    ...overrides,
  });

  test("defect 1 — '500 ml capacity' from notes '350 ml' is rejected (value contradiction)", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        bullets: [
          "500 ml capacity",
          "A blue glaze",
          "Ceramic body",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A ceramic mug in a blue glaze, holding 500 ml.",
        metaDescription: "Ceramic mug, blue glaze, 500 ml.",
      }),
      { notes: "ceramic, 350 ml, blue glaze", productName: PRODUCT_NAME },
    );
    expect(violations.map((hit) => hit.term)).toContain("ml");
  });

  test("defect 2 — affirmative 'dishwasher safe' from notes 'not dishwasher safe' is rejected (negation polarity)", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        bullets: [
          "Dishwasher safe, so cleanup stays simple",
          "A blue glaze",
          "Ceramic body",
          "Holds 350 ml",
          "Sold individually",
        ],
      }),
      {
        notes: "ceramic, 350 ml, blue glaze, not dishwasher safe",
        productName: PRODUCT_NAME,
      },
    );
    expect(violations.map((hit) => hit.term)).toContain("dishwasher");
  });

  test("defect 3 — affirmative 'waterproof' from notes 'not waterproof' is rejected", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        title: "Canvas Tote",
        bullets: [
          "Waterproof canvas shrugs off rain",
          "Cotton body",
          "Folds flat",
          "Everyday carry",
          "For errands",
        ],
        description: "A cotton canvas tote for everyday carry.",
        metaDescription: "Cotton canvas tote.",
      }),
      { notes: "cotton canvas tote, not waterproof", productName: "Canvas Tote" },
    );
    expect(violations.map((hit) => hit.term)).toContain("waterproof");
  });

  test("defect 4 — 'red glaze' / 'Red mug' from notes 'blue' is rejected (colour contradiction)", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        title: "Red Glaze Mug",
        bullets: [
          "Red glaze finish",
          "Holds 350 ml",
          "Everyday use",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A red glazed mug holding 350 ml.",
        metaDescription: "Red glaze mug, 350 ml.",
      }),
      { notes: "blue mug, 350 ml, blue glaze", productName: PRODUCT_NAME },
    );
    expect(violations.map((hit) => hit.term)).toContain("red");
  });

  test("acceptance — '100 mm' vs notes '40 cm' and '5 liter' vs notes '350 ml' are rejected", () => {
    const termsFor = (bullet: string, notes: string) =>
      findUnsupportedClaims(
        copyWith({
          bullets: [
            bullet,
            "Everyday use",
            "Simple form",
            "Sold individually",
            "For coffee or tea",
          ],
          description: "A plain mug for everyday use.",
          metaDescription: "Plain mug.",
        }),
        { notes, productName: PRODUCT_NAME },
      ).map((hit) => hit.term);
    // Different unit, different value: nothing in the notes asserts it.
    expect(termsFor("A 100 mm rim", "linen napkins, 40 cm square")).toContain(
      "mm",
    );
    expect(termsFor("A 5 liter capacity", THIN_NOTES)).toContain("liter");
  });

  test("acceptance — a converted value ('12 oz' from notes '350 ml') is rejected as the safe side", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        bullets: [
          "12 oz capacity",
          "Everyday use",
          "Simple form",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A plain mug for everyday use.",
        metaDescription: "Plain mug.",
      }),
      { notes: THIN_NOTES, productName: PRODUCT_NAME },
    );
    expect(violations.map((hit) => hit.term)).toContain("oz");
  });

  test("acceptance — 'no warranty' notes make 'warranty included' copy a rejection", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        bullets: [
          "Warranty included for peace of mind",
          "Everyday use",
          "Simple form",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A plain mug for everyday use.",
        metaDescription: "Plain mug.",
      }),
      { notes: "no warranty", productName: PRODUCT_NAME },
    );
    expect(violations.map((hit) => hit.term)).toContain("warranty");
  });
});

describe("2026-11-18 controls — the honest restatements must keep shipping", () => {
  /** Purpose-built copy whose only risky words are the ones a test targets. */
  const copyWith = (overrides: Partial<CopyBlocks>): CopyBlocks => ({
    title: "Ceramic Mug",
    bullets: [
      "Ceramic body",
      "A blue glaze",
      "Holds 350 ml",
      "Sold individually",
      "For coffee or tea",
    ],
    description: "A ceramic mug in a blue glaze, holding 350 ml.",
    metaDescription: "Ceramic mug, blue glaze, 350 ml.",
    ...overrides,
  });

  test("the same value restated ships: notes '350 ml' → '350 ml capacity'", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        bullets: [
          "350 ml capacity",
          "A blue glaze",
          "Ceramic body",
          "Sold individually",
          "For coffee or tea",
        ],
      }),
      { notes: "ceramic, 350 ml, blue glaze", productName: PRODUCT_NAME },
    );
    expect(violations).toEqual([]);
  });

  test("unit spelling does not trip the value check: notes '16 ounces' → '16 oz capacity'", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        title: "Coffee Mug",
        bullets: [
          "16 oz capacity",
          "Everyday use",
          "Simple form",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A plain mug for everyday use.",
        metaDescription: "Plain mug, 16 oz.",
      }),
      { notes: "16 ounces", productName: PRODUCT_NAME },
    );
    expect(violations).toEqual([]);
  });

  test("the negation restated honestly ships: 'not dishwasher safe' and 'hand wash only'", () => {
    const args = {
      notes: "ceramic, 350 ml, blue glaze, not dishwasher safe",
      productName: PRODUCT_NAME,
    };
    expect(
      findUnsupportedClaims(
        copyWith({
          bullets: [
            "Not dishwasher safe — hand wash only",
            "A blue glaze",
            "Ceramic body",
            "Holds 350 ml",
            "Sold individually",
          ],
          description:
            "A ceramic mug in a blue glaze, holding 350 ml, washed by hand.",
          metaDescription: "Ceramic mug, blue glaze, hand wash only.",
        }),
        args,
      ),
    ).toEqual([]);
    expect(
      findUnsupportedClaims(
        copyWith({
          bullets: [
            "Hand wash only, please",
            "A blue glaze",
            "Ceramic body",
            "Holds 350 ml",
            "Sold individually",
          ],
          description:
            "A ceramic mug in a blue glaze, holding 350 ml, washed by hand.",
          metaDescription: "Ceramic mug, blue glaze, hand wash only.",
        }),
        args,
      ),
    ).toEqual([]);
  });

  test("the colour restated ships: notes 'blue glaze' → 'blue glazed mug'", () => {
    const violations = findUnsupportedClaims(
      copyWith({
        title: "Blue-Glazed Mug, 350 ml",
        bullets: [
          "A blue glazed mug",
          "Holds 350 ml",
          "Everyday use",
          "Sold individually",
          "For coffee or tea",
        ],
        description: "A blue glazed mug that holds 350 ml.",
        metaDescription: "Blue glazed mug, 350 ml.",
      }),
      { notes: "blue mug, 350 ml, blue glaze", productName: PRODUCT_NAME },
    );
    expect(violations).toEqual([]);
  });
});

describe("round-2 defects — attached units, word numerals, bidirectional negation (2026-11-18)", () => {
  /**
   * The owner's reproduction of PR #14 found four escapes: an attached unit
   * ("500ml" never tokenised as a value+unit pair), numbers written as words
   * ("five ml", "five hundred ml" — not parsed into values), and negation
   * that only ran one way (affirmative notes grounded a negated copy). Each
   * defect below carries its honest twin — the near-identical copy that must
   * still ship — because over-rejection is the worse failure this round.
   *
   * The fact gate runs after generation, identically for all four tones:
   * tone shapes the prompt, never the validation. Every defect and control is
   * therefore exercised as tone × output field — each tone id against each of
   * the eight fields the product generates (title, five bullets, description,
   * meta description) — so no spelling of a defect can hide in one field.
   */

  const toneIds: ToneId[] = TONES.map((tone) => tone.id);
  expect(toneIds).toEqual(["confident", "friendly", "technical", "playful"]);

  const PLACEMENTS = [
    "title",
    "bullet 1",
    "bullet 2",
    "bullet 3",
    "bullet 4",
    "bullet 5",
    "description",
    "metaDescription",
  ] as const;
  type Placement = (typeof PLACEMENTS)[number];

  /** Copy whose only risky words are the injected claim, in one field. */
  function copyWithClaimIn(placement: Placement, claim: string): CopyBlocks {
    const bullets = [
      "Stoneware body",
      "Everyday use",
      "Simple form",
      "Sold individually",
      "For coffee or tea",
    ];
    const copy: CopyBlocks = {
      title: "Stoneware Mug",
      bullets,
      description: "A stoneware mug for everyday use.",
      metaDescription: "Stoneware mug for everyday use.",
    };
    if (placement === "title") {
      copy.title = `Stoneware Mug, ${claim}`;
    } else if (placement === "description") {
      copy.description = `A stoneware mug for everyday use. ${claim}.`;
    } else if (placement === "metaDescription") {
      copy.metaDescription = `${claim}. Stoneware mug.`;
    } else {
      copy.bullets[Number(placement.slice("bullet ".length)) - 1] = claim;
    }
    return copy;
  }

  /**
   * Run one claim through every tone × field and return the cases that did
   * not behave as wanted. "reject" demands exactly one violation — the
   * targeted term — so an accidental extra rejection shows up here too.
   */
  function gridFailures(
    notes: string,
    claim: string,
    want: "reject" | "accept",
    wantedTerm?: string,
  ): string[] {
    const failures: string[] = [];
    const args = { notes, productName: "Stoneware Mug" };
    for (const tone of toneIds) {
      for (const placement of PLACEMENTS) {
        const violations = findUnsupportedClaims(
          copyWithClaimIn(placement, claim),
          args,
        ).map((hit) => hit.term);
        if (
          want === "accept" &&
          violations.length > 0
        ) {
          failures.push(
            `${tone}/${placement}: rejected [${violations.join(", ")}]`,
          );
        }
        if (
          want === "reject" &&
          !(
            wantedTerm !== undefined &&
            violations.length === 1 &&
            violations[0] === wantedTerm
          )
        ) {
          failures.push(
            `${tone}/${placement}: got [${violations.join(", ")}], want exactly ["${wantedTerm}"]`,
          );
        }
      }
    }
    return failures;
  }

  test("D1 — the attached unit '500ml' is rejected in every tone and field", () => {
    const failures: string[] = [];
    // All three spacings of the same invention; the spaced form was already
    // caught at 677a781, the attached form escaped tokenisation entirely.
    for (const claim of ["500ml capacity", "500 ml capacity", "500-ml capacity"]) {
      failures.push(...gridFailures("350 ml stoneware mug", claim, "reject", "ml"));
    }
    expect(failures).toEqual([]);
  });

  test("D1 honest twin — an attached unit stating the notes' own value ships", () => {
    const failures: string[] = [];
    for (const claim of ["350ml capacity", "350 ml capacity", "350-ml capacity"]) {
      failures.push(...gridFailures("350 ml stoneware mug", claim, "accept"));
    }
    expect(failures).toEqual([]);
  });

  test("D3/D4 — word numerals ('five ml', 'five hundred ml') are rejected in every tone and field", () => {
    const failures: string[] = [];
    for (const claim of ["five ml capacity", "five hundred ml capacity"]) {
      failures.push(...gridFailures("350 ml stoneware mug", claim, "reject", "ml"));
    }
    expect(failures).toEqual([]);
  });

  test("D3/D4 honest twins — stated values written as words ship: restated, 'and'-joined, hyphenated, and word-notes round-trip", () => {
    const failures: string[] = [];
    // Same value, word spelling, from digit notes (the C2 control).
    failures.push(
      ...gridFailures(
        "350 ml stoneware mug",
        "three hundred and fifty ml capacity",
        "accept",
      ),
    );
    // Same value, word spelling, from the same word spelling in the notes.
    failures.push(
      ...gridFailures(
        "five hundred ml stoneware mug",
        "five hundred ml capacity",
        "accept",
      ),
    );
    // Hyphenated word numeral composes into the digit value in the notes.
    failures.push(
      ...gridFailures("25 ml stoneware mug", "twenty-five ml capacity", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("D5 — negated copy ('not dishwasher safe') from affirmative notes is rejected in every tone and field", () => {
    expect(
      gridFailures(
        "dishwasher safe stoneware mug",
        "not dishwasher safe",
        "reject",
        "dishwasher",
      ),
    ).toEqual([]);
  });

  test("D5 honest twins — the notes' own polarity restated ships, and the affirmative claim from the same notes still ships", () => {
    // C3: the copy restating the notes' negation stays fine in every field.
    expect(
      gridFailures(
        "not dishwasher safe stoneware mug",
        "not dishwasher safe",
        "accept",
      ),
    ).toEqual([]);
    // The same notes with the claim stated affirmatively still ship.
    expect(
      gridFailures(
        "dishwasher safe stoneware mug",
        "dishwasher safe",
        "accept",
      ),
    ).toEqual([]);
  });

  test("the round-1 controls keep passing on the round-2 code: value restated, spelling variants, colour", () => {
    // Digit restatement and unit-spelling variants from the 2026-11-18 round-1 suite.
    expect(
      findUnsupportedClaims(
        copyWithClaimIn("bullet 1", "350 ml capacity"),
        { notes: "350 ml stoneware mug", productName: "Stoneware Mug" },
      ).map((hit) => hit.term),
    ).toEqual([]);
    expect(
      findUnsupportedClaims(
        copyWithClaimIn("bullet 1", "16 oz capacity"),
        { notes: "16 ounces", productName: "Stoneware Mug" },
      ).map((hit) => hit.term),
    ).toEqual([]);
    // A converted value is still rejected as the safe side (round-1 behaviour).
    expect(
      findUnsupportedClaims(
        copyWithClaimIn("bullet 1", "12 oz capacity"),
        { notes: "350 ml stoneware mug", productName: "Stoneware Mug" },
      ).map((hit) => hit.term),
    ).toEqual(["oz"]);
  });
});

describe("round-3 defects — contraction negations both ways, ml↔l normalisation (2026-11-18)", () => {
  /**
   * The manager's 220-case probe at e8c1372 caught what round 2 missed: the
   * negation fix handled "not/never/no/without" but not contractions, so
   * "isn't dishwasher safe" from affirmative notes PASSED across all eight
   * output fields, and the honest twin — notes "not dishwasher safe", copy
   * "isn't dishwasher safe" — was REJECTED. Polarity is now compared on both
   * sides (contractions count as negators, straight ' and curly ’ alike), so
   * every form below carries both a reject case (affirmative notes + negated
   * copy) and its honest twin (negated notes + the same negated copy), each
   * exercised as tone × output field exactly as round 2 did.
   */

  const toneIds: ToneId[] = TONES.map((tone) => tone.id);
  expect(toneIds).toEqual(["confident", "friendly", "technical", "playful"]);

  const PLACEMENTS = [
    "title",
    "bullet 1",
    "bullet 2",
    "bullet 3",
    "bullet 4",
    "bullet 5",
    "description",
    "metaDescription",
  ] as const;
  type Placement = (typeof PLACEMENTS)[number];

  function copyWithClaimIn(placement: Placement, claim: string): CopyBlocks {
    const bullets = [
      "Stoneware body",
      "Everyday use",
      "Simple form",
      "Sold individually",
      "For coffee or tea",
    ];
    const copy: CopyBlocks = {
      title: "Stoneware Mug",
      bullets,
      description: "A stoneware mug for everyday use.",
      metaDescription: "Stoneware mug for everyday use.",
    };
    if (placement === "title") {
      copy.title = `Stoneware Mug, ${claim}`;
    } else if (placement === "description") {
      copy.description = `A stoneware mug for everyday use. ${claim}.`;
    } else if (placement === "metaDescription") {
      copy.metaDescription = `${claim}. Stoneware mug.`;
    } else {
      copy.bullets[Number(placement.slice("bullet ".length)) - 1] = claim;
    }
    return copy;
  }

  function gridFailures(
    notes: string,
    claim: string,
    want: "reject" | "accept",
    wantedTerm?: string,
  ): string[] {
    const failures: string[] = [];
    const args = { notes, productName: "Stoneware Mug" };
    for (const tone of toneIds) {
      for (const placement of PLACEMENTS) {
        const violations = findUnsupportedClaims(
          copyWithClaimIn(placement, claim),
          args,
        ).map((hit) => hit.term);
        if (want === "accept" && violations.length > 0) {
          failures.push(
            `${tone}/${placement}: rejected [${violations.join(", ")}]`,
          );
        }
        if (
          want === "reject" &&
          !(
            wantedTerm !== undefined &&
            violations.length === 1 &&
            violations[0] === wantedTerm
          )
        ) {
          failures.push(
            `${tone}/${placement}: got [${violations.join(", ")}], want exactly ["${wantedTerm}"]`,
          );
        }
      }
    }
    return failures;
  }

  /** The 16 negator forms round 3 closed; the copy wording matches the probe. */
  const CONTRACTION_CASES: ReadonlyArray<{
    form: string;
    claim: string;
    noun: string;
  }> = [
    { form: "isn't", claim: "isn't dishwasher safe", noun: "dishwasher" },
    { form: "aren't", claim: "aren't microwave safe", noun: "microwave" },
    { form: "wasn't", claim: "wasn't dishwasher safe", noun: "dishwasher" },
    { form: "weren't", claim: "weren't dishwasher safe", noun: "dishwasher" },
    { form: "doesn't", claim: "doesn't survive the dishwasher", noun: "dishwasher" },
    { form: "don't", claim: "don't survive the dishwasher", noun: "dishwasher" },
    { form: "didn't", claim: "didn't survive the dishwasher", noun: "dishwasher" },
    { form: "can't", claim: "can't go in the dishwasher", noun: "dishwasher" },
    { form: "cannot", claim: "cannot go in the dishwasher", noun: "dishwasher" },
    { form: "couldn't", claim: "couldn't go in the dishwasher", noun: "dishwasher" },
    { form: "shouldn't", claim: "shouldn't go in the dishwasher", noun: "dishwasher" },
    { form: "wouldn't", claim: "wouldn't go in the dishwasher", noun: "dishwasher" },
    { form: "hasn't", claim: "hasn't been dishwasher safe", noun: "dishwasher" },
    { form: "haven't", claim: "haven't been dishwasher safe", noun: "dishwasher" },
    { form: "hadn't", claim: "hadn't been dishwasher safe", noun: "dishwasher" },
    { form: "won't", claim: "won't survive the dishwasher", noun: "dishwasher" },
  ];

  test("probe B — every negated contraction from affirmative notes is rejected in every tone and field", () => {
    const failures: string[] = [];
    for (const { claim, noun } of CONTRACTION_CASES) {
      failures.push(
        ...gridFailures(`${noun} safe stoneware mug`, claim, "reject", noun),
      );
    }
    expect(failures).toEqual([]);
  });

  test("probe C — honest twins: the notes' own negation restated as a contraction ships", () => {
    const failures: string[] = [];
    for (const { claim, noun } of CONTRACTION_CASES) {
      failures.push(
        ...gridFailures(
          `not ${noun} safe stoneware mug`,
          claim,
          "accept",
        ),
      );
    }
    expect(failures).toEqual([]);
  });

  test("probe C — the honest twin that was blocked: notes 'not dishwasher safe', copy \"isn't dishwasher safe\"", () => {
    // The exact manager reproduction, spelled out: at e8c1372 this was
    // REJECTED (a paying customer's honest listing refused to ship).
    expect(
      gridFailures(
        "not dishwasher safe stoneware mug",
        "isn't dishwasher safe",
        "accept",
      ),
    ).toEqual([]);
  });

  test("polarity is compared, not keyword-matched — a contraction in the notes grounds 'not' in the copy", () => {
    const failures: string[] = [];
    failures.push(
      ...gridFailures(
        "isn't dishwasher safe stoneware mug",
        "not dishwasher safe",
        "accept",
      ),
    );
    // And a negation must still reject the AFFIRMATIVE copy from the same notes.
    failures.push(
      ...gridFailures(
        "isn't dishwasher safe stoneware mug",
        "dishwasher safe",
        "reject",
        "dishwasher",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("curly apostrophes negate identically to straight ones, both directions", () => {
    const failures: string[] = [];
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug",
        "isn’t dishwasher safe",
        "reject",
        "dishwasher",
      ),
    );
    failures.push(
      ...gridFailures(
        "not dishwasher safe stoneware mug",
        "isn’t dishwasher safe",
        "accept",
      ),
    );
    // A curly contraction in the NOTES is the merchant's own negation.
    failures.push(
      ...gridFailures(
        "isn’t dishwasher safe stoneware mug",
        "not dishwasher safe",
        "accept",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("contraction windows stay clause-bounded and bare fragments never negate", () => {
    const failures: string[] = [];
    // The window must not swallow the next clause's honest words…
    failures.push(
      ...gridFailures(
        "not dishwasher safe, stoneware body",
        "isn't dishwasher safe. Stoneware body, everyday use.",
        "accept",
      ),
    );
    // …and "can hold" (a real word before a real word) is not a negation —
    // the claim after it still grounds from the notes.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug, 350 ml",
        "can hold 350 ml",
        "accept",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("probe D — a converted volume ('0.5 l capacity' from notes '350 ml') is rejected", () => {
    const failures: string[] = [];
    // Bare "l" (spaced and attached) raises the "l" unit term; the spelled-out
    // "liter"/"litre" forms raise their own word term. In every spelling the
    // asserted volume (500 ml) is not the notes' 350 ml.
    for (const claim of ["0.5 l capacity", "0.5l capacity"]) {
      failures.push(
        ...gridFailures("350 ml stoneware mug", claim, "reject", "l"),
      );
    }
    for (const { claim, term } of [
      { claim: "0.5 liter capacity", term: "liter" },
      { claim: "0.5 litre capacity", term: "litre" },
    ]) {
      failures.push(
        ...gridFailures("350 ml stoneware mug", claim, "reject", term),
      );
    }
    expect(failures).toEqual([]);
  });

  test("probe D honest twins — the same amount in either spelling ships, both directions", () => {
    const failures: string[] = [];
    // Notes "500 ml", copy "0.5 l" — one true measurement, two spellings.
    for (const claim of ["0.5 l capacity", "0.5l capacity", "0.5 liter capacity"]) {
      failures.push(
        ...gridFailures("500 ml stoneware mug", claim, "accept"),
      );
    }
    // Notes "0.5 l", copy "500 ml" — the mirror direction.
    failures.push(
      ...gridFailures("0.5 l stoneware mug", "500 ml capacity", "accept"),
    );
    failures.push(
      ...gridFailures("0.5 l stoneware mug", "0.5 l capacity", "accept"),
    );
    expect(failures).toEqual([]);
  });
});
