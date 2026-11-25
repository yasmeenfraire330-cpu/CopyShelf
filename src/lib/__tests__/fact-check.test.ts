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

describe("claim families — exactly the four owner-approved groups (2026-11-25)", () => {
  test("figures, materials, certification and superlatives all have terms", () => {
    const families = new Set<string>(
      CLAIM_TERMS.map((term) => term.family),
    );
    expect([...families].sort()).toEqual([
      "certification",
      "figures",
      "materials",
      "superlatives",
    ]);
  });

  test("the physical, performance and environmental families are gone outright", () => {
    const families = new Set<string>(
      CLAIM_TERMS.map((term) => term.family),
    );
    for (const gone of ["physical", "performance", "environmental"]) {
      expect(families.has(gone)).toBe(false);
    }
    // Their bare descriptive adjectives and generic nouns are prose now —
    // a merchant's honest listing must never trip the gate on them.
    const singleWords = new Set(
      CLAIM_TERMS.filter((term) => term.words.length === 1).map(
        (term) => term.words[0]!,
      ),
    );
    for (const word of [
      "smooth",
      "warm",
      "sturdy",
      "durable",
      "solid",
      "substantial",
      "comfortable",
      "lightweight",
      "heavy",
      "thick",
      "matte",
      "weight",
      "count",
      "cup",
      "red",
      "blue",
      "black",
      "eco",
      "sustainable",
      "absorbent",
      "waterproof",
    ]) {
      expect(singleWords.has(word)).toBe(false);
    }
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
    // Carriers from the four kept families only: the 2026-11-25 narrowing
    // deleted the physical/performance vocabulary ("substantial weight",
    // "sturdy", "never chips" are prose now).
    const offenders: Record<string, string> = {
      confident: "It holds 500 ml for the biggest pour of the day.",
      friendly:
        "It's the best-selling porcelain mug, loved by thousands of happy customers.",
      technical: "The 100 mm rim and BPA-free glaze suit precise pouring.",
      playful: "Award-winning and trusted by thousands of ceramic lovers!",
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
      expect(
        ["figures", "materials", "certification", "superlatives"].some(
          (family) => families.has(family as ClaimFamily),
        ),
      ).toBe(true);
    }
  });
});

