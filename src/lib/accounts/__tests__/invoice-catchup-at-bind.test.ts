import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * Option A of the invoice-before-checkout proposal (2026-11-25): a
 * subscription's first invoice can be DELIVERED BEFORE the
 * `checkout.session.completed` that binds its reference — Stripe does not
 * order the two — and until the bind-time catch-up such an invoice granted
 * nothing (`unmatched_invoice`), so the buyer waited for the NEXT invoice, up
 * to a month away.
 *
 * The fix under test: when the bind lands, every recorded-but-ungranted
 * invoice for that subscription is re-applied through the ORDINARY invoice
 * grant path (same allowlist, same single-use claim, same purchases record),
 * so both delivery orders end in the same state — exactly one grant, the
 * reference claimed once as `first_payment`. Both orders are proven here, on
 * the same code, plus the cases that catch a careless catch-up: duplicates in
 * either order, a foreign-price invoice (must NOT consume the reference), a
 * renewal after the catch-up, a full refund, and a bystander account.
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
const BYSTANDER_ID = "00000000-0000-4000-8000-000000000002";
const CHECKOUT_CREATED = 1_700_000_100;
const EARLY_INVOICE_CREATED = 1_700_000_050;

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

function seedBystander(): string {
  const row = {
    id: BYSTANDER_ID,
    email: "bystander@example.com",
    password_hash: "hash",
    is_pro: true,
    stripe_customer_id: "cus_bystander",
    stripe_subscription_id: "sub_bystander",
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

function checkoutEvent(id: string, token: string, overrides: Record<string, unknown> = {}): unknown {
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
  created: number = EARLY_INVOICE_CREATED,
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

function refundEvent(id: string, created: number): unknown {
  // A real charge payload names no subscription id; the customer id is the
  // anchor the refund path matches first.
  return {
    id,
    created,
    type: "charge.refunded",
    data: {
      object: {
        object: "charge",
        id: `ch_${id}`,
        customer: "cus_test_1",
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        currency: "usd",
        billing_details: { email: "merchant@example.com" },
      },
    },
  };
}

/** The one state both delivery orders must end in, for invoice `eventId`. */
function expectExactlyOneFirstPayment(eventId: string = "evt_inv_early"): void {
  expect(fake.users[0]?.is_pro).toBe(true);
  expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_1");
  expect(fake.purchases).toHaveLength(1);
  expect(fake.purchases[0]?.kind).toBe("first_payment");
  expect(fake.purchases[0]?.price_id).toBe("price_test_monthly");
  expect(fake.purchases[0]?.amount_paid).toBe(1200);
  expect(fake.purchases[0]?.stripe_event_id).toBe(eventId);
  expect(fake.purchaseReferences).toHaveLength(1);
  expect(fake.purchaseReferences[0]?.status).toBe("paid");
  expect(fake.purchaseReferences[0]?.used_at).not.toBeNull();
}

describe("option A: an invoice delivered before its bind is caught up at the bind", () => {
  test("invoice → checkout: one grant, the buyer has Pro the moment the bind lands", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    // The invoice arrives first: recorded, refused, nothing granted.
    const early = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_early", "sub_test_1", "price_test_monthly"),
    );
    expect(early.ok).toBe(true);
    if (!early.ok) return;
    expect(early.note).toBe("unmatched_invoice");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    // The bind lands: the catch-up re-applies the stored invoice through the
    // ordinary grant path.
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_1", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("first_payment_at_bind");
    expect(bind.applied).toBe(true);
    expectExactlyOneFirstPayment();
  });

  test("checkout → invoice (the normal order) is unchanged: one grant, claimed once", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_2", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("reference_bound_awaiting_price");
    expect(bind.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
    const invoice = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_normal", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_200),
    );
    expect(invoice.ok).toBe(true);
    if (!invoice.ok) return;
    expect(invoice.applied).toBe(true);
    expectExactlyOneFirstPayment("evt_inv_normal");
  });

  test("checkout → invoice, both delivered twice: the redeliveries no-op", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_3", token));
    const first = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_dup", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_200),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.applied).toBe(true);
    // Redeliveries of BOTH events: each is a plain duplicate.
    const bindAgain = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_3", token));
    expect(bindAgain.ok).toBe(true);
    if (!bindAgain.ok) return;
    expect(bindAgain.note).toBe("duplicate");
    const invoiceAgain = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_dup", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_200),
    );
    expect(invoiceAgain.ok).toBe(true);
    if (!invoiceAgain.ok) return;
    expect(invoiceAgain.note).toBe("duplicate");
    expectExactlyOneFirstPayment("evt_inv_dup");
  });

  test("invoice → checkout, both delivered twice: the redeliveries no-op", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_dup2", "sub_test_1", "price_test_monthly"),
    );
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_4", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("first_payment_at_bind");
    // Redeliveries of BOTH events: the invoice is a duplicate (its grant
    // already happened through the catch-up); the bind is a duplicate too.
    const invoiceAgain = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_dup2", "sub_test_1", "price_test_monthly"),
    );
    expect(invoiceAgain.ok).toBe(true);
    if (!invoiceAgain.ok) return;
    expect(invoiceAgain.note).toBe("duplicate");
    const bindAgain = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_4", token));
    expect(bindAgain.ok).toBe(true);
    if (!bindAgain.ok) return;
    expect(bindAgain.note).toBe("duplicate");
    expectExactlyOneFirstPayment("evt_inv_dup2");
  });

  test("a foreign-price invoice delivered early refuses at the bind and the reference stays usable", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const foreign = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_foreign", "sub_test_1", "price_FOREIGN_not_ours", {
        customer: "cus_FOREIGN",
        customer_email: "someone@else.org",
      }),
    );
    expect(foreign.ok).toBe(true);
    if (!foreign.ok) return;
    // The allowlist gate fires before the account match, so the first delivery
    // is refused on the price; the payload is still on the record for the bind.
    expect(foreign.note).toBe("price_not_allowlisted");
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_5", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    // The bind itself succeeds, the catch-up re-refuses the foreign price, and
    // the reference is NOT consumed.
    expect(bind.note).toBe("reference_bound_awaiting_price");
    expect(bind.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    // The genuine invoice still grants through the surviving binding.
    const real = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_real_5", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_200),
    );
    expect(real.ok).toBe(true);
    if (!real.ok) return;
    expect(real.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(1);
    expect(fake.purchases[0]?.kind).toBe("first_payment");
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
  });

  test("invoice → checkout → renewal: the first grant lands at the bind, the renewal re-grants idempotently", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_early6", "sub_test_1", "price_test_monthly"),
    );
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_6", token));
    if (!bind.ok) return;
    expect(bind.note).toBe("first_payment_at_bind");
    const renewal = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_renewal", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_300),
    );
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(2);
    expect(fake.purchases[0]?.kind).toBe("first_payment");
    expect(fake.purchases[1]?.kind).toBe("renewal");
    // Still exactly one spent reference.
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
    expect(fake.purchaseReferences.filter((row) => row.status === "paid")).toHaveLength(1);
  });

  test("invoice → checkout, then a FULL refund ends Pro", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_early7", "sub_test_1", "price_test_monthly"),
    );
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_7", token));
    if (!bind.ok) return;
    expect(bind.note).toBe("first_payment_at_bind");
    expect(fake.users[0]?.is_pro).toBe(true);
    const refund = await applyStripeEvent(fake.sql, refundEvent("evt_refund_7", 1_700_000_400));
    expect(refund.ok).toBe(true);
    if (!refund.ok) return;
    expect(refund.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("both sibling invoice events stored early produce ONE first_payment claim and one idempotent renewal", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_sib_a", "sub_test_1", "price_test_monthly", {}, "invoice.paid", 1_700_000_040),
    );
    await applyStripeEvent(
      fake.sql,
      invoiceEvent(
        "evt_inv_sib_b",
        "sub_test_1",
        "price_test_monthly",
        {},
        "invoice.payment_succeeded",
        1_700_000_045,
      ),
    );
    const bind = await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_8", token));
    expect(bind.ok).toBe(true);
    if (!bind.ok) return;
    expect(bind.note).toBe("first_payment_at_bind");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(2);
    expect(fake.purchases[0]?.stripe_event_id).toBe("evt_inv_sib_a");
    expect(fake.purchases[0]?.kind).toBe("first_payment");
    expect(fake.purchases[1]?.kind).toBe("renewal");
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
  });

  test("a bystander account is untouched by another subscription's early invoice and bind", async () => {
    seedAccount();
    seedBystander();
    const token = await issuedToken(ACCOUNT_ID);
    await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_inv_early9", "sub_test_1", "price_test_monthly"),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_bind_9", token));
    expect(fake.users[0]?.is_pro).toBe(true);
    const bystander = fake.users.find((row) => row.id === BYSTANDER_ID);
    expect(bystander?.is_pro).toBe(true);
    expect(bystander?.stripe_customer_id).toBe("cus_bystander");
    expect(bystander?.stripe_subscription_id).toBe("sub_bystander");
    // The bystander's purchases are none of this subscription's.
    expect(fake.purchases.every((row) => row.account_id === ACCOUNT_ID)).toBe(true);
  });
});
