import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  SIGNATURE_TOLERANCE_SECONDS,
  applyStripeEvent,
  verifyStripeSignature,
} from "../stripe-webhook";
import { issuePurchaseReference, insertPurchase } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * Stripe webhook tests: signature verification and the is_pro flag it flips.
 *
 * The secret here is a throwaway test value — real secrets only ever live in
 * STRIPE_WEBHOOK_SECRET on the server. No network, no real Stripe event.
 *
 * Matching coverage (D3, 2026-11-19): checkout.session.completed grants Pro
 * ONLY through a verified purchase reference bound to a signed-in account —
 * never by the payer's email, and never by provisioning an account. The grant
 * also requires an explicit `payment_status: "paid"`, a subscription checkout
 * with a subscription id, and a price on the allowlist with the allowlisted
 * amount and currency. invoice.paid / invoice.payment_succeeded grant only
 * through the account's STORED subscription id (never by email) with
 * `amount_paid > 0` and an allowlisted line-item price. customer.subscription
 * .deleted and charge.refunded match by the stored Stripe ids only (owner
 * decision 2026-11-19: no entitlement may change on an email alone) — a
 * revocation whose subscription no `purchases` row proves this business sold
 * is recorded with `unverifiable_ownership` and changes nothing.
 *
 * The "durable event log" suite covers the audit's stale-event re-grant bug:
 * every processed event is persisted in stripe_events with Stripe's `created`
 * timestamp, giving event-id idempotency (duplicate delivery → no-op) and a
 * per-subscription/customer/email ordering guard (a grant not strictly newer
 * than the recorded deletion is ignored, and a deletion older than a recorded
 * grant never clears a resubscription).
 */

const SECRET = "whsec_test_secret_not_a_real_one";

/** The allowlist shape the grant path verifies against (placeholder replaced). */
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: { product: "prod_test_pro", amount: 1200, currency: "usd" },
  price_test_yearly: { product: "prod_test_pro", amount: 12000, currency: "usd" },
};

