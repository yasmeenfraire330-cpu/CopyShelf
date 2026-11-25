import { describe, expect, test } from "bun:test";

import {
  DESCRIPTION_MAX_WORDS,
  DESCRIPTION_MIN_WORDS,
  DESCRIPTION_MIN_WORDS_LAST_RESORT,
  parseCopy,
  runGenerationAttempts,
  type ModelReply,
} from "../generation-core";
import type { CopyBlocks } from "../tones";

/**
 * The description word floor must accept what the model actually writes for
 * sparse notes. 2026-11-25, on the walnut cutting board from
 * reviews/factcheck-regression-2026-11-25.md: every attempt cleared the fact
 * check but died on the format gate — "description was 75 words", with earlier
 * attempts at 65 and 89 — because the floor demanded 100 words the model can
 * only reach by padding with detail the fact check then rejects.
 *
 * The floor now sits at 40, below the observed honest range (2026-11-25
 * finish spec, reviews/factcheck-finish-spec-2026-11-25.md: a description is
 * refused only when it is incomplete or carries an unsupported claim — never
 * for being honestly brief). These tests pin the exact word counts the model
 * produced (65 / 75 / 89) as accepted, keep the refusal behaviour below the
 * floor and above the ceiling, and prove a full run ships the first 65-word
 * attempt untouched.
 */

const TITLE = "Walnut Cutting Board, Juice Groove, Reversible";
const META =
  "Solid walnut cutting board with a juice groove, reversible, finished with mineral oil and beeswax.";
const BULLETS = [
  "Solid walnut board for everyday kitchen prep",
  "Juice groove catches runoff while you carve",
  "Reversible, with a work surface on each face",
  "Finished with mineral oil and beeswax",
  "Hand wash only, and towel dry after washing",
];

/** Neutral, claim-free prose cycled to reach an exact word count. */
const LEAD =
  "A walnut cutting board described plainly from the merchant's notes, with nothing added beyond what they state.";
const FILLER = [
  "The photos in this listing show the piece you will receive.",
  "Each order is packed with care before it ships.",
  "If you have questions about a detail, send a message before you order.",
  "Colours can look slightly different from screen to screen.",
  "The notes above are the only details this listing states.",
  "Read the notes first if any detail matters to your choice.",
  "Questions are welcome at any point in the process, before or after an order is placed.",
  "Every order is checked by hand before it is wrapped and sent out to its new home.",
  "A reply to a message usually goes out the same working day.",
  "The listing is written in plain language, without decoration.",
  "Nothing in the copy invents a figure or a material beyond those notes.",
  "Payment and postage details live outside this copy, exactly as the merchant set them.",
  "Sizes and materials follow the notes, and nothing here overrides them.",
];

const wordCount = (text: string) =>
  text.trim().split(/\s+/).filter(Boolean).length;

/** An honest description with exactly `target` words (65, 75, 89 …). */
function descriptionOf(target: number): string {
  const words: string[] = [];
  const sentences = [LEAD, ...FILLER];
  for (const sentence of sentences) {
    const parts = sentence.split(/\s+/);
    if (words.length + parts.length > target) {
      words.push(...parts.slice(0, target - words.length));
      break;
    }
    words.push(...parts);
  }
  if (words.length < target) throw new Error("filler too short");
  return words.join(" ");
}

function copyWith(description: string): CopyBlocks {
  return {
    title: TITLE,
    bullets: BULLETS,
    description,
    metaDescription: META,
  };
}

describe("the description word floor accepts what the model writes", () => {
  test("the floor sits below the observed honest range (65–89 words)", () => {
    expect(DESCRIPTION_MIN_WORDS).toBeLessThanOrEqual(65);
  });

  for (const words of [65, 75, 89]) {
    test(`a ${words}-word description passes the format gate`, () => {
      const description = descriptionOf(words);
      expect(wordCount(description)).toBe(words);
      const parsed = parseCopy(JSON.stringify(copyWith(description)));
      expect(parsed.ok).toBe(true);
    });
  }

  test("just below the floor is still refused, with the word count", () => {
    const parsed = parseCopy(
      JSON.stringify(copyWith(descriptionOf(DESCRIPTION_MIN_WORDS - 1))),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problem).toBe(
        `description was ${String(DESCRIPTION_MIN_WORDS - 1)} words`,
      );
    }
  });

  test("above the ceiling is still refused", () => {
    const parsed = parseCopy(
      JSON.stringify(copyWith(descriptionOf(DESCRIPTION_MAX_WORDS + 1))),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problem).toBe(
        `description was ${String(DESCRIPTION_MAX_WORDS + 1)} words`,
      );
    }
  });

  test("a full run ships the first 65-word attempt — no padding, no retry", async () => {
    const saved: CopyBlocks[] = [];
    let calls = 0;
    const outcome = await runGenerationAttempts({
      baseMessage: "BASE",
      productName: "Walnut Cutting Board",
      rawNotes:
        "solid walnut, 45 x 30 cm, 2 cm thick, mineral oil + beeswax, juice groove, reversible, hand wash only, made in Boise",
      call: async () => {
        calls++;
        const reply: ModelReply = {
          content: JSON.stringify(copyWith(descriptionOf(65))),
        };
        return reply;
      },
      onSave: (copy) => {
        saved.push(copy);
      },
    });
    expect(calls).toBe(1);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.attempts).toBe(1);
      expect(wordCount(outcome.copy.description)).toBe(65);
    }
    expect(saved).toHaveLength(1);
  });
});

