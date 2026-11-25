import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * Finding 3(a) from the 2026-11-25 payment-release test run: a REAL
 * `checkout.session.completed` payload carries no `line_items` and no
 * `display_items` (the endpoint cannot expand them, and the app holds no
 * Stripe API key to fetch them), so the allowlist gate read zero price ids
 * from every genuine paid checkout and refused it — a buyer pays and gets
 * nothing (LB-12).
 *
 * The fix under test: a price-less paid session grants NOTHING (no price, no
 * grant — fail closed) but BINDS its verified purchase reference to the
 * subscription the session created; the grant then happens on the
 * subscription's first invoice — the payload that actually carries the price
 * ids on its `lines` — through the same allowlist, landing on the bound
 * reference's account and claiming that reference single-use.
 */

const MONTHLY: AllowlistedPrice = { product: "prod_test_pro", amount: 1200, currency: "usd" };
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: MONTHLY,
  price_test_yearly: { product: "prod_test_pro", amount: 12000, currency: "usd" },
};

let fake: FakeDb;
beforeEach(() => {
  fake = new FakeDb();
  setCopyShelfPricesForTests(TEST_PRICES);
});
afterEach(() => {
  setCopyShelfPricesForTests(null);
});

const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";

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

async function issuedToken(accountId: string): Promise<string> {
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  return issued.token;
}

/**
 * The payload exactly as Stripe delivered it for a real paid subscription
 * checkout (2026-11-25, `stripe-event-A-raw.json`): subscription mode, paid,
 * the 43-char reference echoed — and NO line_items anywhere in the payload.
 */
function realCheckoutEvent(
  id: string,
  token: string,
  overrides: Record<string, unknown> = {},
  created: number = 1_700_000_000,
): unknown {
  return {
    id,
    created,
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        id: `cs_${id}`,
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        amount_total: 1200,
        currency: "usd",
        customer: "cus_test_1",
        subscription: "sub_test_1",
        customer_details: { email: "merchant@example.com" },
        client_reference_id: token,
        ...overrides,
      },
    },
  };
}

function invoiceEvent(
  id: string,
  subscription: string,
  priceId: string,
  overrides: Record<string, unknown> = {},
  type: string = "invoice.paid",
  created: number = 1_700_000_060,
): unknown {
  return {
    id,
    created,
    type,
    data: {
      object: {
        object: "invoice",
        id: `in_${id}`,
        status: "paid",
        customer: "cus_test_1",
        subscription,
        customer_email: "merchant@example.com",
        amount_paid: 1200,
        currency: "usd",
        lines: { data: [{ price: { id: priceId } }] },
        ...overrides,
      },
    },
  };
}

describe("a genuine price-less paid checkout binds its reference and grants nothing yet", () => {
  test("the real shape binds: no grant, no purchase row, reference still spendable", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const result = await applyStripeEvent(fake.sql, realCheckoutEvent("evt_real_1", token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("reference_bound_awaiting_price");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id ?? null).toBeNull();
    expect(fake.purchases).toHaveLength(0);
    // The bind is on the reference, not the account, and claims nothing.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_test_1");
    expect(fake.purchaseReferences[0]?.checkout_session_id).toBe("cs_evt_real_1");
    // The delivery is on the durable record, so a redelivery dedups.
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_real_1")).toBe(true);
  });

  test("the session's amount is not a price: an arbitrary amount still only binds", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const result = await applyStripeEvent(
      fake.sql,
      realCheckoutEvent("evt_real_amount", token, { amount_total: 999999 }),
    );
    if (!result.ok) return;
    expect(result.note).toBe("reference_bound_awaiting_price");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
  });

  test("a redelivery of the bind with a fresh event id is idempotent", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, realCheckoutEvent("evt_bind_a", token));
    const again = await applyStripeEvent(fake.sql, realCheckoutEvent("evt_bind_b", token));
    if (!again.ok) return;
    expect(again.note).toBe("reference_bound_awaiting_price");
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_test_1");
    expect(fake.purchaseReferences).toHaveLength(1);
  });
});

