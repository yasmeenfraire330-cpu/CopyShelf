import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * One Stripe invoice, at most one purchases row (2026-11-25).
 *
 * Stripe emits BOTH `invoice.paid` and `invoice.payment_succeeded` for the same
 * payment: two events, different event ids, the SAME invoice id. The purchases
 * table was unique on `stripe_event_id` alone, so the sibling delivery recorded
 * the same payment a second time (as a "renewal") — two rows for one payment.
 *
 * The fix under test: a partial unique index on `stripe_invoice_id` (where not
 * null) and an insert that no-ops on conflict with EITHER key. Proven here:
 * both event types for one invoice leave exactly one purchases row and one Pro
 * entitlement (in both delivery orders), the reference is still claimed once,
 * and a later renewal — a DIFFERENT invoice — still records its own row.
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
const CHECKOUT_CREATED = 1_700_000_100;

function seedAccount(): string {
  const row = {
    id: ACCOUNT_ID,
    email: "merchant@example.com",
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  };
  fake.users.push(row);
  return String(row.id);
}

async function issuedToken(accountId: string): Promise<string> {
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  return issued.token;
}

function checkoutEvent(id: string, token: string): unknown {
  return {
    id,
    created: CHECKOUT_CREATED,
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
      },
    },
  };
}

/**
 * A paid invoice event; `invoiceId` is the Stripe invoice's own object id —
 * the SAME value across the sibling event types is the whole point.
 */
function invoiceEvent(
  id: string,
  invoiceId: string,
  type: string,
  created: number,
  priceId: string = "price_test_monthly",
): unknown {
  return {
    id,
    created,
    type,
    data: {
      object: {
        object: "invoice",
        id: invoiceId,
        status: "paid",
        customer: "cus_test_1",
        subscription: "sub_test_1",
        customer_email: "merchant@example.com",
        amount_paid: 1200,
        currency: "usd",
        lines: { data: [{ price: { id: priceId } }] },
      },
    },
  };
}

/** The state ONE payment must end in: one row, one entitlement, one claim. */
function expectOneRowOneEntitlement(eventId: string, invoiceId: string): void {
  expect(fake.users[0]?.is_pro).toBe(true);
  expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_1");
  expect(fake.purchases).toHaveLength(1);
  expect(fake.purchases[0]?.stripe_invoice_id).toBe(invoiceId);
  expect(fake.purchases[0]?.stripe_event_id).toBe(eventId);
  expect(fake.purchases[0]?.kind).toBe("first_payment");
  expect(fake.purchases[0]?.price_id).toBe("price_test_monthly");
  expect(fake.purchases[0]?.amount_paid).toBe(1200);
  // The reference was claimed exactly once, by the first delivery.
  expect(fake.purchaseReferences).toHaveLength(1);
  expect(fake.purchaseReferences[0]?.status).toBe("paid");
  expect(fake.purchaseReferences[0]?.used_at).not.toBeNull();
}

describe("one Stripe invoice, at most one purchases row", () => {
  test("invoice.paid AND invoice.payment_succeeded for the SAME invoice id: one row, one entitlement, and a renewal still records its own row", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_idem", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("reference_bound_awaiting_price");

    // First sibling: the ordinary first-payment grant.
    const paid = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_paid_idem", "in_first_invoice", "invoice.paid", 1_700_000_200),
    );
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    expect(paid.applied).toBe(true);
    expectOneRowOneEntitlement("evt_paid_idem", "in_first_invoice");

    // Second sibling, SAME invoice id, different event id: the grant re-applies
    // idempotently (the boolean is one) but the purchases insert no-ops on the
    // invoice-id key — never a second row for the same payment.
    const sibling = await applyStripeEvent(
      fake.sql,
      invoiceEvent(
        "evt_sib_idem",
        "in_first_invoice",
        "invoice.payment_succeeded",
        1_700_000_205,
      ),
    );
    expect(sibling.ok).toBe(true);
    if (!sibling.ok) return;
    expect(sibling.applied).toBe(true);
    expectOneRowOneEntitlement("evt_paid_idem", "in_first_invoice");

    // A later renewal is a DIFFERENT invoice: it still records its own row.
    const renewal = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_renewal_idem", "in_second_invoice", "invoice.paid", 1_700_001_000),
    );
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(2);
    expect(fake.purchases[1]?.kind).toBe("renewal");
    expect(fake.purchases[1]?.stripe_invoice_id).toBe("in_second_invoice");
    expect(fake.purchases[1]?.stripe_event_id).toBe("evt_renewal_idem");
    // Still exactly one spent reference — the renewal claimed nothing.
    expect(fake.purchaseReferences.filter((row) => row.status === "paid")).toHaveLength(1);
  });

  test("sibling order reversed (payment_succeeded first) leaves the same one row", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_idem2", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("reference_bound_awaiting_price");

    const first = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_sib_rev", "in_rev_invoice", "invoice.payment_succeeded", 1_700_000_200),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.applied).toBe(true);
    expectOneRowOneEntitlement("evt_sib_rev", "in_rev_invoice");

    const second = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_paid_rev", "in_rev_invoice", "invoice.paid", 1_700_000_205),
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.applied).toBe(true);
    expectOneRowOneEntitlement("evt_sib_rev", "in_rev_invoice");
  });
});