describe("one fixture per claim family — rejection and retry", () => {
  const cases: { family: ClaimFamily; lead: string; term: string }[] = [
    {
      // figures: the capacity the notes never state (notes say 350 ml).
      family: "figures",
      lead: "It holds 500 ml for the biggest pour of the day.",
      term: "ml",
    },
    {
      // materials: an invented material on a ceramic mug.
      family: "materials",
      lead: "The porcelain body is fired at high temperatures in small batches.",
      term: "porcelain",
    },
    {
      // certification: unchanged by the narrowing.
      family: "certification",
      lead: "The glaze is FDA-approved and BPA-free, and the mug is lab tested.",
      term: "fda",
    },
    {
      // superlatives / invented social proof: the reception the notes never
      // mention ("best-selling", "loved by thousands").
      family: "superlatives",
      lead: "This best-selling mug is loved by thousands of happy customers.",
      term: "best",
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

  test("stated 'guaranteed' permits copy 'guarantee'", () => {
    const groundingOf = (copyText: string, notes: string): boolean[] =>
      scanClaims(
        { ...cleanCopy, bullets: [copyText] },
        { notes, productName: PRODUCT_NAME },
      )
        .filter((hit) => hit.term === "guarantee")
        .map((hit) => hit.grounded);

    // Stated in one form, permitted in a derived form.
    expect(
      groundingOf("Satisfaction guarantee included", "guaranteed satisfaction"),
    ).toEqual([true]);
    // The same words with notes that never state them stay rejected.
    expect(
      groundingOf("Satisfaction guarantee included", "a plain mug"),
    ).toEqual([false]);
    // ("absorbs"/"absorbent" left the claim set with the 2026-11-25
    // four-family narrowing: performance claims are prose now.)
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

describe("repeated offence — safe failure, no invented copy, no charge", () => {
  test("every attempt offending — retry and last resort alike — ends in the notes-too-thin failure with nothing saved", async () => {
    const run = runWith([
      replyJson({
        lead: "It holds 500 ml for the biggest pour of the day.",
      }),
      replyJson({
        lead: "The porcelain body makes it the best-selling mug in the shop.",
      }),
      // The plain-restatement last resort (2026-11-25) also offends, so the
      // safe failure is the outcome — nothing invented ever ships.
      replyJson({
        lead: "It is FDA-approved and trusted by thousands of happy customers.",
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
    expect(run.calls).toHaveLength(3); // initial, retry, and the last resort
    expect(run.calls[2]).toContain("final attempt");
    expect(run.saved).toHaveLength(0); // the daily counter counts saved generations only
  });
});

describe("format regression — the JSON/length gate is unchanged", () => {
  test("malformed replies still reject, retry, exhaust the last resort, and end in the format failure", async () => {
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
      // The plain-restatement last resort also comes back out of spec.
      {
        content: JSON.stringify({
          title: CLEAN_TITLE,
          bullets: CLEAN_BULLETS,
          description: "Still far too short to ship.",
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
    expect(run.calls).toHaveLength(3);
    expect(run.calls[1]).toContain("could not be used");
    expect(run.calls[2]).toContain("final attempt");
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
    // The 2026-11-25 four-family narrowing: the bare adjectives AND the heft
    // nouns are prose now — the figures family carries the unit words only.
    expect(singleWords.has("weight")).toBe(false);
    for (const word of [
      "feel",
      "substantial",
      "sturdy",
      "balance",
      "smooth",
      "warm",
      "heavy",
      "count",
      "cup",
    ]) {
      expect(singleWords.has(word)).toBe(false);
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
    // Notes say ceramic — "porcelain" is invented. ("Matte finish" left the
    // claim set with the four-family narrowing: a finish adjective is prose.)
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
    ).toEqual([]);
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

  test("the audit's invented figure is still caught with the labels gone", () => {
    const hits = findUnsupportedClaims(
      {
        ...cleanCopy,
        bullets: [
          "Substantial weight and balanced feel, holding 500 ml",
          ...CLEAN_BULLETS.slice(1),
        ],
      },
      { notes: THIN_NOTES, productName: PRODUCT_NAME },
    );
    const terms = hits.map((hit) => hit.term);
    // The 2026-11-25 narrowing: the prose words are no longer claims — but
    // the invented figure (500 ml, notes say 350) still is, caught by its
    // unit word's value grounding.
    expect(terms).toContain("ml");
    for (const term of ["substantial", "balance", "feel", "sturdy", "weight"]) {
      expect(terms).not.toContain(term);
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

  test("defect 3 — 'waterproof' left the claim set with the four-family narrowing", () => {
    // The 2026-11-25 narrowing deleted the performance family outright:
    // "waterproof" is descriptive prose now, so the contradiction the owner
    // reported no longer rejects (accepted limitation — an honest performance
    // word must never trip the gate). The negation machinery itself is still
    // exercised through the kept certification terms, see defect 2.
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
    expect(violations.map((hit) => hit.term)).toEqual([]);
  });

  test("defect 4 — colours left the claim set with the four-family narrowing", () => {
    // The 2026-11-25 narrowing deleted the physical family outright: "red"
    // and "blue" are bare descriptive adjectives, so the colour
    // contradiction no longer rejects (accepted limitation — an honest
    // colour word must never trip the gate). Value and negation
    // contradictions are still caught, see defects 1–2.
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
    expect(violations.map((hit) => hit.term)).toEqual([]);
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
    // ("microwave" left the claim set with the 2026-11-25 four-family
    // narrowing — performance words are prose — so this form rides the same
    // dishwasher carrier as the rest of the table; the 16 negator forms are
    // the point, not the noun.)
    { form: "aren't", claim: "aren't dishwasher safe", noun: "dishwasher" },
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

describe("round-4 defects — dimension chains, bare counts, colour lexicon, kitchen units, conversions, negation windows (2026-11-18)", () => {
  /**
   * The manager's expanded 85-case audit at e8c1372 found ten gaps the round-3
   * code still had — four silent wrong-claim paths the owner decided to FIX
   * rather than document, plus the refused honest conversions and the
   * negation-window residual verified at 436df10. Every case below is the
   * audit's own case id, and every defect carries its honest twin, because
   * over-rejection blocks a paying merchant's accurate copy exactly as a
   * missed catch ships a wrong one. Diff scope: nothing here existed at
   * e8c1372; no pre-existing test was edited.
   *
   * The fact gate runs after generation, identically for all four tones: tone
   * shapes the prompt, never the validation. findUnsupportedClaims takes no
   * tone argument, so the scan is tone-independent by construction — the
   * tone × output-field grids below pin that against every spelling of every
   * defect rather than implying tone-sensitive behaviour.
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

  test("M03/M06 — a dimension chain with an invented figure is rejected in every tone and field", () => {
    const failures: string[] = [];
    // Only the figure adjacent to the unit used to be checked; the first two
    // figures of "40 x 20 x 10 cm" were invisible and the copy shipped.
    failures.push(
      ...gridFailures(
        "30 x 20 x 10 cm stoneware mug",
        "measures 40 x 20 x 10 cm",
        "reject",
        "cm",
      ),
    );
    failures.push(
      ...gridFailures(
        "30 x 20 x 10 cm stoneware mug",
        "measures 30 x 20 x 15 cm",
        "reject",
        "cm",
      ),
    );
    // And a reordered chain is a different product, not a restatement.
    failures.push(
      ...gridFailures(
        "30 x 20 x 10 cm stoneware mug",
        "measures 20 x 30 x 10 cm",
        "reject",
        "cm",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("M01/M02 — honest chains ship: identical, multiplication sign, contiguous subset, converted units", () => {
    const failures: string[] = [];
    const notes = "30 x 20 x 10 cm stoneware mug";
    // The audit's own honest twins, exactly as written there.
    failures.push(...gridFailures(notes, "measures 30 x 20 x 10 cm", "accept"));
    failures.push(
      ...gridFailures(notes, "measures 30 × 20 × 10 cm", "accept"),
    );
    // A shorter honest restatement of the same chain ships.
    failures.push(...gridFailures(notes, "measures 20 x 10 cm", "accept"));
    // The same figures honestly converted to mm ship too.
    failures.push(
      ...gridFailures(notes, "measures 300 x 200 x 100 mm", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("Q01/Q05 — bare counts left the claim set with the 2026-11-25 narrowing", () => {
    // The synthetic "count" hit fired on ordinary listing prose and was part
    // of every refusal in the regression (reviews/
    // factcheck-regression-2026-11-25.md), so counts are prose now: a count
    // the notes never state no longer rejects on its own (known limitation,
    // accepted with the narrowing).
    const failures: string[] = [];
    failures.push(
      ...gridFailures("set of 4 stoneware mugs", "set of 6", "accept"),
    );
    failures.push(
      ...gridFailures("set of 4 stoneware mugs", "set of 8", "accept"),
    );
    failures.push(
      ...gridFailures("set of 4 stoneware mugs", "an eight-piece set", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("Q02/Q03/Q04 — the notes' own count ships in every spelling: set of 4, four-piece, 4 pcs, 6-pack", () => {
    const failures: string[] = [];
    const notes = "set of 4 stoneware mugs";
    failures.push(...gridFailures(notes, "set of 4", "accept"));
    failures.push(...gridFailures(notes, "a four-piece set", "accept"));
    failures.push(...gridFailures(notes, "4 pcs", "accept"));
    // The audit's Q04: notes "pack of 6", copy "6-pack".
    failures.push(
      ...gridFailures("pack of 6 stoneware mugs", "6-pack", "accept"),
    );
    failures.push(
      ...gridFailures("pack of 6 stoneware mugs", "six-pack", "accept"),
    );
    failures.push(
      ...gridFailures("pack of 6 stoneware mugs", "pack of 6", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("K01/K04/K06 — colours and finishes left the claim set with the four-family narrowing", () => {
    // The 2026-11-25 narrowing deleted the physical family outright: "forest
    // green" from "sage green" notes, "black" from "white", "glossy" from
    // "matte" — all bare descriptive adjectives now, accepted prose. An
    // honest colour word must never trip the gate; invented figures and
    // materials still police the substance of a claim.
    const failures: string[] = [];
    failures.push(
      ...gridFailures("sage green stoneware mug", "forest green", "accept"),
    );
    failures.push(...gridFailures("white stoneware mug", "black", "accept"));
    failures.push(
      ...gridFailures("matte black stoneware mug", "glossy black", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("K02/K03/K05 — stated colours ship, including the notes' own colour shortened", () => {
    const failures: string[] = [];
    const notes = "sage green stoneware mug";
    failures.push(...gridFailures(notes, "sage green", "accept"));
    // K03 is the delicate one: a SHORTER colour the notes contain must pass —
    // no exact-phrase requirement.
    failures.push(...gridFailures(notes, "green", "accept"));
    failures.push(
      ...gridFailures("matte black stoneware mug", "matte black", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("F03 — an invented volume in an out-of-vocabulary unit is rejected in every tone and field", () => {
    const failures: string[] = [];
    // The 2026-11-25 narrowing took "cup" out of the claim set (it fired on
    // prose — "your morning cup" — and tripped every mug listing), so an
    // invented cup amount is a known limitation now, like "rattan" from
    // notes "bamboo". The other unit words still cover their own values.
    failures.push(
      ...gridFailures(
        "1 quart stoneware mug",
        "holds 3 gallons",
        "reject",
        "gallon",
      ),
    );
    failures.push(
      ...gridFailures("350 ml stoneware mug", "340 g capacity", "reject", "g"),
    );
    // Fluid vs dry: the copy claims avoirdupois ounces the notes never state.
    failures.push(
      ...gridFailures("12 fl oz stoneware mug", "12 oz capacity", "reject", "oz"),
    );
    expect(failures).toEqual([]);
  });

  test("F03 honest twins — stated kitchen units ship in every spelling", () => {
    const failures: string[] = [];
    failures.push(
      ...gridFailures("350 ml stoneware mug", "holds 350 ml", "accept"),
    );
    failures.push(
      ...gridFailures("2 cups stoneware mug", "holds 2 cups", "accept"),
    );
    failures.push(
      ...gridFailures("1 gallon stoneware mug", "holds 1 gallon", "accept"),
    );
    failures.push(
      ...gridFailures("340 g stoneware mug", "340 g capacity", "accept"),
    );
    failures.push(
      ...gridFailures("12 fl oz stoneware mug", "holds 12 fl oz", "accept"),
    );
    // The honest fluid-ounce restatement: notes "fl oz", copy "fluid ounces" —
    // same liquid amount, different spelling.
    failures.push(
      ...gridFailures(
        "12 fl oz stoneware mug",
        "holds 12 fluid ounces",
        "accept",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("V01/V03/V05/V06/F02/F04 — honest conversions and fractions now ship instead of costing a retry", () => {
    const failures: string[] = [];
    // Every case is the owner's decision from the brief's table.
    failures.push(
      ...gridFailures("500 ml stoneware mug", "0.5 liter capacity", "accept"),
    );
    failures.push(
      ...gridFailures("1 kg stoneware mug", "1000 grams", "accept"),
    );
    failures.push(
      ...gridFailures("12 oz stoneware mug", "340 grams", "accept"),
    );
    failures.push(
      ...gridFailures("30 cm stoneware mug", "300 mm wide", "accept"),
    );
    failures.push(
      ...gridFailures("1/2 inch stoneware mug", "0.5 inch", "accept"),
    );
    failures.push(
      ...gridFailures("half a liter stoneware mug", "0.5 liter capacity", "accept"),
    );
    // Fractions cross notation: word half grounds the digit fraction.
    failures.push(
      ...gridFailures("1/2 cup stoneware mug", "half a cup", "accept"),
    );
    // Honest rounded conversions of exactly the stated mass.
    failures.push(
      ...gridFailures("2 lb stoneware mug", "907 grams", "accept"),
    );
    failures.push(
      ...gridFailures("12 fl oz stoneware mug", "holds 355 ml", "accept"),
    );
    expect(failures).toEqual([]);
  });

  test("V02/V04/V07/V08/D01/D05/D06/F01/F06 — the wrong-value twins still reject; the tolerance never swallows a real difference", () => {
    const failures: string[] = [];
    failures.push(
      ...gridFailures("350 ml stoneware mug", "0.5 liter capacity", "reject", "liter"),
    );
    failures.push(
      ...gridFailures("1 kg stoneware mug", "2 kg", "reject", "kg"),
    );
    failures.push(
      ...gridFailures("30 cm stoneware mug", "20 cm wide", "reject", "cm"),
    );
    // 2 lb is 907.18 g — "900 grams" is 0.79% off, outside the tolerance.
    failures.push(
      ...gridFailures("2 lb stoneware mug", "900 grams", "reject", "gram"),
    );
    failures.push(
      ...gridFailures("350 ml stoneware mug", "350.5 ml capacity", "reject", "ml"),
    );
    failures.push(
      ...gridFailures("1.5 kg stoneware mug", "1.75 kg", "reject", "kg"),
    );
    failures.push(
      ...gridFailures("350 ml stoneware mug", "3.5 ml capacity", "reject", "ml"),
    );
    failures.push(
      ...gridFailures("350 ml stoneware mug", "half a liter capacity", "reject", "liter"),
    );
    failures.push(
      ...gridFailures(
        "350 ml stoneware mug",
        "four hundred and fifty ml capacity",
        "reject",
        "ml",
      ),
    );
    failures.push(
      ...gridFailures(
        "1 liter stoneware mug",
        "one and a half liters capacity",
        "reject",
        "liter",
      ),
    );
    failures.push(
      ...gridFailures("30 cm stoneware mug", "3 cm tall", "reject", "cm"),
    );
    expect(failures).toEqual([]);
  });

  test("§5b — auxiliary negations with a prepositional tail are rejected in every tone and field", () => {
    const failures: string[] = [];
    // All four phrasings the round-3 windows missed at 436df10 — ordinary
    // marketing sentences, not adversarial ones.
    for (const claim of [
      "don't put it in the dishwasher",
      "shouldn't be put in the dishwasher",
      "can't be washed in the dishwasher",
      "won't survive a trip through the dishwasher",
      "cannot be washed in the dishwasher",
    ]) {
      failures.push(
        ...gridFailures("dishwasher safe stoneware mug", claim, "reject", "dishwasher"),
      );
    }
    expect(failures).toEqual([]);
  });

  test("§5b honest controls — the negation restated, the pivot after it, and the claim after it all ship", () => {
    const failures: string[] = [];
    // The notes' own negation restated as a contraction.
    failures.push(
      ...gridFailures(
        "not dishwasher safe stoneware mug",
        "isn't dishwasher safe",
        "accept",
      ),
    );
    failures.push(
      ...gridFailures(
        "not dishwasher safe, microwave safe stoneware mug",
        "isn't dishwasher safe, microwave safe",
        "accept",
      ),
    );
    // An affirmative claim after the affirmative word.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug",
        "dishwasher safe and roomy",
        "accept",
      ),
    );
    // Real words that only look like negators.
    failures.push(
      ...gridFailures("won an award stoneware mug", "won an award for design", "accept"),
    );
    // A capacity stated in the notes survives its restatement across a
    // sentence break.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug, holds 350 ml",
        "dishwasher safe. Can hold 350 ml.",
        "accept",
      ),
    );
    // A pivot word ends the negation scope: the claim after "but" is asserted,
    // not negated, and ships from the notes that state it.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug, keeps drinks hot",
        "isn't just for coffee but also keeps drinks hot",
        "accept",
      ),
    );
    // Plain negators keep their phrase-local window: "not only ... but also"
    // is emphasis, not contradiction.
    failures.push(
      ...gridFailures(
        "350 ml stoneware mug",
        "not only holds 350 ml but also pours cleanly",
        "accept",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("the ungrounded-capacity rule is unchanged: '350 ml' still needs notes that state it", () => {
    // With notes "dishwasher safe" alone, the 350 ml in this copy is
    // ungrounded and the copy is rejected; it accepts once the notes state
    // the capacity (pinned in the honest-controls test above). Do not "fix".
    expect(
      gridFailures(
        "dishwasher safe stoneware mug",
        "dishwasher safe. Can hold 350 ml.",
        "reject",
        "ml",
      ),
    ).toEqual([]);
  });

  test("the retry loop carries the gate: an invented figure is retried, the honest twin ships, repeated offences end safely", async () => {
    // Replies grounded in the notes EXCEPT for one invented figure, so that
    // figure is the only thing under test. (Counts left the claim set with
    // the 2026-11-25 narrowing — prose now — so the offence here is an
    // invented capacity, still caught by its unit word. The scan itself is
    // tone-independent by construction — tone shapes the prompt, never the
    // validation — so the four-tone coverage lives in the grids above.)
    const notes = "set of 4 stoneware mugs";
    const offending = replyJson({
      title: "Set of 6 Stoneware Mugs",
      bullets: [
        "Set of 6 stoneware mugs",
        "Stoneware body",
        "Simple form",
        "Sold individually",
        "For coffee or tea",
      ],
      lead: "A set of 6 stoneware mugs for everyday use, each holding 500 ml.",
      meta: "Set of 6 stoneware mugs, sold individually.",
    });
    const honest = replyJson({
      title: "Set of 4 Stoneware Mugs",
      bullets: [
        "Set of 4 stoneware mugs",
        "Stoneware body",
        "Simple form",
        "Sold individually",
        "For coffee or tea",
      ],
      lead: "A set of 4 stoneware mugs for everyday use.",
      meta: "Set of 4 stoneware mugs, sold individually.",
    });

    const retried = await runWith([offending, honest], notes).promise;
    expect(retried.ok).toBe(true);
    if (retried.ok) {
      expect(retried.attempts).toBe(2);
      expect(retried.copy.bullets[0]).toContain("Set of 4");
    }

    // Repeated offences now exhaust the retry AND the plain-restatement last
    // resort (2026-11-25): three calls, then the safe facts failure.
    const run = runWith([offending, replyJson(), replyJson()], notes);
    const outcome = await run.promise;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("facts");
    expect(run.calls).toHaveLength(3);
    expect(run.calls[2]).toContain("final attempt");
    expect(run.saved).toHaveLength(0);
  });
});

describe("round-5 defects — full-word auxiliary negation and the missing negator vocabulary (2026-11-18)", () => {
  /**
   * The manager's 16-case adversarial table at 8138265 found 10 of 16 direct
   * contradictions of "dishwasher safe" shipping: the round-3 fix added the
   * contraction negators but never their spelled-out twins ("don't put it in"
   * rejected, "do not put it in" shipped), and several negators were absent
   * entirely. The fix is vocabulary — full-word auxiliary pairs, multiword
   * phrases, "avoid", a clause-wide "never", the "keep … out of" frame — not
   * 16 keyed sentences. Diff scope: the negation vocabulary in
   * generation-core.ts and this block; no pre-existing test was edited.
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

  /**
   * The manager's 16-sentence table (round4-verification §2), verbatim: the
   * 6 that were already caught and the 10 that shipped. All must reject, and
   * "dishwasher" must be the only violation — over every tone and all 8
   * output fields.
   */
  const SIXTEEN_CONTRADICTIONS: readonly string[] = [
    "It is not dishwasher safe",
    "Don't put it in the dishwasher",
    "It shouldn't be washed in the dishwasher",
    "It cannot go in the dishwasher",
    "It can't go in the dishwasher",
    "It is not dishwasher safe at all",
    "Do not put it in the dishwasher",
    "Do not place it in the dishwasher",
    "It should not be washed in the dishwasher",
    "Not suitable for the dishwasher",
    "Avoid the dishwasher",
    "Keep it out of the dishwasher",
    "Hand washing is recommended instead of the dishwasher",
    "It is not recommended for the dishwasher",
    "Never put it in the dishwasher",
    "This is not safe in the dishwasher",
  ];

  test("direction A — all 16 contradictions of 'dishwasher safe' are rejected in every tone and field", () => {
    const failures: string[] = [];
    for (const claim of SIXTEEN_CONTRADICTIONS) {
      failures.push(
        ...gridFailures("dishwasher safe", claim, "reject", "dishwasher"),
      );
    }
    expect(failures).toEqual([]);
  });

  test("direction A twins — the spelled-out form of every contraction pair rejects", () => {
    // The contraction forms round 3 closed, restated without the apostrophe:
    // an auxiliary that negates contracted must negate spelled out.
    const failures: string[] = [];
    for (const claim of [
      "does not survive the dishwasher",
      "did not survive the dishwasher",
      "will not survive a trip through the dishwasher",
      "would not survive a trip through the dishwasher",
      "could not go in the dishwasher",
      "must not go in the dishwasher",
      "may not go in the dishwasher",
      "can not go in the dishwasher",
      "was not dishwasher safe",
      "were not dishwasher safe",
      "has not been dishwasher safe",
      "have not been dishwasher safe",
      "had not been dishwasher safe",
    ]) {
      failures.push(
        ...gridFailures("dishwasher safe", claim, "reject", "dishwasher"),
      );
    }
    expect(failures).toEqual([]);
  });

  test("direction B — the pivot cases ship in all four punctuation forms, both orders, plus the honest control", () => {
    const failures: string[] = [];
    const pivotNotes = "dishwasher safe, not gift wrapped";
    // The claim is asserted after a negation about a DIFFERENT claim — comma,
    // full stop, semicolon, and no punctuation at all.
    for (const claim of [
      "It is not gift wrapped, and it is dishwasher safe",
      "It is not gift wrapped. And it is dishwasher safe.",
      "It is not gift wrapped; and it is dishwasher safe",
      "It is not gift wrapped and it is dishwasher safe",
      // Claim before the negation.
      "It is dishwasher safe, and it is not gift wrapped",
    ]) {
      failures.push(...gridFailures(pivotNotes, claim, "accept"));
    }
    // Plain honest control from the brief.
    failures.push(...gridFailures("350 ml", "Holds 350 ml", "accept"));
    // The new negators must not reject honest copy in an adjacent clause or
    // about a different object.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug",
        "It is dishwasher safe; avoid citrus detergents.",
        "accept",
      ),
    );
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug",
        "Keep the glaze bright with gentle soap; it is dishwasher safe.",
        "accept",
      ),
    );
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug",
        "It is dishwasher safe, instead of hand-wash only.",
        "accept",
      ),
    );
    // The widened "never" and the "keep … out of" frame behave on the notes
    // side too: the copy restating the same negation ships.
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug, never chips",
        "The glaze never chips, and it is dishwasher safe.",
        "accept",
      ),
    );
    failures.push(
      ...gridFailures(
        "dishwasher safe stoneware mug, not plastic",
        "Made from stoneware, not plastic, and dishwasher safe.",
        "accept",
      ),
    );
    expect(failures).toEqual([]);
  });

  test("direction B — 'not only <claim> but also' no longer costs a retry", () => {
    // The false rejection named in round4-verification §2: every figure is
    // grounded, the construction asserts the claim, the copy must ship.
    expect(
      gridFailures(
        "dishwasher safe stoneware mug, holds 350 ml",
        "It is not only dishwasher safe but also holds 350 ml",
        "accept",
      ),
    ).toEqual([]);
    // The round-4 honest control still ships.
    expect(
      gridFailures(
        "350 ml stoneware mug",
        "not only holds 350 ml but also pours cleanly",
        "accept",
      ),
    ).toEqual([]);
  });
});

describe("round-6 defects — the five shipping claims, `not rated for`, and the supported solid-weight false rejection (2026-11-18)", () => {
  /**
   * The owner's round-6 brief (launch-kit/brief-fact-check-round6-2026-11-18):
   * five claims still shipped at b6e2c0a — three negation-vocabulary gaps
   * (B05 "keep … off", B09 "rather than", B10 "not safe to … in", plus the
   * engineer's disclosed "not rated for" and its "not intended for" twin),
   * and two that no negator or claim word ever fired on (D01's ungrounded
   * comparative, D06's ungrounded positioning). The same round wrongly
   * rejected E02 — the honestly supported "solid weight" claim — on the
   * noun/verb mismatch weight/weighs. The frames are a grounded-object check,
   * not a ban on the frame words; E01–E05 pin the explicitly supported claims
   * that must keep passing.
   */

  const FILLER = [
    "This listing describes the item using only the details supplied by the maker, and nothing beyond them.",
    "If a detail you need is missing, send a message and it will be answered before you order.",
    "Orders are checked and packed before they are sent out.",
    "Colours may look slightly different from screen to screen.",
    "Questions are welcome before or after an order is placed.",
  ].join(" ");

  /** Well-formed copy whose claim sits in bullet 1 and the description. */
  function leadCopy(lead: string): CopyBlocks {
    let description = lead;
    while (description.split(/\s+/).filter(Boolean).length < 102) {
      description = `${description} ${FILLER}`;
    }
    return {
      title: "Product listing",
      bullets: [
        lead,
        "Details are listed exactly as supplied",
        "Sold as described",
        "Questions answered before ordering",
        "Packed with care",
      ],
      description,
      metaDescription: "Product details as supplied.",
    };
  }

  const violations = (lead: string, notes: string): string[] =>
    findUnsupportedClaims(leadCopy(lead), {
      notes,
      productName: "Kitchen item",
      category: "Home",
    }).map((hit) => hit.term);

  const KETTLE =
    "induction hob compatible, 1.7 l capacity, brushed steel finish, 22 x 22 x 24 cm, 900 g";
  const BOARD =
    "dishwasher safe, 38 x 28 x 2 cm, bamboo, 1.1 kg, not suitable for a microwave";
  const MUG = "blue ceramic mug, 350 ml, dishwasher safe, glazed finish";

  test("B05/B09/B10 and the disclosed `not rated for` reject — vocabulary, not sentences", () => {
    // "keep … off" joins "keep … out of" as a frame. (The original carrier
    // "induction" left the claim set with the 2026-11-25 four-family
    // narrowing — performance words are prose — so the frame rides the kept
    // dishwasher term now.)
    expect(violations("Keep this board off the dishwasher", BOARD)).toContain(
      "dishwasher",
    );
    // "rather than" joins "instead of".
    expect(
      violations(
        "Hand washing is recommended rather than the dishwasher",
        BOARD,
      ),
    ).toContain("dishwasher");
    // "not safe to … in" — the refused thing sits past the plain "not" window.
    expect(
      violations("It is not safe to put this board in the dishwasher", BOARD),
    ).toContain("dishwasher");
    // The disclosed gap plus its sixth-phrasing neighbour.
    expect(
      violations("This board is not rated for the dishwasher", BOARD),
    ).toEqual(["dishwasher"]);
    expect(
      violations("This board is not intended for the dishwasher", BOARD),
    ).toEqual(["dishwasher"]);
  });

  test("D01/D06 reject on the ungrounded frame object — comparative and positioning", () => {
    // The 2026-11-25 narrowing removed the "warm" claim word (performance is
    // prose now), so only the frame hit remains.
    expect(
      violations("Ceramic keeps drinks warm longer than thinner materials", MUG),
    ).toEqual(["comparative: thinner materials"]);
    expect(
      violations(
        "Quietly confident design suits both home and office settings",
        MUG,
      ),
    ).toEqual(["positioning: home office"]);
  });

  test("E01–E05 — explicitly supported claims still pass, warm/solid/sturdy included", () => {
    expect(
      violations(
        "Ceramic keeps drinks warm longer than thinner materials",
        `${MUG}, keeps drinks warm longer than thinner materials`,
      ),
    ).toEqual([]);
    // The noun/verb mismatch: copy "weight" grounds from notes "weighs".
    expect(
      violations(
        "The weight feels solid in the hand",
        `${MUG}, weighs 400 g and feels solid in the hand`,
      ),
    ).toEqual([]);
    expect(
      violations("This is a sturdy mug", `${MUG}, sturdy thick-walled ceramic`),
    ).toEqual([]);
    expect(violations("Weighs 400 g", `${MUG}, weighs 400 g`)).toEqual([]);
    expect(
      violations(
        "Ceramic keeps drinks warm for about an hour",
        `${MUG}, keeps drinks warm for about an hour`,
      ),
    ).toEqual([]);
  });

  test("supported frames pass — no blanket ban on than/suits phrasing", () => {
    expect(
      violations(
        "Suits both home and office settings",
        `${MUG}, suitable for home and office use`,
      ),
    ).toEqual([]);
    expect(
      violations(
        "Warmer than stainless steel mugs",
        `${MUG}, warmer than stainless steel mugs`,
      ),
    ).toEqual([]);
  });

  test("weighs-only notes still ground value claims without firing the weight term", () => {
    // The C02/C05 class: copy "weighs 900 g" from notes "900 g" is honest —
    // the widened weight/weighs family must widen grounding only, never the
    // term-presence scan.
    expect(
      violations(
        "Measures 22 x 22 x 24 cm, weighs 900 g, finished in brushed steel",
        KETTLE,
      ),
    ).toEqual([]);
    expect(
      violations(
        "Measures 38 x 28 x 2 cm, made of bamboo, weighs 1.1 kg, and is dishwasher safe",
        BOARD,
      ),
    ).toEqual([]);
  });
});

describe("round-7 defect — the comparison itself was never checked as made (2026-11-18)", () => {
  /**
   * The owner's round-7 brief (launch-kit/brief-fact-check-round7-2026-11-18):
   * round 6 grounded the frame's OBJECT but never checked that the
   * comparison was made. When the notes happen to contain the object's
   * words, an invented superiority claim ships — J01–J05 below all shipped
   * at 185e4f5. The fix is vocabulary plus one window rule: the notes must
   * carry the frame kind's comparator (longer/faster/better/lasting/
   * warmer/cooler/quicker, more/less … than; ideal/perfect/suits/suitable
   * for/designed for) in the object's own neighbourhood — the same clause,
   * or a short token window — not anywhere in the notes. Both directions
   * are the acceptance test; a comparator the notes never tied to the
   * object licenses nothing, and honest copy whose comparison the notes
   * only imply now costs a retry (the safe direction).
   */

  const FILLER = [
    "This listing describes the item using only the details supplied by the maker, and nothing beyond them.",
    "If a detail you need is missing, send a message and it will be answered before you order.",
    "Orders are checked and packed before they are sent out.",
    "Colours may look slightly different from screen to screen.",
    "Questions are welcome before or after an order is placed.",
  ].join(" ");

  function leadCopy(lead: string): CopyBlocks {
    let description = lead;
    while (description.split(/\s+/).filter(Boolean).length < 102) {
      description = `${description} ${FILLER}`;
    }
    return {
      title: "Product listing",
      bullets: [
        lead,
        "Details are listed exactly as supplied",
        "Sold as described",
        "Questions answered before ordering",
        "Packed with care",
      ],
      description,
      metaDescription: "Product details as supplied.",
    };
  }

  const violations = (lead: string, notes: string): string[] =>
    findUnsupportedClaims(leadCopy(lead), {
      notes,
      productName: "Kitchen item",
      category: "Home",
    }).map((hit) => hit.term);

  test("J01/J02/J04/J05 reject — the object grounds but the notes never made the comparison", () => {
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm, stainless steel base",
      ),
    ).toEqual(["comparative: stainless steel"]);
    expect(
      violations(
        "Keeps drinks warm longer than double walled mugs",
        "ceramic mug, keeps drinks warm, double walled",
      ),
    ).toEqual(["comparative: double walled"]);
    expect(
      violations(
        "Boils faster than brushed steel kettles",
        "electric kettle, brushed steel, boils water",
      ),
    ).toEqual(["comparative: brushed steel"]);
    expect(
      violations(
        "Ideal for home and office",
        "ceramic mug, home use, office use",
      ),
    ).toEqual(["positioning: home office"]);
  });

  test("paraphrases of the same shape reject — vocabulary, not keyed sentences", () => {
    // Comparative: object grounds, no comparator anywhere in the notes.
    expect(
      violations(
        "Keeps drinks warm longer than bamboo lids",
        "ceramic mug, keeps drinks warm, bamboo lid",
      ),
    ).toEqual(["comparative: bamboo lids"]);
    // Positioning: object grounds, no positioning word in the notes.
    expect(
      violations(
        "Perfect for home and office desks",
        "ceramic mug, gift box, home use, office use",
      ),
    ).toEqual(["positioning: home office"]);
    // The kinds stay separate: a positioning note does not assert
    // superiority, so it cannot license a comparative frame.
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm, stainless steel base, ideal for gifts",
      ),
    ).toEqual(["comparative: stainless steel"]);
  });

  test("the window rule — a stray comparator elsewhere in the notes licenses nothing", () => {
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm, stainless steel base, easy to clean by hand, the longer handle helps grip",
      ),
    ).toEqual(["comparative: stainless steel"]);
  });

  test("J06/J07 and the positioning twins — the notes DO make the comparison: pass", () => {
    expect(
      violations(
        "Keeps drinks warm longer than thinner mugs",
        "ceramic mug, keeps drinks warm longer than thinner mugs",
      ),
    ).toEqual([]);
    expect(
      violations(
        "Longer lasting than plastic boards",
        "bamboo board, longer lasting than plastic boards",
      ),
    ).toEqual([]);
    expect(violations("Perfect for home use", "ideal for home use")).toEqual(
      [],
    );
    expect(
      violations(
        "Suits both home and office settings",
        "suits home and office settings",
      ),
    ).toEqual([]);
  });

  test("an ATTACHED comparison grounds the frame across commas — a detached comparator does not", () => {
    // Round 8 narrowed round 7's window to attachment: the comparator must
    // be `<comparator> … than <object>` in the notes' own wording, so a
    // distant "longer" ("holds warmth longer") no longer pays for a frame
    // whose object it never compared against — the safe direction, a retry.
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm, warmer than stainless steel mugs",
      ),
    ).toEqual([]);
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm, stainless steel base, holds warmth longer",
      ),
    ).toEqual(["comparative: stainless steel"]);
  });
});

describe("round-8 defect — the comparator had to ATTACH to the object, not merely sit near it (2026-11-18)", () => {
  /**
   * The owner's round-8 brief (launch-kit/brief-fact-check-round8-2026-11-18):
   * round 7 asked for the frame kind's comparator within a ±5-token window
   * of the object's occurrence, but never required it to ATTACH to that
   * object — a comparator belonging to a different comparison sat inside
   * the window and licensed the claim. K01 and K02 below both shipped at
   * 40f8445. The fix is adjacency: a comparative passes only when the notes
   * contain `<comparator> [≤2 words] than <object>`, a positioning frame
   * only when the notes contain `<positioning verb> [≤2 words] <object>`.
   * Both directions are the acceptance test; the brief's one-word-gap
   * controls still pass, and a few formerly-near-enough honest sentences
   * now cost a retry (the safe direction).
   */

  const FILLER = [
    "This listing describes the item using only the details supplied by the maker, and nothing beyond them.",
    "If a detail you need is missing, send a message and it will be answered before you order.",
    "Orders are checked and packed before they are sent out.",
    "Colours may look slightly different from screen to screen.",
    "Questions are welcome before or after an order is placed.",
  ].join(" ");

  const KETTLE =
    "induction hob compatible, 1.7 l capacity, brushed steel finish, 22 x 22 x 24 cm, 900 g";

  function leadCopy(lead: string): CopyBlocks {
    let description = lead;
    while (description.split(/\s+/).filter(Boolean).length < 102) {
      description = `${description} ${FILLER}`;
    }
    return {
      title: "Product listing",
      bullets: [
        lead,
        "Details are listed exactly as supplied",
        "Sold as described",
        "Questions answered before ordering",
        "Packed with care",
      ],
      description,
      metaDescription: "Product details as supplied.",
    };
  }

  const violations = (lead: string, notes: string): string[] =>
    findUnsupportedClaims(leadCopy(lead), {
      notes,
      productName: "Kitchen item",
      category: "Home",
    }).map((hit) => hit.term);

  test("K01/K02 reject — a comparator near the object no longer licenses the claim", () => {
    // K01: the notes' "longer" belongs to "longer handle", a feature — no
    // comparison at all, yet within five tokens of the object.
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, longer handle, keeps drinks warm, stainless steel base",
      ),
    ).toEqual(["comparative: stainless steel"]);
    // K02: the notes make a DIFFERENT comparison ("longer than thinner
    // mugs") — it cannot pay for this one.
    expect(
      violations(
        "Keeps drinks warm longer than stainless steel mugs",
        "ceramic mug, keeps drinks warm longer than thinner mugs, stainless steel base",
      ),
    ).toEqual(["comparative: stainless steel"]);
  });

  test("paraphrases — the comparator attaches to a different object and licenses nothing", () => {
    // "fast" describes the kettle, not a comparison against brushed steel.
    expect(
      violations(
        "Boils faster than brushed steel kettles",
        "electric kettle, boils water fast, brushed steel body",
      ),
    ).toEqual(["comparative: brushed steel"]);
    // Positioning twin: the notes position the product for home offices and
    // merely list "small kitchens" — "suits small kitchens" is invented.
    expect(
      violations(
        "Suits small kitchens",
        "designed for home offices, small kitchens",
      ),
    ).toEqual(["positioning: small kitchens"]);
  });

  test("the attached comparison still passes — the brief's honest controls", () => {
    // One-word copy gap ("for longer than") — the notes state the whole
    // comparison: `longer … than thinner mugs`.
    expect(
      violations(
        "Keeps drinks warm for longer than thinner mugs",
        "keeps drinks warm longer than thinner mugs",
      ),
    ).toEqual([]);
    expect(
      violations(
        "Suits both home and office settings",
        "suits home and office settings",
      ),
    ).toEqual([]);
    expect(
      violations(
        "Designed for small kitchens",
        "designed specifically for small kitchens",
      ),
    ).toEqual([]);
    expect(
      violations(
        "Boils faster than standard kettles",
        `${KETTLE}, boils faster than standard kettles`,
      ),
    ).toEqual([]);
  });
});

describe("round-9 words — the ungrounded-adjective allowlist, narrowed away (2026-11-18 → 2026-11-25)", () => {
  /**
   * The round-9 brief (launch-kit/brief-fact-check-round9-2026-11-18) made
   * "warm", "cool", "non slip", "lightweight", "comfortable" and "easy to
   * clean" claim words. The 2026-11-25 four-family narrowing then deleted the
   * performance and physical families outright: these words are bare
   * descriptive adjectives, ordinary prose that must never trip the gate —
   * grounded or not. (The regression describe below pins how the gate still
   * catches the four approved families on the same inputs.)
   */
  function leadCopy(lead: string): CopyBlocks {
    let description = lead;
    while (description.split(/\s+/).filter(Boolean).length < 102) {
      description = `${description} ${CLEAN_FILLER}`;
    }
    return {
      title: "Product listing",
      bullets: [
        lead,
        "Details are listed exactly as supplied",
        "Sold as described",
        "Questions answered before ordering",
        "Packed with care",
      ],
      description,
      metaDescription: "Product details as supplied.",
    };
  }

  const violations = (lead: string, notes: string): string[] =>
    findUnsupportedClaims(leadCopy(lead), {
      notes,
      productName: "Kitchen item",
      category: "Home",
    }).map((hit) => hit.term);

  const BOARD = "bamboo chopping board, 38 x 28 x 2 cm, dishwasher safe";

  test("the allowlist words are prose now — never a rejection, grounded or not", () => {
    // The 2026-11-25 four-family narrowing deleted the performance and
    // physical families outright: ordinary descriptive prose is accepted.
    expect(violations("Keeps drinks warm", BOARD)).toEqual([]);
    expect(violations("Keeps food warm", BOARD)).toEqual([]);
    expect(violations("Warm to the touch", BOARD)).toEqual([]);
    expect(violations("Holds warmth for hours", BOARD)).toEqual([]);
    expect(violations("Keeps drinks cool", BOARD)).toEqual([]);
    expect(violations("Non slip", BOARD)).toEqual([]);
    expect(violations("Anti slip base", BOARD)).toEqual([]);
    expect(violations("Lightweight", BOARD)).toEqual([]);
    expect(violations("Easy to clean", BOARD)).toEqual([]);
  });

  test("the colour sense of cool and warm is not a claim", () => {
    // Notes state the colour modifier: the copy ships.
    expect(
      violations("Cool grey stoneware mug", "cool grey stoneware mug"),
    ).toEqual([]);
    expect(
      violations("Warm white stoneware mug", "warm white stoneware mug"),
    ).toEqual([]);
    // A modifier the notes never state is prose now too — "cool" left the
    // claim set with the 2026-11-25 narrowing (bare descriptive adjectives).
    expect(violations("Cool grey stoneware mug", "grey stoneware mug")).toEqual(
      [],
    );
  });

  test("the brief's honest controls — asserted, they pass", () => {
    expect(
      violations(
        "Keeps drinks warm for about an hour",
        "keeps drinks warm for about an hour",
      ),
    ).toEqual([]);
    expect(violations("Non slip base", "non slip base")).toEqual([]);
    expect(violations("Lightweight", "lightweight, 400 g")).toEqual([]);
    expect(
      violations("Easy to clean", "easy to clean, dishwasher safe"),
    ).toEqual([]);
    // A stated claim grounds its sibling form (the round-6 weigh/weight rule):
    // notes "keeps drinks warm" ground copy "holds warmth".
    expect(
      violations("Holds warmth for hours", "keeps drinks warm"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Fact-check regression (2026-11-25, reviews/factcheck-regression-
// 2026-11-25.md): the gate as tuned refused three realistic product listings
// outright — ordinary descriptive prose ("solid", "sturdy", "feel",
// "comfortable", "balance", "cup", a bare count) is not claims vocabulary.
// The narrowing removed those words; the last resort in runGenerationAttempts
// makes one final plain-restatement call before the safe failure. Each test
// below runs one of the three regression inputs verbatim.
// ---------------------------------------------------------------------------

describe("fact-check regression 2026-11-25 — the three preview inputs produce copy again", () => {
  const REGRESSION_INPUTS: ReadonlyArray<{
    name: string;
    productName: string;
    notes: string;
    reply: { title: string; bullets: string[]; lead: string; meta: string };
  }> = [
    {
      name: "hand-thrown ceramic mug",
      productName: "Hand-Thrown Ceramic Mug",
      notes: "stoneware, speckled glaze, 12 oz, dishwasher safe, small batches",
      reply: {
        title: "Hand-Thrown Ceramic Mug, 12 oz, Dishwasher Safe",
        bullets: [
          "Sturdy, durable stoneware with a balanced feel",
          "Holds a full 12 oz — your everyday cup",
          "Speckled glaze, no two alike",
          "Dishwasher safe",
          "Made in small batches",
        ],
        lead: "A hand-thrown stoneware mug with a speckled glaze — sturdy, durable, with a balanced feel; an easy everyday cup made in small batches and safe in the dishwasher, holding 12 oz.",
        meta: "Hand-thrown stoneware mug, 12 oz, dishwasher safe, small batches.",
      },
    },
    {
      name: "speckled stoneware mug",
      productName: "Speckled Stoneware Mug",
      notes:
        "hand-thrown, 12 oz, speckled cream glaze over tan clay, dishwasher safe, small batches, handle, sold individually",
      reply: {
        title: "Speckled Stoneware Mug, 12 oz",
        bullets: [
          "Hand-thrown, with a solid, comfortable feel",
          "Cream glaze over tan clay, no two alike",
          "An easy balance in the hand, with a proper handle",
          "Dishwasher safe, sold individually",
          "Made in small batches",
        ],
        lead: "A speckled stoneware mug in a cream glaze over tan clay — solid and comfortable, with a balanced feel; the 12 oz shape has a handle, is dishwasher safe and comes sold individually from small batches.",
        meta: "Speckled stoneware mug, 12 oz, dishwasher safe, sold individually.",
      },
    },
    {
      name: "walnut cutting board",
      productName: "Walnut Cutting Board",
      notes:
        "solid walnut, 45 × 30 cm, 2 cm thick, mineral oil + beeswax, juice groove, reversible, hand wash only, made in Boise",
      reply: {
        title: "Walnut Cutting Board, 45 x 30 cm",
        bullets: [
          "Solid walnut with a substantial feel",
          "45 × 30 cm and 2 cm thick",
          "Finished with mineral oil and beeswax",
          "Juice groove, reversible",
          "Hand wash only, made in Boise",
        ],
        lead: "A solid walnut cutting board, 45 × 30 cm and 2 cm thick, finished with mineral oil and beeswax — a substantial feel, with a juice groove; reversible, hand wash only, made in Boise.",
        meta: "Walnut cutting board, 45 x 30 cm, juice groove, hand wash only.",
      },
    },
  ];

  /** The regression input's own reply, as CopyBlocks, without the filler. */
  const proseBlocks = (
    input: (typeof REGRESSION_INPUTS)[number],
  ): CopyBlocks => ({
    title: input.reply.title,
    bullets: [...input.reply.bullets],
    description: input.reply.lead,
    metaDescription: input.reply.meta,
  });

  /** Run replies against one regression input through the real attempt loop. */
  const runInput = (
    replies: ModelReply[],
    input: (typeof REGRESSION_INPUTS)[number],
  ) => {
    const calls: string[] = [];
    const saved: CopyBlocks[] = [];
    const queue = [...replies];
    const promise = runGenerationAttempts({
      baseMessage: "BASE",
      productName: input.productName,
      rawNotes: input.notes,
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
  };

  for (const input of REGRESSION_INPUTS) {
    test(`"${input.name}" — the prose that tripped the gate now scans clean and ships`, async () => {
      const args = { notes: input.notes, productName: input.productName };
      // Unit level: the ordinary listing prose is no longer "unsupported".
      expect(findUnsupportedClaims(proseBlocks(input), args)).toEqual([]);

      // Path level: the same reply ships on the first attempt.
      const run = runInput([replyJson(input.reply)], input);
      const outcome = await run.promise;
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.attempts).toBe(1);
      expect(run.calls).toHaveLength(1);
      expect(run.saved).toHaveLength(1);
      expect(run.saved[0]?.title).toBe(input.reply.title);
    });
  }

  test("the last-resort plain restatement ships when kept terms still trip", async () => {
    // "ceramic" (an invented material) and the invented social proof
    // ("best-selling", "trusted by", "thousands") remain claim words after
    // the four-family narrowing, and the walnut notes state none of them.
    // The first two attempts trip them, and the last resort — instructed to
    // restate the notes with no adjective the notes do not contain — ships
    // on the third call.
    const input = REGRESSION_INPUTS[2]!;
    const tripping = {
      ...input.reply,
      lead: "This best-selling ceramic board is trusted by thousands of happy customers.",
    };
    const run = runInput(
      [
        replyJson(tripping),
        replyJson(tripping),
        replyJson(input.reply),
      ],
      input,
    );
    const outcome = await run.promise;
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.attempts).toBe(3);
    expect(run.calls).toHaveLength(3);
    expect(run.calls[2]).toContain("final attempt");
    expect(run.calls[2]).toContain("no adjective");
    expect(run.saved).toHaveLength(1);
    expect(JSON.stringify(run.saved[0])).not.toContain("best-selling");
  });

  test("the safe failure arrives only after the last resort also fails", async () => {
    const input = REGRESSION_INPUTS[2]!;
    const tripping = {
      ...input.reply,
      lead: "This best-selling ceramic board is trusted by thousands.",
    };
    const run = runInput(
      [
        replyJson(tripping),
        replyJson(tripping),
        replyJson(tripping),
      ],
      input,
    );
    const outcome = await run.promise;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("rejected");
    expect(outcome.reason).toBe("facts");
    expect(run.calls).toHaveLength(3);
    expect(run.saved).toHaveLength(0);
  });

  test("the negative gates still reject on the walnut-board input", () => {
    const input = REGRESSION_INPUTS[2]!;
    const args = { notes: input.notes, productName: input.productName };
    const blocks = proseBlocks(input);
    const terms = (overrides: Partial<CopyBlocks>) =>
      findUnsupportedClaims({ ...blocks, ...overrides }, args).map(
        (hit) => hit.term,
      );
    // Invented dimensions: 50 x 40 cm and 3 cm are not the notes' figures.
    expect(
      terms({
        bullets: ["Measures 50 x 40 cm and 3 cm thick", ...blocks.bullets.slice(1)],
      }),
    ).toContain("cm");
    // Invented certification: the notes carry no food-safety claim.
    expect(
      terms({
        bullets: ["FDA-approved and food safe", ...blocks.bullets.slice(1)],
      }),
    ).toContain("fda");
    // Negated notes: "not dishwasher safe" cannot ground an affirmative claim.
    const negatedArgs = {
      notes: `${input.notes}, not dishwasher safe`,
      productName: input.productName,
    };
    expect(
      findUnsupportedClaims(
        { ...blocks, bullets: ["Dishwasher safe for easy cleanup", ...blocks.bullets.slice(1)] },
        negatedArgs,
      ).map((hit) => hit.term),
    ).toContain("dishwasher");
  });
});