describe("the subscription's first invoice is the grant", () => {
  test("an allowlisted invoice grants Pro through the binding and claims the reference", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, realCheckoutEvent("evt_real_2", token));
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_1", "sub_test_1", "price_test_monthly"),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_1");
    // The reference is spent exactly once, by the invoice that proved the price.
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_test_1");
    expect(fake.purchaseReferences[0]?.checkout_session_id).toBe("cs_evt_real_2");
    // The purchase row carries the allowlisted price the invoice named.
    expect(fake.purchases).toHaveLength(1);
    expect(fake.purchases[0]?.kind).toBe("first_payment");
    expect(fake.purchases[0]?.price_id).toBe("price_test_monthly");
    expect(fake.purchases[0]?.amount_paid).toBe(1200);
    expect(fake.purchases[0]?.currency).toBe("usd");
    expect(fake.purchases[0]?.stripe_event_id).toBe("evt_inv_1");
  });

  test("the sibling invoice event re-grants the same account as a renewal, without a second claim", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, realCheckoutEvent("evt_real_3", token));
    await applyStripeEvent(fake.sql, invoiceEvent("evt_inv_2a", "sub_test_1", "price_test_monthly"));
    const sibling = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_2b", "sub_test_1", "price_test_monthly", {}, "invoice.payment_succeeded"),
    );
    expect(sibling.ok).toBe(true);
    if (!sibling.ok) return;
    expect(sibling.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(2);
    expect(fake.purchases[1]?.kind).toBe("renewal");
    expect(fake.purchases[1]?.stripe_event_id).toBe("evt_inv_2b");
  });

  test("a renewal invoice after the grant matches the stored id, not the binding", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, realCheckoutEvent("evt_real_4", token));
    await applyStripeEvent(fake.sql, invoiceEvent("evt_inv_3a", "sub_test_1", "price_test_monthly"));
    const renewal = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_3b", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_060_000),
    );
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases[fake.purchases.length - 1]?.kind).toBe("renewal");
  });

  test("an invoice whose line-item price is foreign is refused and leaves the binding intact", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, realCheckoutEvent("evt_real_5", token));
    const foreign = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_foreign", "sub_test_1", "price_OTHER_BUSINESS"),
    );
    if (!foreign.ok) return;
    expect(foreign.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    // The buyer's reference is untouched — a payment that is not ours is not
    // the buyer's fault — and the bind survives for the real invoice.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    const real = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_real", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_120),
    );
    if (!real.ok) return;
    expect(real.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
  });

  test("an invoice for a subscription bound to nothing still matches nobody", async () => {
    seedAccount();
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_unbound", "sub_never_bound", "price_test_monthly"),
    );
    if (!result.ok) return;
    expect(result.note).toBe("unmatched_invoice");
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});

describe("the bind pointer follows the last checkout that spent the reference", () => {
  test("a foreign checkout bound first cannot strand the real purchase behind it", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    // A foreign subscription checkout carries the same reference (the buyer
    // pasted the token somewhere else): the bind records its subscription.
    await applyStripeEvent(
      fake.sql,
      realCheckoutEvent("evt_foreign_bind", token, { subscription: "sub_FOREIGN", customer: "cus_FOREIGN" }),
    );
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_FOREIGN");
    // The real CopyShelf checkout with the SAME (still spendable) reference
    // re-binds over the stale pointer.
    const rebound = await applyStripeEvent(
      fake.sql,
      realCheckoutEvent("evt_real_bind", token, { subscription: "sub_real", customer: "cus_test_1" }),
    );
    if (!rebound.ok) return;
    expect(rebound.note).toBe("reference_bound_awaiting_price");
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_real");
    // The real invoice grants; the foreign one would match nobody.
    const real = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_real_6", "sub_real", "price_test_monthly"),
    );
    if (!real.ok) return;
    expect(real.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
    const foreign = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_foreign_6", "sub_FOREIGN", "price_OTHER_BUSINESS", {}, "invoice.paid", 1_700_000_120),
    );
    if (!foreign.ok) return;
    // The foreign payment is inert: refused on its price, no grant, no
    // revocation — and the bound reference it once rode is already spent.
    expect(foreign.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(true);
  });
});

describe("the bind is not a grant, whichever allowlist is loaded", () => {
  test("with a PLACEHOLDER allowlist the session still binds and the invoice still refuses", async () => {
    setCopyShelfPricesForTests({
      price_PLACEHOLDER: { product: "prod_PLACEHOLDER", amount: 1200, currency: "usd" },
    });
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const bound = await applyStripeEvent(fake.sql, realCheckoutEvent("evt_placeholder_bind", token));
    if (!bound.ok) return;
    expect(bound.note).toBe("reference_bound_awaiting_price");
    expect(fake.users[0]?.is_pro).toBe(false);
    const invoice = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_placeholder_inv", "sub_test_1", "price_test_monthly"),
    );
    if (!invoice.ok) return;
    expect(invoice.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
  });
});
