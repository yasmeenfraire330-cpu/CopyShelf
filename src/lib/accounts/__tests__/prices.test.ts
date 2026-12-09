import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { COPY_SHELF_PRICES, setCopyShelfPricesForTests, verifyAllowlistedPurchase } from "../prices";

describe("live CopyShelf price allowlist", () => {
  beforeEach(() => setCopyShelfPricesForTests(null));
  afterEach(() => setCopyShelfPricesForTests(null));

  test("accepts the live monthly price at 1200 usd", () => {
    const verdict = verifyAllowlistedPurchase({
      priceIds: ["price_1UhIQpLthLGuGXfz4Hryk2F9"],
      amount: 1200,
      currency: "usd",
    });
    expect(verdict).toEqual({
      ok: true,
      entry: { product: "prod_VijuQO63388iyC", amount: 1200, currency: "usd" },
      priceId: "price_1UhIQpLthLGuGXfz4Hryk2F9",
    });
  });

  test("accepts the live yearly price at 12000 usd", () => {
    const priceId = "price_1UhITaLthLGuGXfzePVj7WJ9";
    const entry = { product: "prod_VijuQO63388iyC", amount: 12000, currency: "usd" } as const;

    expect(COPY_SHELF_PRICES[priceId]).toEqual(entry);
    expect(
      verifyAllowlistedPurchase({
        priceIds: [priceId],
        amount: 12000,
        currency: "usd",
      }),
    ).toEqual({ ok: true, entry, priceId });
  });

  test("still refuses an unknown price", () => {
    const verdict = verifyAllowlistedPurchase({
      priceIds: ["price_unknown"],
      amount: 1200,
      currency: "usd",
    });
    expect(verdict.ok).toBe(false);
  });
});
