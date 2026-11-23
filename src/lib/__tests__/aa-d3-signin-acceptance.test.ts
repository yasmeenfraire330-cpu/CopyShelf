import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "../accounts/__tests__/fake-db";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../accounts/prices";
import { setCheckoutPausedForTests, startCheckoutForUser, type StartCheckoutResult } from "../billing";
import { issuePurchaseReference } from "../accounts/purchases";

/**
 * Sign-in acceptance (owner decision 2026-11-19, D3): a buyer must sign in or
 * create an account BEFORE purchasing. No session -> `signin_required`, no
 * purchase reference, no checkout link; a signed-in account gets a reference
 * bound to ITS OWN account id; an already-Pro account is refused.
 *
 * These tests run the REAL gate and the REAL issuance — billing.ts's
 * `startCheckoutForUser` (the exact body the `startCheckout` server function
 * delegates to), with the production `issuePurchaseReference` passed as the
 * issuer — against the FakeDb, with no module mocks. Mocks cannot be used
 * here: bun's test-file load order is not controllable by file name, and
 * `billing-plan.test.ts` statically imports `billing.ts`, so by the time this
 * file's mocks could register, the real module graph is already built. Passing
 * the session user as a parameter exercises the same decision the handler
 * makes after `resolveSessionUser()` — nothing about the gate is weakened.
 */

const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const TEST_LINK = "https://buy.stripe.test/link_copyshelf_pro";
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: { product: "prod_test_pro", amount: 1200, currency: "usd" },
};

let fake: FakeDb;

function seedAccount(overrides: Record<string, unknown> = {}): string {
  const row = {
    id: ACCOUNT_ID,
    email: "merchant@example.com",
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
    ...overrides,
  };
  fake.users.push(row);
  return String(row.id);
}

describe("sign-in acceptance (owner decision 2026-11-19): no session, no purchase", () => {
  beforeEach(() => {
    fake = new FakeDb();
    setCopyShelfPricesForTests(TEST_PRICES);
    process.env.STRIPE_PAYMENT_LINK_URL = TEST_LINK;
    process.env.STRIPE_PAYMENT_LINK_URL_YEARLY = TEST_LINK;
    // The checkout pause (CHECKOUT_PAUSED in billing.ts) is a production
    // state, not part of what this file verifies: it lifts here so these
    // tests keep exercising the real sign-in gate and reference issuance —
    // the exact code that runs when checkout reopens.
    setCheckoutPausedForTests(false);
  });
  afterEach(() => {
    delete process.env.STRIPE_PAYMENT_LINK_URL;
    delete process.env.STRIPE_PAYMENT_LINK_URL_YEARLY;
    setCopyShelfPricesForTests(null);
    setCheckoutPausedForTests(null);
  });

  test("an unauthenticated visitor is refused with signin_required and no reference row", async () => {
    seedAccount(); // the account exists; nobody is signed in
    const result: StartCheckoutResult = await startCheckoutForUser(fake.sql, null, "monthly", issuePurchaseReference);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("checkout must not succeed without a session");
    expect(result.code).toBe("signin_required");
    expect(fake.purchaseReferences).toHaveLength(0);
    expect(fake.purchases).toHaveLength(0);
  });

  test("a signed-in account gets a reference bound to ITS OWN account id", async () => {
    const accountId = seedAccount();
    const result = await startCheckoutForUser(fake.sql, { id: accountId, email: "merchant@example.com" }, "monthly", issuePurchaseReference);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected a checkout link, got code ${result.code}`);
    expect(result.url).toContain(TEST_LINK);
    expect(result.url).toContain("client_reference_id=");
    expect(fake.purchaseReferences).toHaveLength(1);
    expect(fake.purchaseReferences[0]?.account_id).toBe(accountId);
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
  });

  test("an already-Pro account is refused with already_pro — no second reference", async () => {
    const accountId = seedAccount({ is_pro: true, stripe_subscription_id: "sub_live" });
    const result = await startCheckoutForUser(fake.sql, { id: accountId, email: "merchant@example.com" }, "yearly", issuePurchaseReference);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("an already-Pro account must not reach checkout");
    expect(result.code).toBe("already_pro");
    expect(fake.purchaseReferences).toHaveLength(0);
  });
});
