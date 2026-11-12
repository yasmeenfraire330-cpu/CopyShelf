import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  SIGNATURE_TOLERANCE_SECONDS,
  applyStripeEvent,
  verifyStripeSignature,
} from "../stripe-webhook";

/**
 * Stripe webhook tests: signature verification and the is_pro flag it flips.
 *
 * The secret here is a throwaway test value — real secrets only ever live in
 * STRIPE_WEBHOOK_SECRET on the server. No network, no real Stripe event.
 *
 * Matching coverage: checkout.session.completed matches by email and records
 * the Stripe ids; invoice.paid / invoice.payment_succeeded do the same for
 * subscription invoices only (no subscription context → no action);
 * customer.subscription.deleted matches by the stored ids first (real deletion
 * events carry no email) and falls back to email.
 */

const SECRET = "whsec_test_secret_not_a_real_one";

function signedPayload(payload: string, secret: string = SECRET, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${String(t)}.${payload}`).digest("hex");
  return `t=${String(t)},v1=${signature}`;
}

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
});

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

describe("applying events", () => {
  test("checkout.session.completed flags the paying account as Pro and records the Stripe ids", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000001",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });

    const result = await applyStripeEvent(fake.sql, JSON.parse(CHECKOUT_COMPLETED));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_test_123");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_456");
  });

  test("checkout.session.completed without ids on the event keeps the ids already stored", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000005",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      stripe_customer_id: "cus_previous",
      stripe_subscription_id: "sub_previous",
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "checkout.session.completed",
      data: { object: { customer_details: { email: "merchant@example.com" } } },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_previous");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_previous");
  });

  test("customer.subscription.deleted clears the flag", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000002",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: true,
      created_at: new Date().toISOString(),
    });

    const result = await applyStripeEvent(fake.sql, JSON.parse(SUBSCRIPTION_DELETED));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("customer.subscription.deleted with only a customer id and no email clears the flag", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000006",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: true,
      stripe_customer_id: "cus_test_123",
      created_at: new Date().toISOString(),
    });

    const result = await applyStripeEvent(fake.sql, JSON.parse(SUBSCRIPTION_DELETED_BY_ID));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("customer.subscription.deleted falls back to the subscription id when the customer id matches nobody", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000007",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: true,
      stripe_subscription_id: "sub_test_456",
      created_at: new Date().toISOString(),
    });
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
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000008",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: true,
      created_at: new Date().toISOString(),
    });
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

  test("an email that has no account matches nothing and changes nothing", async () => {
    const result = await applyStripeEvent(fake.sql, JSON.parse(CHECKOUT_COMPLETED));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(0);
    expect(fake.users).toHaveLength(0);
  });

  test("an event without a usable email is acknowledged but matches nothing", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000003",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "checkout.session.completed",
      data: { object: { customer_details: { email: null } } },
    };
    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("unrelated event types are acknowledged without touching accounts", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000004",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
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
   * endpoint even when checkout.session.completed was never subscribed to.
   * Only invoices that belong to a subscription mean Pro; matching rules are
   * the checkout ones (email first, ids recorded, no accounts created).
   */

  test("invoice.paid with a subscription and a billing email flags Pro and records the ids", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000010",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    // Deliberately mixed-case: invoice matching must be case-insensitive too.
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          customer_email: "Merchant@Example.com",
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

  test("invoice.payment_succeeded is treated the same way (customer_details email variant)", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000011",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.payment_succeeded",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          customer_details: { email: "merchant@example.com" },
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

  test("an invoice with the subscription only on its line items and the email in line metadata still matches", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000012",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          lines: {
            data: [
              {
                subscription: "sub_test_456",
                metadata: { email: "merchant@example.com" },
              },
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
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_456");
  });

  test("an invoice without any subscription context does nothing (one-off charge)", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000013",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          customer_email: "merchant@example.com",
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

  test("an invoice whose email matches no account is acknowledged and changes nothing", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000014",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          customer_email: "someone@else.org",
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_customer_id).toBeUndefined();
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
  });

  test("an invoice with a subscription but no usable email matches nothing", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000015",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.paid",
      data: {
        object: { object: "invoice", customer: "cus_test_123", subscription: "sub_test_456" },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an invoice without a customer id keeps the ids already stored on the account", async () => {
    fake.users.push({
      id: "00000000-0000-4000-8000-000000000016",
      email: "merchant@example.com",
      password_hash: "hash",
      is_pro: true,
      stripe_customer_id: "cus_previous",
      stripe_subscription_id: "sub_previous",
      created_at: new Date().toISOString(),
    });
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          subscription: "sub_renewal",
          customer_email: "merchant@example.com",
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_previous");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_renewal");
  });
});
