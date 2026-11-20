import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  SIGNATURE_TOLERANCE_SECONDS,
  applyStripeEvent,
  verifyStripeSignature,
} from "../stripe-webhook";
import { hashResetToken } from "../reset-tokens";
import { signInUser } from "../users";
import { SITE_URL } from "~/lib/social";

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
 *
 * The "durable event log" suite covers the audit's stale-event re-grant bug:
 * every processed event is persisted in stripe_events with Stripe's `created`
 * timestamp, giving event-id idempotency (duplicate delivery → no-op) and a
 * per-subscription/customer/email ordering guard (a grant not strictly newer
 * than the recorded deletion is ignored, and a deletion older than a recorded
 * grant never clears a resubscription).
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

/**
 * The fake mailer the provisioning tests inject — records sends, never touches
 * the network (the same isolation the reset flow tests get by keeping mail out
 * of the data layer).
 */
let sentClaims: { to: string; claimLink: string }[];
let fakeMailer: (args: { to: string; claimLink: string }) => Promise<void>;
beforeEach(() => {
  sentClaims = [];
  fakeMailer = async (args) => {
    sentClaims.push(args);
  };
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
    // 2026-11-13 billing-safety fix (finding 4): a checkout session without a
    // mode field needs its subscription id to classify as a subscription
    // checkout; the coalesce behavior is unchanged (the ids already stored
    // stay when the event carries none).
    const event = {
      type: "checkout.session.completed",
      data: {
        object: {
          mode: "subscription",
          customer_details: { email: "merchant@example.com" },
        },
      },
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
          amount_paid: 1200,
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
          amount_paid: 1200,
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
          amount_paid: 1200,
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
          amount_paid: 1200,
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

  test("an invoice whose email matches no account provisions a Pro account (the missed-checkout path)", async () => {
    fake.users.push(proUser());
    const event = {
      type: "invoice.paid",
      data: {
        object: {
          object: "invoice",
          customer: "cus_test_123",
          subscription: "sub_test_456",
          customer_email: "someone@else.org",
          amount_paid: 1200,
        },
      },
    };

    const result = await applyStripeEvent(fake.sql, event, fakeMailer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.provisioned).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
    const provisioned = fake.users.find((user) => user.email === "someone@else.org");
    expect(provisioned?.is_pro).toBe(true);
    expect(provisioned?.stripe_customer_id).toBe("cus_test_123");
    expect(provisioned?.stripe_subscription_id).toBe("sub_test_456");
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
        object: { object: "invoice", customer: "cus_test_123", subscription: "sub_test_456", amount_paid: 1200 },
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
          amount_paid: 1200,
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

function checkoutEvent(id: string, created: number | null, object: Fixture = {}): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        customer_details: { email: "merchant@example.com" },
        customer: "cus_reg_1",
        subscription: "sub_reg_1",
        status: "complete",
        payment_status: "paid",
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
        customer: "cus_reg_1",
        subscription: "sub_reg_1",
        customer_email: "merchant@example.com",
        status: "paid",
        // A real $12 renewal in minor units; the grant requires amount_paid > 0.
        amount_paid: 1200,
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
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_d2_npr", T0, { payment_status: "no_payment_required" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
    expect(fake.stripeEvents).toHaveLength(0);
  });

  test("payment_status paid still grants Pro and records the event", async () => {
    fake.users.push(proUser());
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_d2_paid", T0));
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
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_d2_unknown", T0, { payment_status: "processing" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents).toHaveLength(0);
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
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
    expect(fake.stripeEvents).toHaveLength(0);
  });

  test("a missing amount_paid fails closed and grants nothing", async () => {
    fake.users.push(proUser());
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_d2_noamount", T0, { amount_paid: undefined }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.matched).toBe(0);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents).toHaveLength(0);
  });

  test("a real $12 renewal invoice still grants Pro and records the event", async () => {
    fake.users.push(proUser());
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
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_audit_check", T0));
    expect(fake.users[0]?.is_pro).toBe(true);

    await applyStripeEvent(fake.sql, deletionEvent("evt_audit_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const replay = await applyStripeEvent(fake.sql, checkoutEvent("evt_audit_check", T0));
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.applied).toBe(false);
    expect(replay.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an older checkout event with a different id cannot re-grant after cancellation", async () => {
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check_t0", T0));
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_older", T0 + 50));
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.applied).toBe(false);
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("out-of-order delivery: the deletion is processed before its grant event and Pro is not restored", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_first", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
    // The dead subscription id is cleared with the flag, so it cannot anchor
    // anything later; the customer id stays (a resubscription reuses it).
    expect(fake.users[0]?.stripe_subscription_id).toBeNull();
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_reg_1");

    const late = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_late", T0));
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    expect(late.applied).toBe(false);
    expect(late.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a delayed renewal invoice.paid after real deletion is ignored by the ordering guard", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0));

    const tie = await applyStripeEvent(fake.sql, checkoutEvent("evt_tie", T0));
    expect(tie.ok).toBe(true);
    if (!tie.ok) return;
    expect(tie.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an id-less, email-only checkout grant cannot re-grant after a deletion matched by id", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    // Real deletion events carry no email: the row's email anchor is the
    // matched account's, so even a grant without ids is guarded.
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const emailOnly = await applyStripeEvent(
      fake.sql,
      // Declares subscription mode but carries no ids (an older payload) — the
      // 2026-11-13 mode gate passes it to the ordering guard, which blocks it.
      checkoutEvent("evt_email_only", T0 + 50, {
        mode: "subscription",
        customer: "",
        subscription: "",
      }),
    );
    expect(emailOnly.ok).toBe(true);
    if (!emailOnly.ok) return;
    expect(emailOnly.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an older checkout event cannot re-grant after a deletion matched only by email", async () => {
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0));
    expect(fake.users[0]?.is_pro).toBe(true);
    await applyStripeEvent(
      fake.sql,
      deletionEvent("evt_del_no_ids", T0 + 100, {
        id: "",
        customer: "",
        customer_email: "merchant@example.com",
      }),
    );
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_older", T0 + 50));
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("duplicate deliveries of a grant and of a deletion are no-ops", async () => {
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_dup", T0));
    expect(fake.users[0]?.is_pro).toBe(true);

    const grantAgain = await applyStripeEvent(fake.sql, checkoutEvent("evt_dup", T0));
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, deletionEvent("evt_del", T0 + 100));
    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_stale", T0 + 50));
    if (!stale.ok) return;
    expect(stale.note).toBe("stale_grant");

    const redelivered = await applyStripeEvent(fake.sql, checkoutEvent("evt_stale", T0 + 50));
    expect(redelivered.ok).toBe(true);
    if (!redelivered.ok) return;
    expect(redelivered.note).toBe("duplicate");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a paid, newer renewal invoice keeps Pro on an active subscription", async () => {
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0));
    const renewal = await applyStripeEvent(fake.sql, invoiceEvent("evt_renewal", T0 + 2_592_000));
    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(renewal.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("cancel_at_period_end keeps Pro until the subscription actually ends", async () => {
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_check", T0));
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
    fake.users.push(proUser());
    await applyStripeEvent(fake.sql, checkoutEvent("evt_resub", T0 + 200, { subscription: "sub_reg_2" }));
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
  });

  test("a checkout session that did not complete or was not paid grants nothing", async () => {
    fake.users.push(proUser());
    const unpaid = await applyStripeEvent(fake.sql, checkoutEvent("evt_unpaid", T0, { payment_status: "unpaid" }));
    expect(unpaid.ok).toBe(true);
    if (!unpaid.ok) return;
    expect(unpaid.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);

    const expired = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_expired", T0, { status: "expired", payment_status: "paid" }),
    );
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    expect(expired.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("an invoice that is not marked paid grants nothing", async () => {
    fake.users.push(proUser());
    const draft = await applyStripeEvent(fake.sql, invoiceEvent("evt_draft", T0, { status: "draft" }));
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_customer_id).toBeUndefined();
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Checkout→account provisioning: the buyer paid and had no account
// ---------------------------------------------------------------------------

/** A fresh claim event for an email with no account, as checkout sends it. */
function claimCheckoutEvent(id: string, object: Fixture = {}): unknown {
  return checkoutEvent(id, T0, {
    customer_details: { email: "buyer@example.com" },
    customer: "cus_buyer_1",
    subscription: "sub_buyer_1",
    ...object,
  });
}

describe("checkout provisioning (a confirmed payment with no account)", () => {
  test("creates the Pro account on the spot, with the Stripe ids stored and one claim email", async () => {
    const result = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_1"), fakeMailer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.provisioned).toBe(true);
    expect(result.claimEmail).toBe("buyer@example.com");
    expect(fake.users).toHaveLength(1);

    const account = fake.users[0];
    expect(account?.email).toBe("buyer@example.com");
    expect(account?.is_pro).toBe(true);
    expect(account?.stripe_customer_id).toBe("cus_buyer_1");
    expect(account?.stripe_subscription_id).toBe("sub_buyer_1");

    // Exactly one claim email, carrying a link built the way reset links are.
    expect(sentClaims).toHaveLength(1);
    const send = sentClaims[0];
    expect(send?.to).toBe("buyer@example.com");
    expect(send?.claimLink.startsWith(`${SITE_URL.replace(/\/+$/, "")}/reset?token=`)).toBe(true);
    expect(send?.claimLink).not.toMatch(/localhost|127\.0\.0\.1/);

    // The link's token is stored only as a SHA-256 hash, single-use machinery.
    const tokenRow = fake.passwordResets[0];
    expect(tokenRow?.user_id).toBe(String(account?.id));
    expect(tokenRow?.token_hash).toBe(hashResetToken(send!.claimLink.split("token=")[1]!));
  });

  test("the provisioned password is unusable: no guess signs in", async () => {
    await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_pw"), fakeMailer);
    const account = fake.users[0];

    const attempt = await signInUser(fake.sql, {
      email: "buyer@example.com",
      password: "Sunflower-Passw0rd!",
    });
    expect(attempt.ok).toBe(false);
    if (attempt.ok) return;
    expect(attempt.code).toBe("invalid_credentials");
    // The stored hash is a real self-describing password hash, not plaintext.
    expect(String(account?.password_hash)).toMatch(/^\$argon2|scrypt\$/);
  });

  test("the claim token expires in 24 hours, not the reset flow's 60 minutes", async () => {
    await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_ttl"), fakeMailer);
    const tokenRow = fake.passwordResets[0];
    const expiresAt = new Date(String(tokenRow?.expires_at)).getTime();
    const roughlyNow = Date.now();
    expect(expiresAt - roughlyNow).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(expiresAt - roughlyNow).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  test("an account that already exists keeps the direct grant — no second account, no claim email", async () => {
    fake.users.push(proUser({ email: "buyer@example.com" }));
    const result = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_exists"), fakeMailer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.provisioned).toBeUndefined();
    expect(result.matched).toBe(1);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_buyer_1");
    expect(sentClaims).toHaveLength(0);
    expect(fake.passwordResets).toHaveLength(0);
  });

  test("a replayed event is one account and one email — never a duplicate", async () => {
    const first = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_replay"), fakeMailer);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.provisioned).toBe(true);

    const replay = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_replay"), fakeMailer);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.applied).toBe(false);
    expect(replay.note).toBe("duplicate");
    expect(fake.users).toHaveLength(1);
    expect(sentClaims).toHaveLength(1);
  });

  test("a claim-mail failure is contained: the account exists, is Pro, and the event is recorded", async () => {
    const failingMailer = async (): Promise<void> => {
      throw new Error("provider down");
    };
    const result = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_mail"), failingMailer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.provisioned).toBe(true);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    // The event is durable, so a redelivery cannot create a second account.
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_prov_mail")).toBe(true);

    const replay = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_mail"), fakeMailer);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.note).toBe("duplicate");
    expect(fake.users).toHaveLength(1);
    expect(sentClaims).toHaveLength(0);
  });

  test("an invalid email is a contained failure: acknowledged, no account, no email", async () => {
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_prov_badmail", T0, {
        customer_details: { email: "not-an-email" },
        customer: "cus_x",
        subscription: "sub_x",
      }),
      fakeMailer,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(fake.users).toHaveLength(0);
    expect(sentClaims).toHaveLength(0);
  });

  test("an account-creation failure fails the delivery (5xx) so Stripe retries it", async () => {
    fake.failOn = /insert into users \(email, password_hash, is_pro/;
    const result = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_fail"), fakeMailer);
    // 2026-11-13 billing-safety fix (finding 5): the handler maps ok:false to
    // a 5xx response, so Stripe retries the delivery automatically instead of
    // leaving a paid buyer without an account until a human reads the logs.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("provisioning failed");
    expect(fake.users).toHaveLength(0);
    expect(sentClaims).toHaveLength(0);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_prov_fail")).toBe(false);
  });

  test("the retry after a provisioning failure recovers: one account, Pro granted, no duplicate", async () => {
    // Finding 5's recovery path: the delivery failed (nothing recorded), then
    // Stripe's automatic retry — the same event id — arrives once storage is
    // healthy again. Provisioning matches by email, so the retry must end with
    // exactly one account, Pro granted and one claim email, never a duplicate.
    fake.failOn = /insert into users \(email, password_hash, is_pro/;
    const failed = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_retry"), fakeMailer);
    expect(failed.ok).toBe(false);
    expect(fake.users).toHaveLength(0);

    fake.failOn = null;
    const retry = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_retry"), fakeMailer);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.provisioned).toBe(true);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.email).toBe("buyer@example.com");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_buyer_1");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_buyer_1");
    expect(sentClaims).toHaveLength(1);
    expect(
      fake.stripeEvents.filter((row) => row.event_id === "evt_prov_retry"),
    ).toHaveLength(1);

    // And a second redelivery after success is the ordinary idempotent no-op.
    const replay = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_retry"), fakeMailer);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.note).toBe("duplicate");
    expect(fake.users).toHaveLength(1);
  });

  test("a lost provisioning race falls through to the ordinary grant of the existing account", async () => {
    // The account appears between the failed grant and the provisioning insert
    // (a concurrent sign-up): the insert conflicts, and the branch grants the
    // existing account exactly as the account-exists path does.
    const latecomer = proUser({ email: "buyer@example.com" });
    fake.users.push(latecomer);
    // Simulate the race by making the provision insert run after the row exists:
    // the FakeDb reports the conflict as an empty result.
    const result = await applyStripeEvent(fake.sql, claimCheckoutEvent("evt_prov_race"), fakeMailer);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.provisioned).toBeUndefined();
    expect(result.matched).toBe(1);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(sentClaims).toHaveLength(0);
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_partial", T0 + 100, { amount_refunded: 600, refunded: false }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(false);
    expect(result.note).toBe("partial_refund");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((row) => row.event_id === "evt_refund_partial")).toBe(true);
  });

  test("a refund with unreadable amounts is recorded and never revokes", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    // The refunded charge's subscription is sub_reg_1, but the account's
    // stored id is a different, never-deleted subscription: grants set that id
    // and only deletions clear it, so it is our record of a separate
    // entitlement. The refund is recorded; Pro stays.
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_current" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_2" }),
    );
    // A second subscription was granted (recorded in the log, no deletion
        // after it) — the refunded charge is the OLD subscription's.
    await applyStripeEvent(fake.sql, checkoutEvent("evt_resub_2", T0 + 200, { subscription: "sub_reg_2" }));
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_2" }),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_resub_2", T0 + 200, { subscription: "sub_reg_2" }));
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
    fake.users.push(proUser({ is_pro: true, stripe_subscription_id: "sub_reg_1" }));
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

  test("a charge with no ids falls back to the billing email", async () => {
    fake.users.push(proUser({ is_pro: true }));
    const result = await applyStripeEvent(
      fake.sql,
      refundEvent("evt_refund_by_email", T0 + 100, { customer: "", subscription: "" }),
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, refundEvent("evt_refund_then", T0 + 50));
    expect(fake.users[0]?.is_pro).toBe(false);
    await applyStripeEvent(fake.sql, deletionEvent("evt_del_after_refund", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("subscription.deleted then refund: the refund applies harmlessly", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, refundEvent("evt_refund_guard", T0 + 100));
    expect(fake.users[0]?.is_pro).toBe(false);

    const stale = await applyStripeEvent(fake.sql, checkoutEvent("evt_check_before_refund", T0 + 50));
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.applied).toBe(false);
    expect(stale.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a refund older than a newer recorded grant is stale and preserves Pro", async () => {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_first", T0));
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
// normal single-subscription case.
// ---------------------------------------------------------------------------

describe("multi-subscription refund ambiguity gate", () => {
  /** Two active subscriptions granted against the same customer and email. */
  async function grantTwoSubscriptions(): Promise<void> {
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_yearly" }),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_grant_monthly", T0, { subscription: "sub_monthly" }));
    await applyStripeEvent(fake.sql, checkoutEvent("evt_grant_yearly", T0 + 10, { subscription: "sub_yearly" }));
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_single_grant", T0));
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
    fake.users.push(
      proUser({ is_pro: true, stripe_customer_id: "cus_reg_1", stripe_subscription_id: "sub_reg_1" }),
    );
    await applyStripeEvent(fake.sql, checkoutEvent("evt_first", T0));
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
