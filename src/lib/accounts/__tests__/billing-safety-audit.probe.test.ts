import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";

/**
 * Billing-safety audit probes — 2026-11-13 (owner-commissioned audit).
 *
 * These tests PROBE the subscription lifecycle with the same fake-event harness
 * the webhook suite uses. They assert CURRENT behavior, including behavior the
 * audit flags as a defect: where a test pins buggy behavior, the comment says
 * so explicitly (AUDIT FINDING). Nothing here is a fix or a desired-behavior
 * spec — the audit report is the spec; fixes come later, after owner review.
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

let fake: FakeDb;
beforeEach(() => {
  fake = new FakeDb();
  fake.users.push({
    id: "00000000-0000-4000-8000-000000000001",
    email: EMAIL,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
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
async function seedMonthlyThenYearly(): Promise<void> {
  await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_monthly",
    created: T1,
    customerId: "cus_C",
    subscriptionId: "sub_m",
  }));
  await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_yearly",
    created: T2,
    customerId: "cus_C",
    subscriptionId: "sub_y",
  }));
}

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
  test("two checkouts on one email: one account, single boolean entitlement, newest subscription id wins", async () => {
    await seedMonthlyThenYearly();

    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    // AUDIT FINDING (context for A3): the account stores only the LATEST
    // subscription id. sub_m lives on only in the event log.
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });

  test("AUDIT FINDING A1: deleting the OLDER subscription revokes Pro although the yearly subscription is still active", async () => {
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
    // Current behavior: Pro is revoked wholesale. The refund side protects
    // against exactly this via hasOtherActiveGrant; the deletion side does not.
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
    // The stored id still points at the subscription the customer STILL PAYS FOR.
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });

  test("AUDIT FINDING A1 (worst case): after that wrongful revocation, only the NEXT YEARLY renewal restores Pro — up to ~12 months", async () => {
    await seedMonthlyThenYearly();
    await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m",
      created: T3,
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));
    expect(fake.users[0]?.is_pro).toBe(false);

    // The yearly renewal invoice is a fresh, strictly-newer payment: the
    // ordering guard lets it re-grant. Until then (up to 12 months) the
    // customer pays for yearly Pro and has none.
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

  test("AUDIT FINDING A1 (reverse direction): deleting the NEWER subscription also revokes Pro although the monthly is still active", async () => {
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
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
    // Here the stored id IS the deleted subscription, so it is cleared.
    expect(fake.users[0]?.stripe_subscription_id).toBe(null);
  });

  test("whether a monthly cancellation revokes Pro depends on the deletion's created timestamp vs the yearly grant (ordering-guard accident)", async () => {
    // A cancellation created BEFORE the yearly grant but delivered AFTER it —
    // Stripe redeliveries and outages make this window real — is judged stale
    // by the customer-level ordering guard and dropped, so Pro SURVIVES.
    await seedMonthlyThenYearly();
    const lateButOlder = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m_late",
      created: T1 + 1_800, // between the two grants
      customerId: "cus_C",
      subscriptionId: "sub_m",
    }));

    expect(lateButOlder.ok).toBe(true);
    if (!lateButOlder.ok) return;
    expect(lateButOlder.note).toBe("stale_deletion");
    expect(fake.users[0]?.is_pro).toBe(true); // preserved — but only by timing luck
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
    expect(lateDeletion.note).toBe("stale_deletion");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });
});

describe("audit probes: grant classification (audit finding A4)", () => {
  test("AUDIT FINDING A4: a completed, PAID, payment-mode (one-off) checkout session grants Pro — mode is never checked", async () => {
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
    expect(result.applied).toBe(true); // current behavior: granted
    expect(fake.users[0]?.is_pro).toBe(true);
    // And with no subscription behind it, no renewal invoice ever comes — the
    // flag has no future revocation signal anchored to this purchase.
    expect(fake.users[0]?.stripe_subscription_id ?? null).toBe(null);
  });
});
