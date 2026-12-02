import { beforeEach, describe, expect, test } from "bun:test";

import { runGenerationAttempts } from "~/lib/generation-core";
import type { ModelReply } from "~/lib/generation-core";
import type { CopyBlocks, GenerationInput } from "~/lib/tones";

import { FakeDb } from "./fake-db";
import { countGenerationsToday } from "../quota";
import { resetSchemaCache } from "../schema";
import { saveGeneration } from "../save";
import { signUpUser } from "../users";

/**
 * F1 no-charge proof (2026-11-17 review): the daily allowance counts SAVED
 * generations (`countGenerationsToday` reads `count(*) from generations`), and
 * `runGenerationAttempts` calls `onSave` only after the fact check passes. So a
 * generation the fact gate rejects — after both attempts fail — must leave the
 * account exactly as it was: no new row, unchanged "used today" count.
 *
 * This runs the real wiring seam: the same `saveGeneration` call the generate
 * endpoint passes as `onSave` (generator.ts) against the same counter the
 * endpoint's allowance check uses (quota.ts), over the in-memory FakeDb —
 * no database server, no model, no network.
 */

const EMAIL = "NoCharge@Example.com";
const PASSWORD = "Sunflower-Passw0rd!";

const THIN_NOTES =
  "ceramic, 350 ml, blue glaze, dishwasher safe, sold individually";

const inputs: GenerationInput = {
  productName: "Ceramic Mug",
  category: "Mugs",
  rawNotes: THIN_NOTES,
  targetCustomer: "",
  tone: "confident",
  includeWords: "",
};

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
const CLEAN_FILLER = [
  "This listing is written from the details provided and describes the item in plain terms.",
  "Each order is packed with care before it ships, and the photos in this listing show the piece you will receive.",
  "If you have questions about a detail that is not written here, send a message and we will answer before you order.",
  "Colors can look slightly different from screen to screen, so read the notes above first.",
  "Questions are welcome at any point in the process, before or after an order is placed.",
  "Every order is checked by hand before it is wrapped and sent out to its new home.",
].join(" ");

function reply(lead: string): ModelReply {
  return {
    content: JSON.stringify({
      title: CLEAN_TITLE,
      bullets: CLEAN_BULLETS,
      description: `${lead} ${CLEAN_FILLER}`,
      metaDescription: CLEAN_META,
    }),
  };
}

let fake: FakeDb;
let userId: string;

beforeEach(async () => {
  fake = new FakeDb();
  resetSchemaCache();
  const created = await signUpUser(fake.sql, { acceptedTerms: true,
    email: EMAIL,
    password: PASSWORD,
  });
  if (!created.ok) throw new Error("sign-up failed in test setup");
  userId = created.user.id;
  // Three generations already saved today through the real saver.
  for (let index = 0; index < 3; index += 1) {
    const outcome = await saveGeneration(fake.sql, userId, inputs, savedCopy());
    if (!outcome.saved) throw new Error("seeding failed");
  }
});

function savedCopy(): CopyBlocks {
  return {
    title: CLEAN_TITLE,
    bullets: CLEAN_BULLETS,
    description: `${CLEAN_FILLER}`,
    metaDescription: CLEAN_META,
  };
}

/** Mirrors generator.ts exactly: onSave is the real saveGeneration. */
function runWith(replies: ModelReply[]) {
  const calls: string[] = [];
  const queue = [...replies];
  const promise = runGenerationAttempts({
    baseMessage: "BASE",
    productName: inputs.productName,
    category: inputs.category,
    rawNotes: inputs.rawNotes,
    call: async (userMessage) => {
      calls.push(userMessage);
      const next = queue.shift();
      if (!next) throw new Error("fixture queue empty");
      return next;
    },
    onSave: (copy) => saveGeneration(fake.sql, userId, inputs, copy),
  });
  return { promise, calls };
}

describe("a fact-gate rejection costs the account nothing", () => {
  test("every offending attempt — retry and last resort alike — inserts no row and leaves the daily count unchanged", async () => {
    const usedBefore = await countGenerationsToday(fake.sql, userId);
    expect(usedBefore).toBe(3);
    const rowsBefore = fake.generations.length;

    const run = runWith([
      // Every attempt invents claims the thin notes never state, drawn from
      // the four kept families (the 2026-11-25 narrowing deleted the
      // physical/performance vocabulary, whose words are prose now) — so the
      // run must end in the facts rejection after the retry AND the
      // plain-restatement last resort (2026-11-25).
      reply("It holds 500 ml for the biggest pour of the day."),
      reply("The porcelain body makes it the best-selling mug in the shop."),
      reply("It is FDA-approved and trusted by thousands of happy customers."),
    ]);
    const outcome = await run.promise;

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("rejected");
      expect(outcome.reason).toBe("facts");
    }
    expect(run.calls).toHaveLength(3); // initial, retry, and the last resort
    // No saved row — and therefore an unchanged daily allowance.
    expect(fake.generations).toHaveLength(rowsBefore);
    expect(await countGenerationsToday(fake.sql, userId)).toBe(usedBefore);
  });

  test("an accepted generation on the retry does save and raise the count", async () => {
    // Guard against a false pass: the identical onSave wiring must really
    // insert when the fact check passes, so "unchanged" above means something.
    const run = runWith([
      reply("It holds 500 ml for the biggest pour of the day."),
      reply(
        "A ceramic mug in a bright blue glaze, holding 350 ml and safe in the dishwasher.",
      ),
    ]);
    const outcome = await run.promise;

    expect(outcome.ok).toBe(true);
    expect(fake.generations).toHaveLength(4);
    expect(await countGenerationsToday(fake.sql, userId)).toBe(4);
  });
});
