import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * Billing-safety audit probes — 2026-11-13 (owner-commissioned audit), now
 * flipped to the corrected behavior by the 2026-11-13 billing-safety fix
 * (branch fix/billing-safety-2026-11-13).
 *
 * These tests PROBE the subscription lifecycle with the same fake-event harness
 * the webhook suite uses. The audit originally pinned CURRENT behavior here,
 * including the five defects it flagged (AUDIT FINDING); after the owner
 * approved all five findings, those probes were flipped to assert the FIXED
 * behavior and end green. Where a probe's outcome changed, the comment says so
 * explicitly (FIXED). The audit report and billing-fixes-report are the specs.
 *
 * Scenario family (per the audit brief):
 *   - duplicate checkout / invoice deliveries
 *   - two subscriptions on one customer (monthly then yearly) and the
 *     monthly+yearly overlap's grant/deletion/refund behavior
 *   - replayed / out-of-order deliveries
 *   - refund paths (named subscription id, id-less, partial)
 *   - renewal invoice after a recorded cancellation
 *   - deleted-event revocation while a newer grant exists
 */

const EMAIL = "merchant@example.com";

const MONTHLY: AllowlistedPrice = { product: "prod_test_pro", amount: 1200, currency: "usd" };
const YEARLY: AllowlistedPrice = { product: "prod_test_pro", amount: 12000, currency: "usd" };
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: MONTHLY,
  price_test_yearly: YEARLY,
};

let fake: FakeDb;
/**
 * D3 fixture: references issued up-front, while the account is still not Pro
 * (the issuer refuses a Pro account). Every granting checkout below consumes
 * the next one in order; the yearly checkout (sub_y) carries the yearly price.
 */
let refTokens: string[];
let nextRef = 0;

beforeEach(() => {
  fake = new FakeDb();
  setCopyShelfPricesForTests(TEST_PRICES);
  fake.users.push({
    id: "00000000-0000-4000-8000-000000000001",
    email: EMAIL,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
  refTokens = [];
  nextRef = 0;
});
afterEach(() => {
  setCopyShelfPricesForTests(null);
});

/** The next fixture reference, in issue order. */
function reference(): string {
  const token = refTokens[nextRef];
  nextRef += 1;
  if (!token) throw new Error("fixture ran out of purchase references");
  return token;
}

beforeEach(async () => {
  const account = fake.users[0]!;
  for (let i = 0; i < 3; i += 1) {
    const issued = await issuePurchaseReference(fake.sql, String(account.id));
    if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
    refTokens.push(issued.token);
  }
});

/** Stripe `created` timestamps (unix seconds), spaced to be unambiguous. */
const T1 = 1_700_000_000; // monthly checkout
const T2 = T1 + 3_600; // yearly checkout (an hour later)
const T3 = T2 + 3_600; // a deletion at period end
const T4 = T2 + 40_000_000; // a renewal invoice (~13 months later)

function checkout(args: {
  eventId: string;
  created: number;
  customerId: string;
  subscriptionId: string;
}): Record<string, unknown> {
  // sub_y is the yearly purchase in these fixtures; everything else is monthly.
  const yearly = args.subscriptionId === "sub_y";
  return {
    id: args.eventId,
    type: "checkout.session.completed",
    created: args.created,
    data: {
      object: {
        object: "checkout.session",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: EMAIL },
        customer: args.customerId,
        subscription: args.subscriptionId,
        amount_total: yearly ? YEARLY.amount : MONTHLY.amount,
        currency: "usd",
        line_items: { data: [{ price: { id: yearly ? "price_test_yearly" : "price_test_monthly" } }] },
        client_reference_id: reference(),
      },
    },
  };
}

function invoice(args: {
  eventId: string;
  created: number;
  customerId: string;
  subscriptionId: string;
}): Record<string, unknown> {
  return {
    id: args.eventId,
    type: "invoice.paid",
    created: args.created,
    data: {
      object: {
        object: "invoice",
        status: "paid",
        customer: args.customerId,
        subscription: args.subscriptionId,
        customer_email: EMAIL,
        amount_paid: MONTHLY.amount,
        currency: "usd",
        lines: { data: [{ price: { id: "price_test_monthly" } }] },
      },
    },
  };
}

function deletion(args: {
  eventId: string;
  created: number;
  customerId: string;
  subscriptionId: string;
}): Record<string, unknown> {
  return {
    id: args.eventId,
    type: "customer.subscription.deleted",
    created: args.created,
    data: {
      object: {
        object: "subscription",
        id: args.subscriptionId,
        customer: args.customerId,
      },
    },
  };
}

function refund(args: {
  eventId: string;
  created: number;
  customerId: string;
  subscriptionId?: string;
}): Record<string, unknown> {
  return {
    id: args.eventId,
    type: "charge.refunded",
    created: args.created,
    data: {
      object: {
        object: "charge",
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        customer: args.customerId,
        ...(args.subscriptionId ? { subscription: args.subscriptionId } : {}),
        billing_details: { email: EMAIL },
      },
    },
  };
}

/** The monthly-then-yearly overlap: one account, two live subscriptions. */
async function seedMonthlyThenYearly(): Promise<{ monthly: StripeOutcome; yearly: StripeOutcome }> {
  const monthly = (await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_monthly",
    created: T1,
    customerId: "cus_C",
    subscriptionId: "sub_m",
  }))) as StripeOutcome;
  const yearly = (await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_yearly",
    created: T2,
    customerId: "cus_C",
    subscriptionId: "sub_y",
  }))) as StripeOutcome;
  return { monthly, yearly };
}