describe("the last-resort floor — a shorter honest restatement ships (2026-11-25 spec)", () => {
  test("the last resort is allowed a lower floor than the normal path", () => {
    expect(DESCRIPTION_MIN_WORDS).toBe(40);
    expect(DESCRIPTION_MIN_WORDS_LAST_RESORT).toBe(25);
  });

  test("a 35-word last-resort description passes the gate", () => {
    // The finish-spec case: the observed last resort wrote 35 honest words —
    // below the normal path's 40, inside the last resort's 25.
    const description = descriptionOf(35);
    expect(wordCount(description)).toBe(35);
    const parsed = parseCopy(JSON.stringify(copyWith(description)), {
      minDescriptionWords: DESCRIPTION_MIN_WORDS_LAST_RESORT,
    });
    expect(parsed.ok).toBe(true);
  });

  test("24 words still fails the last-resort gate", () => {
    const description = descriptionOf(24);
    expect(wordCount(description)).toBe(24);
    const parsed = parseCopy(JSON.stringify(copyWith(description)), {
      minDescriptionWords: DESCRIPTION_MIN_WORDS_LAST_RESORT,
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.problem).toBe("description was 24 words");
    }
  });

  test("the normal path still refuses a 35-word description", () => {
    const parsed = parseCopy(JSON.stringify(copyWith(descriptionOf(35))));
    expect(parsed.ok).toBe(false);
  });

  test("151 words fails both gates", () => {
    for (const options of [
      {},
      { minDescriptionWords: DESCRIPTION_MIN_WORDS_LAST_RESORT },
    ]) {
      const parsed = parseCopy(JSON.stringify(copyWith(descriptionOf(151))), options);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.problem).toBe("description was 151 words");
      }
    }
  });

  test("a 35-word honest reply ships through the last resort end-to-end", async () => {
    // Attempts 1–2 come back honestly but 35 words, below the normal 40-word
    // floor, so the format gate rejects them; the last resort is told 25-150
    // and its 35-word reply ships — through the same four-family fact check.
    const saved: CopyBlocks[] = [];
    const calls: string[] = [];
    const outcome = await runGenerationAttempts({
      baseMessage: "BASE",
      productName: "Walnut Cutting Board",
      rawNotes:
        "solid walnut, 45 x 30 cm, 2 cm thick, mineral oil + beeswax, juice groove, reversible, hand wash only, made in Boise",
      call: async (userMessage) => {
        calls.push(userMessage);
        const reply: ModelReply = {
          content: JSON.stringify(copyWith(descriptionOf(35))),
        };
        return reply;
      },
      onSave: (copy) => {
        saved.push(copy);
      },
    });
    expect(calls).toHaveLength(3); // initial, retry, and the last resort
    expect(calls[2]).toContain("final attempt");
    expect(calls[2]).toContain("25-150 words");
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.attempts).toBe(3);
      expect(wordCount(outcome.copy.description)).toBe(35);
    }
    expect(saved).toHaveLength(1);
  });

  test("a 23-word description is refused end-to-end — a stub, not honest brevity", async () => {
    const saved: CopyBlocks[] = [];
    const outcome = await runGenerationAttempts({
      baseMessage: "BASE",
      productName: "Walnut Cutting Board",
      rawNotes:
        "solid walnut, 45 x 30 cm, 2 cm thick, mineral oil + beeswax, juice groove, reversible, hand wash only, made in Boise",
      call: async () => {
        const reply: ModelReply = {
          content: JSON.stringify(copyWith(descriptionOf(23))),
        };
        return reply;
      },
      onSave: (copy) => {
        saved.push(copy);
      },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe("rejected");
    expect(outcome.reason).toBe("format");
    expect(outcome.problem).toBe("description was 23 words");
    expect(saved).toHaveLength(0);
  });
});
