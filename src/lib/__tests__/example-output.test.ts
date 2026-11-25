import { describe, expect, test } from "bun:test";

import { EXAMPLE_COPY, EXAMPLE_INPUT } from "../example-output";
import {
  DESCRIPTION_MAX_WORDS,
  DESCRIPTION_MIN_WORDS,
} from "../generation-core";

/**
 * The landing page's fixed example must obey the exact rules the real
 * generator enforces in src/lib/generator.ts (parseCopy) — otherwise the
 * "Example output" section would show a format the product doesn't produce.
 * The word floor imports the generator's own constants (2026-11-25: lowered
 * to 60, below the 65–89 words the model honestly writes for sparse notes);
 * the rest mirror them: title ≤ 60 characters, exactly 5 bullets, meta ≤ 155
 * characters. Verified by script, never by eye.
 */

const TITLE_MAX = 60;
const META_MAX = 155;
const BULLET_COUNT = 5;

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

describe("example output matches the generator's format rules", () => {
  test("title is within 60 characters", () => {
    expect(EXAMPLE_COPY.title.length).toBeLessThanOrEqual(TITLE_MAX);
  });

  test("exactly 5 benefit bullets", () => {
    expect(EXAMPLE_COPY.bullets).toHaveLength(BULLET_COUNT);
  });

  test("every bullet is one plain sentence (no leading dash, 5–16 words)", () => {
    for (const bullet of EXAMPLE_COPY.bullets) {
      expect(bullet).not.toMatch(/^\s*[-*•\d]/);
      expect(wordCount(bullet)).toBeGreaterThanOrEqual(5);
      expect(wordCount(bullet)).toBeLessThanOrEqual(16);
    }
  });

  test("description is within the generator's word range", () => {
    const words = wordCount(EXAMPLE_COPY.description);
    expect(words).toBeGreaterThanOrEqual(DESCRIPTION_MIN_WORDS);
    expect(words).toBeLessThanOrEqual(DESCRIPTION_MAX_WORDS);
  });

  test("description paragraphs are separated by blank lines (like real output)", () => {
    expect(EXAMPLE_COPY.description).toMatch(/\n\n/);
    expect(EXAMPLE_COPY.description).not.toMatch(/\r/);
  });

  test("meta description is within 155 characters", () => {
    expect(EXAMPLE_COPY.metaDescription.length).toBeLessThanOrEqual(META_MAX);
  });
});

describe("example output stays honest to its own input notes", () => {
  // The section shows the notes the example claims to come from. Every product
  // fact in the copy must trace back to those notes — the same rule the live
  // generator enforces. These checks pin the key facts so neither side drifts.
  const notes = EXAMPLE_INPUT.rawNotes.toLowerCase();
  const copy = [
    EXAMPLE_COPY.title,
    ...EXAMPLE_COPY.bullets,
    EXAMPLE_COPY.description,
    EXAMPLE_COPY.metaDescription,
  ]
    .join(" ")
    .toLowerCase();

  test("every product fact in the copy appears in the notes", () => {
    for (const fact of ["soy candle", "180ml", "35 hours", "cedar", "bergamot", "cotton wick", "leeds", "reusable", "gift-boxed"]) {
      expect(notes).toContain(fact);
      expect(copy).toContain(fact);
    }
  });

  test("no claims the notes don't support", () => {
    for (const banned of ["eco", "non-toxic", "organic", "clinically", "guaranteed", "waterproof", "best in the world"]) {
      expect(copy).not.toContain(banned);
    }
  });
});
