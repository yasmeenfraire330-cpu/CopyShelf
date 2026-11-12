import type { CopyBlocks, ToneId } from "~/lib/generator";

/**
 * The fixed example shown on the landing page's "Example output" section.
 *
 * This is NOT model output — it was written by hand to match the exact format
 * the generator produces, and it must obey the same hard rules enforced in
 * src/lib/generator.ts (parseCopy): title ≤ 60 characters, exactly 5 bullets,
 * a 100–150-word description, meta description ≤ 155 characters. Those limits
 * are asserted by src/lib/__tests__/example-output.test.ts so the example can
 * never drift out of spec.
 *
 * Honesty rule: every fact in the copy comes from the sample notes below — the
 * same "only use what the merchant gave you" rule the real generator follows.
 */

/** The sample input a merchant would have typed, shown next to the example. */
export const EXAMPLE_INPUT = {
  productName: "Cedar & Bergamot Soy Candle",
  category: "Home & candles",
  rawNotes: `hand-poured soy candle in a 180ml tin
scent: cedar & bergamot
burns about 35 hours
cotton wick
made in small batches in Leeds
reusable tin
comes gift-boxed`,
  targetCustomer: "People buying a small gift or treating their own space",
  tone: "confident" as ToneId,
  includeWords: "",
};

/** The four blocks, in the same shape a real generation returns (CopyBlocks). */
export const EXAMPLE_COPY: CopyBlocks = {
  title: "Hand-Poured Soy Candle — Cedar & Bergamot, 35-Hour Burn",
  bullets: [
    "Cedar and bergamot fill the room without ever taking over.",
    "About 35 hours of burn time from one 180ml tin.",
    "Hand-poured in small batches in our Leeds studio.",
    "The reusable tin suits a shelf, a desk or a bedside table.",
    "Gift-boxed as standard, so it's ready to hand over as it is.",
  ],
  description:
    "This hand-poured soy candle comes in a 180ml tin and burns for about 35 hours, scented with cedar and bergamot. The scent reads warm and woodsy, with a brighter citrus edge that keeps it from sitting heavy — suited to a living room, a desk, or wherever you wind down.\n\nEach candle is poured by hand in small batches at our studio in Leeds, with a cotton wick and a reusable tin. When the candle is finished, the tin wipes clean and works on as a pen cup or a home for the small things that never have one.\n\nIt arrives gift-boxed, so there's nothing extra to buy if you're sending it to someone. And if you're keeping it yourself, that's fine too.",
  metaDescription:
    "Hand-poured soy candle in a reusable tin — cedar & bergamot, about 35 hours of burn, made in small batches in Leeds and gift-boxed.",
};