/** The subset of StripeEventResult the probes assert on. */
type StripeOutcome = {
  ok: boolean;
  applied: boolean;
  note?: string;
};

describe("audit probes: duplicate deliveries (safe paths re-verified)", () => {
  test("a redelivered checkout.session.completed is a no-op; the invoice for the same purchase adds no second grant", async () => {
    const first = await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_1",
      created: T1,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    const replay = await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_1",
      created: T1,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    const invoiceSamePurchase = await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_1",
      created: T1 + 60,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(first.ok).toBe(true);
    if (!first.ok || !replay.ok || !invoiceSamePurchase.ok) return;
    expect(first.applied).toBe(true);
    expect(replay.note).toBe("duplicate");
    expect(invoiceSamePurchase.applied).toBe(true); // belt-and-suspenders re-grant, same account
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_m");
  });
});

describe("audit probes: monthly + yearly overlap (audit finding A1)", () => {
  test("two checkouts on one email: one account, single boolean entitlement, newest subscription id wins — and the second checkout is flagged", async () => {
    const { monthly, yearly } = await seedMonthlyThenYearly();

    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    // FIXED (2026-11-13 finding 2): the single boolean stands and the newest
    // subscription id is stored; the SECOND checkout on the account is
    // detected and flagged (the charge already happened on Stripe's side — the
    // flag is the loud log that drives the dashboard-refund recovery path).
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
    expect(monthly.note).toBeUndefined();
    expect(yearly.note).toBe("duplicate_subscription_grant");
  });

  test("FIXED (A1): deleting the OLDER subscription preserves Pro while the yearly subscription is still active", async () => {
    await seedMonthlyThenYearly();
    expect(fake.users[0]?.is_pro).toBe(true);

    // The customer cancels the MONTHLY subscription from the Stripe portal.
    const result = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m",
      created: T3,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // FIXED (2026-11-13 finding 1): Pro is no longer revoked wholesale — the
    // yearly subscription is still an active entitlement, so only the
    // monthly's claim ends. The stored id keeps pointing at the subscription
    // the customer still pays for.
    expect(result.applied).toBe(true);
    expect(result.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });

  test("FIXED (A1): after that deletion there is no stranded-payer window — Pro never dropped", async () => {
    await seedMonthlyThenYearly();
    await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m",
      created: T3,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    // FIXED (2026-11-13 finding 1): the customer's yearly Pro survives the
    // monthly's cancellation continuously — the audit's up-to-~12-month
    // lockout cannot happen. The yearly renewal simply keeps re-granting.
    expect(fake.users[0]?.is_pro).toBe(true);

    const renewal = await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_y_renewal",
      created: T4,
      customerId: "cus_C",
      subscriptionId: "sub_y",
    }));

    expect(renewal.ok).toBe(true);
    if (!renewal.ok) return;
    expect(renewal.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("FIXED (A1, reverse direction): deleting the NEWER subscription preserves Pro via the monthly and retires the dead stored id", async () => {
    await seedMonthlyThenYearly();
    expect(fake.users[0]?.is_pro).toBe(true);

    const result = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_y",
      created: T3,
      customerId: "cus_C",
      subscriptionId: "sub_y",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // FIXED (2026-11-13 finding 1): the monthly is still active, so Pro
    // survives; the stored id DID point at the deleted subscription, so it is
    // retired (the dead id cannot anchor later events), and the next monthly
    // renewal re-anchors it.
    expect(result.applied).toBe(true);
    expect(result.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe(null);

    const monthlyRenewal = await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_m_renewal",
      created: T4,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    expect(monthlyRenewal.ok).toBe(true);
    if (!monthlyRenewal.ok) return;
    expect(monthlyRenewal.applied).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_m");
  });

  test("FIXED (A3): a monthly cancellation is judged by its recorded cancellation time, not delivery timing — a late-delivered cancellation applies and preserves the surviving yearly Pro", async () => {
    // FIXED (2026-11-13 finding 3): under the customer-level ordering guard the
    // outcome of THIS EXACT event depended on delivery luck (dropped as
    // "stale" when delivered after the yearly grant, applied when delivered
    // before it). Now the deletion of sub_m is judged against sub_m's own
    // grants: it applies in either order, ends sub_m's claim, and the
    // finding-1 rule preserves Pro through the still-active yearly.
    await seedMonthlyThenYearly();
    const lateButOlder = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m_late",
      created: T1 + 1_800, // between the two grants, delivered after both
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(lateButOlder.ok).toBe(true);
    if (!lateButOlder.ok) return;
    expect(lateButOlder.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true); // preserved by the rule, not by timing luck
    // The log now records sub_m as ended either way, so later decisions see
    // one active subscription (the yearly).
  });
});

describe("audit probes: refund paths under the overlap (contrast with the deletion side)", () => {
  test("SAFE: an id-less full refund on a two-subscription customer hits the ambiguity gate and revokes nothing", async () => {
    await seedMonthlyThenYearly();
    const result = await applyStripeEvent(fake.sql, refund({
      eventId: "evt_ref_amb",
      created: T3,
      customerId: "cus_C",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("ambiguous_multi_subscription");
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("SAFE: a refund that NAMES the monthly subscription preserves the active yearly entitlement", async () => {
    await seedMonthlyThenYearly();
    const result = await applyStripeEvent(fake.sql, refund({
      eventId: "evt_ref_named",
      created: T3,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("SAFE: a partial refund never revokes", async () => {
    await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_1",
      created: T1,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    const partial = {
      id: "evt_ref_partial",
      type: "charge.refunded",
      created: T3,
      data: {
        object: {
          object: "charge",
          amount: 1200,
          amount_refunded: 400,
          refunded: false,
          customer: "cus_C",
          billing_details: { email: EMAIL },
        },
      },
    };
    const result = await applyStripeEvent(fake.sql, partial);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("partial_refund");
    expect(fake.users[0]?.is_pro).toBe(true);
  });
});

describe("audit probes: renewal vs cancellation ordering (safe paths re-verified)", () => {
  test("a renewal invoice older than the recorded cancellation cannot re-grant", async () => {
    await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_1",
      created: T1,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_1",
      created: T2,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    expect(fake.users[0]?.is_pro).toBe(false);

    const lateRenewal = await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_late",
      created: T1 + 60, // created before the deletion, delivered after it
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(lateRenewal.ok).toBe(true);
    if (!lateRenewal.ok) return;
    expect(lateRenewal.note).toBe("stale_grant");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a deletion older than a newer resubscription grant cannot clear the new grant", async () => {
    await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_1",
      created: T1,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_1",
      created: T1 + 60,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_2",
      created: T2, // resubscription after the cancellation
      customerId: "cus_C",
      subscriptionId: "sub_y",
    }));
    expect(fake.users[0]?.is_pro).toBe(true);

    const lateDeletion = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_1_redelivery_with_new_id",
      created: T1 + 60,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(lateDeletion.ok).toBe(true);
    if (!lateDeletion.ok) return;
    // FIXED (2026-11-13 findings 1+3): the safe outcome is unchanged — the new
    // grant survives — but the mechanism is now per-subscription attribution
    // (the late deletion of sub_m applies and ends sub_m's own claim, and the
    // finding-1 rule preserves Pro through the active sub_y), not the
    // customer-level timing guard dropping it.
    expect(lateDeletion.applied).toBe(true);
    expect(lateDeletion.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });
});

describe("audit probes: grant classification (audit finding A4)", () => {
  test("FIXED (A4): a completed, PAID, payment-mode (one-off) checkout session grants nothing — mode is checked", async () => {
    const oneOff = {
      id: "evt_chk_oneoff",
      type: "checkout.session.completed",
      created: T1,
      data: {
        object: {
          object: "checkout.session",
          mode: "payment", // NOT a subscription
          status: "complete",
          payment_status: "paid",
          customer_details: { email: EMAIL },
          customer: "cus_C",
          // no `subscription` field on a payment-mode session
        },
      },
    };
    const result = await applyStripeEvent(fake.sql, oneOff);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // FIXED (2026-11-13 finding 4): a one-off payment is never an entitlement —
    // acknowledged (200, no Stripe retry loop) with the reason logged.
    expect(result.applied).toBe(false);
    expect(result.note).toBe("one_off_payment");
    expect(fake.users[0]?.is_pro).toBe(false);
    // And no account is provisioned for it either: a one-off buyer gets no Pro
    // account that nothing could ever revoke.
    expect(fake.users).toHaveLength(1);
  });
});