function signedPayload(payload: string, secret: string = SECRET, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${String(t)}.${payload}`).digest("hex");
  return `t=${String(t)},v1=${signature}`;
}

/** A signed-payload fixture for the signature suite only (it is never applied). */
const CHECKOUT_COMPLETED = JSON.stringify({
  id: "evt_test_1",
  type: "checkout.session.completed",
  data: {
    object: {
      object: "checkout.session",
      customer_details: { email: "Merchant@Example.com" },
      customer: "cus_test_123",
      subscription: "sub_test_456",
    },
  },
});

// A real customer.subscription.deleted event carries no email at all — its
// object IS the subscription, so the customer id sits in `customer` and the
// subscription id in the object's own `id` (verified against a canceled test
// subscription on the live Stripe account).
const SUBSCRIPTION_DELETED_BY_ID = JSON.stringify({
  id: "evt_test_2",
  type: "customer.subscription.deleted",
  data: {
    object: {
      object: "subscription",
      id: "sub_test_456",
      customer: "cus_test_123",
    },
  },
});

const SUBSCRIPTION_DELETED = JSON.stringify({
  id: "evt_test_3",
  type: "customer.subscription.deleted",
  data: {
    object: {
      object: "subscription",
      customer_email: "MERCHANT@example.com",
    },
  },
});

let fake: FakeDb;
beforeEach(() => {
  fake = new FakeDb();
  setCopyShelfPricesForTests(TEST_PRICES);
});
afterEach(() => {
  setCopyShelfPricesForTests(null);
});

/**
 * Issue a purchase reference for the account through the production path and
 * return the token — the only way an event can carry an account under D3.
 */
async function issuedToken(accountId: string): Promise<string> {
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  return issued.token;
}

/**
 * Seed a PRO account and still get a reference for it: the issuer refuses a
 * Pro account (the duplicate-checkout prevention point), so tests that need a
 * reference against an already-entitled account issue first, then flip the
 * flag — the same end state the old email path produced.
 */
async function proAccountToken(overrides: Record<string, unknown> = {}): Promise<string> {
  const accountId = seededAccount({ is_pro: false, ...overrides });
  const token = await issuedToken(accountId);
  const user = fake.users.find((candidate) => String(candidate.id) === accountId);
  if (user) user.is_pro = true;
  return token;
}

describe("signature verification", () => {
  test("accepts a correctly signed payload", () => {
    const verdict = verifyStripeSignature({
      payload: CHECKOUT_COMPLETED,
      header: signedPayload(CHECKOUT_COMPLETED),
      secret: SECRET,
    });
    expect(verdict.ok).toBe(true);
  });

  test("rejects a signature computed over different bytes (tampering)", () => {
    const header = signedPayload(CHECKOUT_COMPLETED);
    const tampered = CHECKOUT_COMPLETED.replace("completed", "comp1eted");
    const verdict = verifyStripeSignature({ payload: tampered, header, secret: SECRET });
    expect(verdict.ok).toBe(false);
  });

  test("rejects the wrong secret", () => {
    const header = signedPayload(CHECKOUT_COMPLETED, "whsec_someone_elses_secret");
    const verdict = verifyStripeSignature({ payload: CHECKOUT_COMPLETED, header, secret: SECRET });
    expect(verdict.ok).toBe(false);
  });

  test("rejects a replay older than the tolerance", () => {
    const stale = Math.floor(Date.now() / 1000) - SIGNATURE_TOLERANCE_SECONDS - 60;
    const verdict = verifyStripeSignature({
      payload: CHECKOUT_COMPLETED,
      header: signedPayload(CHECKOUT_COMPLETED, SECRET, stale),
      secret: SECRET,
    });
    expect(verdict.ok).toBe(false);
  });

  test("rejects a missing header and a header without a v1 signature", () => {
    expect(
      verifyStripeSignature({ payload: CHECKOUT_COMPLETED, header: null, secret: SECRET }).ok,
    ).toBe(false);
    expect(
      verifyStripeSignature({ payload: CHECKOUT_COMPLETED, header: "t=123", secret: SECRET }).ok,
    ).toBe(false);
  });
});

function seededAccount(overrides: Record<string, unknown> = {}): string {
  const row = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "merchant@example.com",
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
    ...overrides,
  };
  fake.users.push(row);
  return String(row.id);
}

/**
 * Record that THIS business sold the given subscription to the seeded account
 * (revocation identity, 2026-11-19): the `purchases` row is the ownership
 * proof the deletion and refund gates read, standing in for the checkout that
 * would have produced it. Fixture setup only — it writes through the
 * production `insertPurchase` and touches no account row.
 */
async function soldSubscription(subscriptionId: string, customerId = "cus_reg_1"): Promise<void> {
  const account = fake.users[0];
  if (!account) throw new Error("seed the account before recording the purchase");
  await insertPurchase(fake.sql, {
    accountId: String(account.id),
    eventId: `evt_sold_${subscriptionId}_${fake.purchases.length}`,
    customerId,
    subscriptionId,
    invoiceId: "",
    productId: "prod_test_pro",
    priceId: "price_test_monthly",
    amountPaid: 1200,
    currency: "usd",
    kind: "first_payment",
    createdSeconds: T0 - 100,
  });
}

describe("applying events", () => {
  test("checkout.session.completed grants the REFERENCE'S account and records the Stripe ids", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    const event = {
      id: "evt_apply_1",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: {
        object: {
          object: "checkout.session",
          mode: "subscription",
          status: "complete",
          payment_status: "paid",
          customer_details: { email: "Merchant@Example.com" },
          customer: "cus_test_123",
          subscription: "sub_test_456",
          amount_total: 1200,
          currency: "usd",
          line_items: { data: [{ price: { id: "price_test_monthly" } }] },
          client_reference_id: token,
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_test_123");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_456");
  });

  test("the coalesce holds: an event without a customer id keeps the stored one", async () => {
    const accountId = seededAccount({
      stripe_customer_id: "cus_previous",
      stripe_subscription_id: "sub_previous",
    });
    const token = await issuedToken(accountId);
    // No mode field (an older payload): the subscription id classifies it.
    const event = {
      id: "evt_apply_2",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: {
        object: {
          status: "complete",
          payment_status: "paid",
          subscription: "sub_new",
          customer_details: { email: "merchant@example.com" },
          amount_total: 1200,
          currency: "usd",
          line_items: { data: [{ price: { id: "price_test_monthly" } }] },
          client_reference_id: token,
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_previous");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_new");
  });

  test("customer.subscription.deleted clears the flag", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_test_123",
      stripe_subscription_id: "sub_test_456",
    });
    await soldSubscription("sub_test_456", "cus_test_123");

    const result = await applyStripeEvent(fake.sql, JSON.parse(SUBSCRIPTION_DELETED_BY_ID));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("customer.subscription.deleted with only a customer id and no email clears the flag", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_test_123",
    });
    await soldSubscription("sub_test_456", "cus_test_123");

    const result = await applyStripeEvent(fake.sql, JSON.parse(SUBSCRIPTION_DELETED_BY_ID));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("customer.subscription.deleted falls back to the subscription id when the customer id matches nobody", async () => {
    seededAccount({ is_pro: true, stripe_subscription_id: "sub_test_456" });
    await soldSubscription("sub_test_456", "cus_test_123");
    const event = {
      type: "customer.subscription.deleted",
      data: { object: { object: "subscription", id: "sub_test_456", customer: "cus_nobody" } },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("customer.subscription.deleted with neither a Stripe id nor an email matches nothing", async () => {
    seededAccount({ is_pro: true });
    const event = {
      type: "customer.subscription.deleted",
      data: { object: { object: "subscription", id: "sub_unknown", customer: "cus_unknown" } },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("an event without any email can still grant — the email is not the account key (D3)", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    const event = {
      id: "evt_noemail",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: {
        object: {
          object: "checkout.session",
          mode: "subscription",
          status: "complete",
          payment_status: "paid",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          amount_total: 1200,
          currency: "usd",
          line_items: { data: [{ price: { id: "price_test_monthly" } }] },
          client_reference_id: token,
        },
      },
    };
    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("unrelated event types are acknowledged without touching accounts", async () => {
    seededAccount();
    const result = await applyStripeEvent(fake.sql, {
      type: "charge.succeeded",
      data: { object: { customer_email: "merchant@example.com" } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});

describe("paid invoices", () => {
  /**
   * invoice.paid / invoice.payment_succeeded are the belt-and-suspenders Pro
   * path: the renewal cycle emits them, and a resent delivery reaches the
   * endpoint even when checkout.session.completed was missed. Under D3 the
   * invoice grants the account its subscription id is STORED on — never an
   * email match, never a provisioning — and only for a proven paid sale:
   * status "paid", amount_paid > 0, currency usd, an allowlisted line price.
   */

  test("invoice.paid matched by the STORED subscription id grants Pro and records the ids", async () => {
    seededAccount({ stripe_subscription_id: "sub_test_456" });
    const event = {
      id: "evt_inv_1",
      type: "invoice.paid",
      created: 1_700_000_000,
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          customer_email: "Merchant@Example.com",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: { data: [{ price: { id: "price_test_monthly" } }] },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_test_123");
    expect(fake.purchases[0]?.kind).toBe("renewal");
  });

  test("extracts current and legacy price ids from invoice lines", async () => {
    const currentPriceId = "price_1UhIQpLthLGuGXfz4Hryk2F9";
    setCopyShelfPricesForTests({
      ...TEST_PRICES,
      [currentPriceId]: { product: "prod_VijuQO63388iyC", amount: 1200, currency: "usd" },
    });

    // The line-item shape in production event evt_1UkN2FLthLGuGXfzXveg5ipi:
    // current Stripe puts the id under pricing.price_details, with no price or
    // price_id at the line's top level.
    const currentLine = {
      id: "il_current_stripe_shape",
      amount: 1200,
      object: "line_item",
      parent: {},
      period: { start: 1_700_000_000, end: 1_700_000_100 },
      invoice: "in_current_stripe_shape",
      pricing: { price_details: { price: currentPriceId } },
      currency: "usd",
      livemode: true,
      quantity: 1,
      subtotal: 1200,
      description: "CopyShelf Pro",
      discountable: false,
    };
    expect(currentLine).not.toHaveProperty("price");
    expect(currentLine).not.toHaveProperty("price_id");

    const cases = [
      { line: currentLine, expectedPriceId: currentPriceId },
      { line: { price: "price_test_monthly" }, expectedPriceId: "price_test_monthly" },
      { line: { price: { id: "price_test_monthly" } }, expectedPriceId: "price_test_monthly" },
      { line: { price_id: "price_test_monthly" }, expectedPriceId: "price_test_monthly" },
    ];

    for (const [index, { line, expectedPriceId }] of cases.entries()) {
      fake = new FakeDb();
      seededAccount({ stripe_subscription_id: "sub_test_456" });
      const result = await applyStripeEvent(fake.sql, {
        id: `evt_inv_price_shape_${String(index)}`,
        type: "invoice.paid",
        created: 1_700_000_000,
        data: {
          object: {
            object: "invoice",
            id: `in_price_shape_${String(index)}`,
            customer: "cus_test_123",
            subscription: "sub_test_456",
            status: "paid",
            amount_paid: 1200,
            currency: "usd",
            lines: { data: [line] },
          },
        },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.applied).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(true);
      expect(fake.purchases).toHaveLength(1);
      expect(fake.purchases[0]?.price_id).toBe(expectedPriceId);
    }
  });

  test("invoice.payment_succeeded is treated the same way (and works with no email at all)", async () => {
    seededAccount({ stripe_subscription_id: "sub_test_456" });
    const event = {
      id: "evt_inv_2",
      type: "invoice.payment_succeeded",
      created: 1_700_000_000,
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: { data: [{ price: { id: "price_test_monthly" } }] },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("an invoice with the subscription only on its line items still matches by the stored id", async () => {
    seededAccount({ stripe_subscription_id: "sub_test_456" });
    const event = {
      id: "evt_inv_3",
      type: "invoice.paid",
      created: 1_700_000_000,
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: {
            data: [
              { subscription: "sub_test_456", price: { id: "price_test_monthly" } },
            ],
          },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases[0]?.stripe_subscription_id).toBe("sub_test_456");
  });

  test("an invoice without any subscription context does nothing (one-off charge)", async () => {
    seededAccount();
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          customer_email: "merchant@example.com",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: { data: [{ price: { id: "price_test_monthly" } }] },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_customer_id).toBeUndefined();
  });

  test("an invoice for a subscription NO account holds is recorded and refused — never provisioned", async () => {
    const event = {
      id: "evt_inv_stranger",
      type: "invoice.paid",
      created: 1_700_000_000,
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_nobody",
          customer_email: "someone@else.org",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: { data: [{ price: { id: "price_test_monthly" } }] },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unmatched_invoice");
    expect(result.applied).toBe(false);
    expect(fake.users).toHaveLength(0); // no account is created from an email
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_inv_stranger")).toBe(true);
  });

  test("an invoice without a customer id keeps the ids already stored on the account", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_previous",
      stripe_subscription_id: "sub_test_456",
    });
    const event = {
      id: "evt_inv_nocustomer",
      type: "invoice.paid",
      created: 1_700_000_000,
      data: {
        object: {
          object: "invoice",
          subscription: "sub_test_456",
          status: "paid",
          amount_paid: 1200,
          currency: "usd",
          lines: { data: [{ price: { id: "price_test_monthly" } }] },
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_previous");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_456");
  });
});

// ---------------------------------------------------------------------------
// Durable event log: idempotency + ordering (the audit's stale-event bug)
// ---------------------------------------------------------------------------

/** A fixed, obviously-fake wall clock: unix seconds. */
const T0 = 1_700_000_000;

type Fixture = Record<string, unknown>;

/** The account the webhook matches, in whatever pre-event state a test needs. */
function proUser(overrides: Fixture = {}): Fixture {
  return {
    id: "00000000-0000-4000-8000-000000000020",
    email: "merchant@example.com",
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * The checkout fixture: a fully-paid, allowlisted, subscription-mode session.
 * `token` is the purchase reference — under D3 every GRANTING checkout carries
 * one (issued against the seeded account by the helpers that need it); an
 * event without one is refused before any other gate sees it.
 */
function checkoutEvent(id: string, created: number | null, object: Fixture = {}, token?: string): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        id: `cs_${id}`,
        customer_details: { email: "merchant@example.com" },
        customer: "cus_reg_1",
        subscription: "sub_reg_1",
        status: "complete",
        payment_status: "paid",
        amount_total: 1200,
        currency: "usd",
        line_items: { data: [{ price: { id: "price_test_monthly" } }] },
        ...(token ? { client_reference_id: token } : {}),
        ...object,
      },
    },
  };
}

function invoiceEvent(id: string, created: number | null, object: Fixture = {}): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "invoice.paid",
    data: {
      object: {
        object: "invoice",
        id: `in_${id}`,
        customer: "cus_reg_1",
        subscription: "sub_reg_1",
        customer_email: "merchant@example.com",
        status: "paid",
        // A real $12 renewal in minor units; the grant requires amount_paid > 0,
        // and the line-item price must be on the allowlist (D3).
        amount_paid: 1200,
        currency: "usd",
        lines: { data: [{ price: { id: "price_test_monthly" }, subscription: "sub_reg_1" }] },
        ...object,
      },
    },
  };
}

function deletionEvent(id: string, created: number | null, object: Fixture = {}): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "customer.subscription.deleted",
    data: {
      object: {
        object: "subscription",
        id: "sub_reg_1",
        customer: "cus_reg_1",
        ...object,
      },
    },
  };
}

describe("checkout payment_status gate (D2: grant only on paid)", () => {
  /**
   * D2 (2026-11-19): the checkout grant requires payment_status === "paid".
   * "no_payment_required" — Stripe's answer when nothing was owed (a 100%-off
   * coupon or a trial) — used to pass the gate and grant Pro for $0. CopyShelf
   * has neither coupons nor trials, so no legitimate checkout reaches that
   * status and refusing it costs no paying customer anything. A refusal
   * happens before any grant or event-log write, so nothing is recorded.
   */

  test("payment_status no_payment_required is refused and grants nothing", async () => {
    fake.users.push(proUser());
    // D3 fixture: the account signed in before paying and holds a reference, so
    // the ONLY gate this delivery can fail is the payment_status one.
    const token = await issuedToken("00000000-0000-4000-8000-000000000020");
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_d2_npr", T0, { payment_status: "no_payment_required" }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(result.note).toBe("unpaid_session");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
    // D3 records refusals (the daily refusal check reads them); the grant
    // itself never happens.
    expect(fake.stripeEvents).toHaveLength(1);
  });

  test("payment_status paid still grants Pro and records the event", async () => {
    fake.users.push(proUser());
    // D3 fixture: the grant rides the account's own purchase reference.
    const token = await issuedToken("00000000-0000-4000-8000-000000000020");
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_d2_paid", T0, {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_reg_1");
    expect(fake.stripeEvents).toHaveLength(1);
  });

  test("an unrecognised payment_status is refused", async () => {
    fake.users.push(proUser());
    const token = await issuedToken("00000000-0000-4000-8000-000000000020");
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_d2_unknown", T0, { payment_status: "processing" }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(result.note).toBe("unpaid_session");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents).toHaveLength(1);
  });
});

describe("invoice amount_paid gate (D2: grant only when money moved)", () => {
  /**
   * D2 (2026-11-19): a paid invoice means Pro only when money actually moved.
   * `amount_paid` is the collected total in integer minor units; a $0 invoice —
   * what a trial or a 100%-off coupon emits, and the likelier $0 route for a
   * subscription than a checkout session — used to pass the status gate and
   * grant Pro for nothing. A missing or unreadable amount fails closed: without
   * it a real renewal cannot be told apart from a zero-value one. A refusal
   * happens before any grant or event-log write, so nothing is recorded.
   */

  test("a $0 invoice grants nothing and records no event", async () => {
    fake.users.push(proUser());
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_d2_zero", T0, { amount_paid: 0 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(result.note).toBe("unpaid_invoice");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
    // D3 records refusals (the daily refusal check reads them); the grant
    // itself never happens.
    expect(fake.stripeEvents).toHaveLength(1);
  });

  test("a missing amount_paid fails closed and grants nothing", async () => {
    fake.users.push(proUser());
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_d2_noamount", T0, { amount_paid: undefined }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(result.note).toBe("unpaid_invoice");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents).toHaveLength(1);
  });

  test("a real $12 renewal invoice still grants Pro and records the event", async () => {
    // D3: the invoice path matches the account by its STORED subscription id.
    fake.users.push(proUser({ stripe_subscription_id: "sub_reg_1" }));
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_d2_real", T0, { amount_paid: 1200 }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_reg_1");
    expect(fake.stripeEvents).toHaveLength(1);
  });
});

describe("durable event log: idempotency and ordering (stale-event regressions)", () => {
  test("the audit repro: replaying the same checkout event after cancellation is a no-op", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(String(accountId));
    await applyStripeEvent(fake.sql, checkoutEvent("evt_audit_check", T0, {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);

    await applyStripeEvent(fake.sql, deletionEvent("evt_audit_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const replay = await applyStripeEvent(fake.sql, checkoutEvent("evt_audit_check", T0, {}, token));
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.applied).toBe(false);
    expect(replay.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an older checkout event with a different id cannot re-grant after cancellation", async () => {
    const accountId = seededAccount();
    // Two references, both issued before the first grant: the stale event is a
    // genuinely different purchase attempt, and the issuer would refuse a new
    // one on a Pro account — this is the pre-issued state it would find.
    const token = await issuedToken(accountId);
    const staleToken = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check_t0", T0, {}, token));
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_older", T0 + 50, {}, staleToken));
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.applied).toBe(false);
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("out-of-order delivery: the deletion is processed before its grant event and Pro is not restored", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_first", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
    // The dead subscription id is cleared with the flag, so it cannot anchor
    // anything later; the customer id stays (a resubscription reuses it).
    expect(fake.users[0]?.stripe_subscription_id).toBeNull();
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_reg_1");

    const late = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_late", T0, {}, token));
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    expect(late.applied).toBe(false);
    expect(late.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a delayed renewal invoice.paid after real deletion is ignored by the ordering guard", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    // The renewal invoice was created before the deletion but arrives after it.
    const renewal = await applyStripeEvent(fake.sql, invoiceEvent("evt_invoice_late", T0 + 90));
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(false);
    expect(renewal.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an event created in the same second as the recorded deletion cannot re-grant (ties fail closed)", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0));

    const tie = await applyStripeEvent(fake.sql, checkoutEvent("evt_tie", T0, {}, token));
    expect(tie.ok).toBe(true);
    if (!tie.ok) return;
    expect(tie.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a checkout with no subscription id grants nothing even through a valid reference", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    // No subscription id (and no mode): nothing anchors renewals or revocations
    // to this grant, so it is refused outright — the unanchorable grant is
    // worse than none (the old tolerance is gone under D3).
    const idless = await applyStripeEvent(
      fake.sql,
      checkoutEvent(
        "evt_idless",
        T0 + 50,
        { mode: "subscription", subscription: "", customer: "" },
        token,
      ),
    );
    expect(idless.ok).toBe(true);
    if (!idless.ok) return;
    expect(idless.note).toBe("one_off_payment");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an older checkout event cannot re-grant after the deletion that ended the subscription", async () => {
    const accountId = seededAccount();
    // Both references issued before the first grant (the issuer refuses a Pro
    // account): the stale event is a genuinely different purchase attempt.
    const token = await issuedToken(accountId);
    const staleToken = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0, {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);
    // 2026-11-19 revocation identity: the deletion is applied through its
    // VERIFIED Stripe ids (the grant recorded the purchase) — the email on
    // the payload stays only as a log anchor, never as the matcher.
    await applyStripeEvent(
      fake.sql,
      deletionEvent("evt_del_no_ids", T0 + 100, {
        customer_email: "merchant@example.com",
      }),
    );
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_older", T0 + 50, {}, staleToken));
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("duplicate deliveries of a grant and of a deletion are no-ops", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_dup", T0, {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);

    const grantAgain = await applyStripeEvent(fake.sql, checkoutEvent("evt_dup", T0, {}, token));
    expect(grantAgain.ok).toBe(true);
    if (!grantAgain.ok) return;
    expect(grantAgain.applied).toBe(false);
    expect(grantAgain.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(true);

    await applyStripeEvent(fake.sql, deletionEvent("evt_del_dup", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
    const deletionAgain = await applyStripeEvent(fake.sql, deletionEvent("evt_del_dup", T0 + 100));
    expect(deletionAgain.ok).toBe(true);
    if (!deletionAgain.ok) return;
    expect(deletionAgain.applied).toBe(false);
    expect(deletionAgain.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("stale grants are recorded, so even their redelivery is an idempotent no-op", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_stale", T0 + 50, {}, token));
    if (!stale.ok) return;
    expect(stale.note).toBe("stale_grant");

    const redelivered = await applyStripeEvent(fake.sql, checkoutEvent("evt_stale", T0 + 50, {}, token));
    expect(redelivered.ok).toBe(true);
    if (!redelivered.ok) return;
    expect(redelivered.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a paid, newer renewal invoice keeps Pro on an active subscription", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0, {}, token));
    const renewal = await applyStripeEvent(fake.sql, invoiceEvent("evt_renewal", T0 + 2_592_000));
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(renewal.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases.filter((row) => row.kind === "renewal")).toHaveLength(1);
  });

  test("cancel_at_period_end keeps Pro until the subscription actually ends", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0, {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);

    const updated = await applyStripeEvent(fake.sql, {
      id: "evt_cape",
      created: T0 + 50,
      type: "customer.subscription.updated",
      data: {
        object: {
          object: "subscription",
          id: "sub_reg_1",
          customer: "cus_reg_1",
          cancel_at_period_end: true,
          status: "active",
        },
      },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(true);

    await applyStripeEvent(fake.sql, deletionEvent("evt_del_period_end", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a late deletion for an older subscription cannot clear a newer resubscription", async () => {
    const accountId = seededAccount();
    // Both references are issued while the account is not yet Pro — after the
    // first grant the issuer refuses (the one-subscription rule lives there).
    const tokenMonthly = await issuedToken(accountId);
    const tokenYearly = await issuedToken(accountId);
    // The account's FIRST subscription existed before the resubscription: the
    // purchases record is what lets the late deletion attribute sub_reg_1.
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_resub", T0 + 200, { subscription: "sub_reg_2" }, tokenYearly),
    );
    expect(fake.users[0]?.is_pro).toBe(true);

    // 2026-11-13 findings-1+3 fix: the late deletion of sub_reg_1 is no longer
    // dropped by the customer-level timing guard — it is applied per
    // subscription (it ends sub_reg_1's own claim), and Pro survives because
    // sub_reg_2 is an active entitlement (the finding-1 preservation rule).
    // The safe outcome is unchanged: the newer resubscription keeps Pro.
    const lateDeletion = await applyStripeEvent(
      fake.sql,
      deletionEvent("evt_old_del", T0 + 100, { id: "sub_reg_1" }),
    );
    expect(lateDeletion.ok).toBe(true);
    if (!lateDeletion.ok) return;
    expect(lateDeletion.applied).toBe(true);
    expect(lateDeletion.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    void tokenMonthly;
  });

  test("a checkout session that did not complete or was not paid grants nothing", async () => {
    const accountId = seededAccount();
    const token = await issuedToken(accountId);
    const unpaid = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_unpaid", T0, { payment_status: "unpaid" }, token),
    );
    expect(unpaid.ok).toBe(true);
    if (!unpaid.ok) return;
    expect(unpaid.applied).toBe(false);
    expect(unpaid.note).toBe("unpaid_session");
    expect(fake.users[0]?.is_pro).toBe(false);

    const expired = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_expired", T0, { status: "expired", payment_status: "paid" }, token),
    );
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    expect(expired.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an invoice that is not marked paid grants nothing", async () => {
    seededAccount();
    const draft = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_draft", T0, { status: "draft", subscription: "sub_reg_1" }),
    );
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.applied).toBe(false);
    expect(draft.note).toBe("unpaid_invoice");
    expect(fake.users[0]?.stripe_customer_id).toBeUndefined();
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// No provisioning under D3: a confirmed payment can never mint an account
// ---------------------------------------------------------------------------

describe("no account is ever created from a webhook (D3: sign-in before paying)", () => {
  test("a paid subscription checkout with NO reference provisions nothing and is recorded", async () => {
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_prov_none", T0));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("missing_purchase_reference");
    expect(result.applied).toBe(false);
    expect(fake.users).toHaveLength(0);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_prov_none")).toBe(true);
  });

  test("a paid subscription checkout whose reference matches nothing provisions nothing", async () => {
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent(
        "evt_prov_foreign",
        T0,
        { client_reference_id: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unknown_purchase_reference");
    expect(fake.users).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// charge.refunded: a full refund ends Pro; a partial one never does
// ---------------------------------------------------------------------------

/**
 * A correctly-shaped charge.refunded event: its object IS the charge, so the
 * buyer's customer id sits in `customer`, the amounts in `amount` /
 * `amount_refunded`, Stripe's own fully-refunded flag in `refunded`, and the
 * receipt address in `billing_details.email`. Real Stripe charge payloads
 * carry no `subscription` field (that link lives on the invoice, which is not
 * part of this payload); when one is present it is honoured as an anchor.
 */
function refundEvent(id: string, created: number | null, object: Fixture = {}): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "charge.refunded",
    data: {
      object: {
        object: "charge",
        id: "ch_reg_1",
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        customer: "cus_reg_1",
        billing_details: { email: "merchant@example.com" },
        ...object,
      },
    },
  };
}

describe("charge.refunded (full refund ends Pro; partial never does)", () => {
  test("a full refund clears Pro by the stored customer id and keeps the Stripe ids", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    // Real charge payloads carry no subscription id — the customer id anchors.
    const result = await applyStripeEvent(fake.sql, refundEvent("evt_refund_full", T0 + 100, { subscription: "" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
    // The subscription survives the refund; a renewal invoice re-grants.
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_reg_1");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_reg_1");
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_full")).toBe(true);
  });

  test("a partial refund is recorded and never revokes", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_partial", T0 + 100, { amount_refunded: 600, refunded: false }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("partial_refund");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_partial")).toBe(true);
  });

  test("a refund with unreadable amounts is recorded and never revokes", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_unparsed", T0 + 100, { amount: "1200", amount_refunded: undefined, refunded: undefined }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("unreadable_refund");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_unparsed")).toBe(true);
  });

  test("a replayed refund event is an idempotent no-op", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    const first = await applyStripeEvent(fake.sql, refundEvent("evt_refund_replay", T0 + 100));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);

    const replay = await applyStripeEvent(fake.sql, refundEvent("evt_refund_replay", T0 + 100));
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.applied).toBe(false);
    expect(replay.note).toBe("duplicate");
    expect(fake.users).toHaveLength(1);
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_refund_replay")).toHaveLength(1);
  });

  test("a different stored subscription id preserves Pro (second entitlement on the account)", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_current",
    });
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_other_sub", T0 + 100, { subscription: "sub_reg_1" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_other_sub")).toBe(true);
  });

  test("an active second grant in the events log preserves Pro", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_2",
    });
    // A second subscription was granted (recorded in the log, no deletion
    // after it) — the refunded charge is the OLD subscription's.
    await applyStripeEvent(fake.sql, checkoutEvent("evt_resub_2", T0 + 200, { subscription: "sub_reg_2" }, token));
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_old_sub", T0 + 300, { subscription: "sub_reg_1" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("a second grant that was itself deleted does not preserve Pro", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_2",
    });
    // The account's FIRST subscription (sub_reg_1) was bought and replaced by
    // sub_reg_2: the purchases record proves the refund's subscription is ours.
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, checkoutEvent("evt_resub_2", T0 + 200, { subscription: "sub_reg_2" }, token));
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_2", T0 + 250, { id: "sub_reg_2" }));
    expect(fake.users[0]?.is_pro).toBe(false);

    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_after_del", T0 + 300, { subscription: "sub_reg_1" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a charge with no customer id falls back to the stored subscription id", async () => {
    seededAccount({ is_pro: true, stripe_subscription_id: "sub_reg_1" });
    await soldSubscription("sub_reg_1");
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_by_sub", T0 + 100, {
        customer: "",
        subscription: "sub_reg_1",
        billing_details: { email: "" },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a charge with no subscription id is revoked through the stored customer id", async () => {
    seededAccount({ is_pro: true, stripe_customer_id: "cus_reg_1" });
    // 2026-11-19 revocation identity: the email-only tier is gone — the
    // charge now carries the VERIFIED customer id both sides store, and the
    // billing email stays only as a log anchor.
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_by_email", T0 + 100, { customer: "cus_reg_1", subscription: "" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("no account for the refunded charge: contained, recorded, nothing revoked", async () => {
    const result = await applyStripeEvent(fake.sql, refundEvent("evt_refund_ghost", T0 + 100));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users).toHaveLength(0);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_ghost")).toBe(true);
  });

  test("an event with no anchors at all is recorded and matches nothing", async () => {
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_anchainless", T0 + 100, {
        customer: "",
        subscription: "",
        billing_details: {},
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(fake.users).toHaveLength(0);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_anchainless")).toBe(true);
  });

  test("refund then subscription.deleted: both orders end with Pro cleared", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, refundEvent("evt_refund_then", T0 + 50));
    expect(fake.users[0]?.is_pro).toBe(false);
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_after_refund", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("subscription.deleted then refund: the refund applies harmlessly", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await soldSubscription("sub_reg_1");
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_first", T0 + 50));
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBeNull();

    const result = await applyStripeEvent(fake.sql, refundEvent("evt_refund_after_del2", T0 + 100));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The customer id survives the deletion, so the refund still matches and
    // re-asserts the cleared flag — the end state is the same either way.
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a later invoice.paid after a full refund legitimately re-grants Pro", async () => {
    seededAccount({
      is_pro: true,
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, refundEvent("evt_refund_renewal", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    // The next renewal is a real payment created strictly after the refund.
    const renewal = await applyStripeEvent(fake.sql, invoiceEvent("evt_invoice_after_refund", T0 + 200));
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(renewal.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("an older checkout grant delivered after a refund cannot re-grant", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, refundEvent("evt_refund_guard", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_check_before_refund", T0 + 50, {}, token),
    );
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.applied).toBe(false);
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a refund older than a newer recorded grant is stale and preserves Pro", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, checkoutEvent("evt_first", T0, {}, token));
    // The customer bought again after the refund was issued; the refund's
    // delivery is late and must not clear the newer purchase.
    await applyStripeEvent(fake.sql, invoiceEvent("evt_rebuy", T0 + 200));
    expect(fake.users[0]?.is_pro).toBe(true);

    const lateRefund = await applyStripeEvent(fake.sql, refundEvent("evt_refund_late", T0 + 100));
    expect(lateRefund.ok).toBe(true);
    if (!lateRefund.ok) return;
    expect(lateRefund.applied).toBe(false);
    expect(lateRefund.note).toBe("stale_refund");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_late")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Multi-subscription refund ambiguity gate (owner-required regressions)
//
// A customer can hold TWO subscriptions on one account (monthly + yearly
// payment links). A real charge.refunded payload names no subscription id, so
// a full refund of ONE of them is ambiguous: revoking Pro on the wrong read
// strips entitlement the surviving subscription still pays for. The gate
// fails safe — record + log, never revoke — and must not over-trigger in the
// normal single-subscription case. (Under D3's issue-time rule this state
// cannot be reached by the upgrade flow alone, but the webhook still handles
// the world as it finds it — legacy buyers, or a manual entitlement change.)
// ---------------------------------------------------------------------------

describe("multi-subscription refund ambiguity gate", () => {
  /** Two active subscriptions granted against the same customer and email. */
  async function grantTwoSubscriptions(): Promise<void> {
    const accountId = seededAccount();
    const monthlyToken = await issuedToken(accountId);
    const yearlyToken = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_grant_monthly", T0, { subscription: "sub_monthly" }, monthlyToken));
    await applyStripeEvent(fake.sql, checkoutEvent("evt_grant_yearly", T0 + 10, { subscription: "sub_yearly" }, yearlyToken));
    expect(fake.users[0]?.is_pro).toBe(true);
  }

  test("AMBIGUOUS refund: two active grants, no subscription id on the payload → recorded, Pro NOT revoked", async () => {
    await grantTwoSubscriptions();

    // Real charge.refunded payloads carry no subscription id.
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_ambiguous", T0 + 100, { subscription: "" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("ambiguous_multi_subscription");
    expect(result.ambiguous?.customerId).toBe("cus_reg_1");
    expect([...(result.ambiguous?.subscriptionIds ?? [])].sort()).toEqual([
      "sub_monthly",
      "sub_yearly",
    ]);
    // Fail-safe: Pro survives the ambiguity.
    expect(fake.users[0]?.is_pro).toBe(true);
    // Recorded (idempotent, replay-safe) with the refund's anchors.
    const recorded = fake.stripeEvents.find((row) => row.event_id === "evt_refund_ambiguous");
    expect(recorded?.type).toBe("charge.refunded");
    expect(recorded?.customer_id).toBe("cus_reg_1");
    expect(recorded?.email).toBe("merchant@example.com");
  });

  test("the gate must not over-trigger: one recorded subscription, id-less full refund still clears Pro", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, checkoutEvent("evt_single_grant", T0, {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);

    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_single", T0 + 100, { subscription: "" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("renewal grants for the SAME subscription do not create ambiguity (distinct subscriptions counted)", async () => {
    const token = await proAccountToken({
      stripe_customer_id: "cus_reg_1",
      stripe_subscription_id: "sub_reg_1",
    });
    await applyStripeEvent(fake.sql, checkoutEvent("evt_first", T0, {}, token));
    // Two renewals of the same subscription: three grant rows, one distinct id.
    await applyStripeEvent(fake.sql, invoiceEvent("evt_renewal_1", T0 + 2_592_000));
    await applyStripeEvent(fake.sql, invoiceEvent("evt_renewal_2", T0 + 5_184_000));

    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_renewed", T0 + 6_000_000, { subscription: "" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a second subscription that was already revoked does not create ambiguity", async () => {
    await grantTwoSubscriptions();
    // The yearly subscription ends. 2026-11-13 finding-1 fix: deleting it no
    // longer revokes the whole account — the monthly is still an active
    // entitlement, so Pro is preserved and only the yearly's claim is retired.
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_yearly", T0 + 50, { id: "sub_yearly" }));
    expect(fake.users[0]?.is_pro).toBe(true);

    // The gate reads the durable log, not the flag: with the yearly grant
    // revoked there, an id-less refund is attributed to the ONE remaining
    // subscription and still clears Pro.
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_after_del", T0 + 100, { subscription: "" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.note).toBeUndefined();
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("after an ambiguous refund, subscription.deleted for one sub still applies (it names its subscription); the other entitlement keeps Pro", async () => {
    await grantTwoSubscriptions();

    const ambiguous = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_amb_then_del", T0 + 100, { subscription: "" }),
    );
    expect(ambiguous.ok).toBe(true);
    if (!ambiguous.ok) return;
    expect(ambiguous.note).toBe("ambiguous_multi_subscription");
    expect(fake.users[0]?.is_pro).toBe(true);

    // The deletion carries its own subscription id, so it is never ambiguous —
    // it applies and ends the monthly's claim (2026-11-13 finding-1 fix: while
    // the yearly subscription is still active, Pro survives it).
    const deletion = await applyStripeEvent(
      fake.sql,
      deletionEvent("evt_del_monthly", T0 + 150, { id: "sub_monthly" }),
    );
    expect(deletion.ok).toBe(true);
    if (!deletion.ok) return;
    expect(deletion.applied).toBe(true);
    expect(deletion.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);

    // And once the surviving subscription ends too, Pro clears.
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_yearly_last", T0 + 200, { id: "sub_yearly" }));
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a replayed ambiguous refund is an idempotent duplicate", async () => {
    await grantTwoSubscriptions();
    const first = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_amb_replay", T0 + 100, { subscription: "" }),
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.note).toBe("ambiguous_multi_subscription");

    const replay = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_amb_replay", T0 + 100, { subscription: "" }),
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.applied).toBe(false);
    expect(replay.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_refund_amb_replay")).toHaveLength(1);
  });
});
