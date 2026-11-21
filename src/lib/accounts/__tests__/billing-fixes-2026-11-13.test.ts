import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent, type StripeEventResult } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * Regression tests for the five owner-approved billing-safety findings
 * (audit 2026-11-13 → fixes 2026-11-13, branch fix/billing-safety-2026-11-13).
 *
 * One describe per finding. The owner's binding product rule lives in the
 * finding-2 suite: ONE active paid subscription per customer, no double
 * billing, no loss of paid access. Every "Pro stays" assertion below is the
 * owner's requirement 4: a valid paying customer never loses access on a path
 * where money is held or another active subscription exists.
 *
 * The harness is the same fake-event stack the webhook suite uses (FakeDb +
 * applyStripeEvent); "concurrent" means two deliveries racing through
 * Promise.all — the fake serializes statements, so these pin the invariants
 * (one account, one boolean, detection), not millisecond interleaving (the
 * audit's A6, out of scope here).
 *
 * D3 fixture note (2026-11-19): grants now travel only on a verified purchase
 * reference bound to the seeded account, with an allowlisted price. Every
 * checkout fixture therefore gains `client_reference_id` + the allowlisted
 * price/amount fields, and invoices gain `amount_paid` — the fields D3
 * requires. The assertions are unchanged from main.
 */

const EMAIL = "merchant@example.com";
/** A second email, for the no-account (provisioning) paths. */
const BUYER = "buyer@example.com";

const MONTHLY: AllowlistedPrice = { product: "prod_test_pro", amount: 1200, currency: "usd" };
const YEARLY: AllowlistedPrice = { product: "prod_test_pro", amount: 12000, currency: "usd" };
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: MONTHLY,
  price_test_yearly: YEARLY,
};

let fake: FakeDb;
/** References issued while the account is still not Pro (issue-time refuses Pro accounts). */
let refTokens: string[];
let nextRef = 0;

beforeEach(() => {
  fake = new FakeDb();
  setCopyShelfPricesForTests(TEST_PRICES);
  refTokens = [];
  nextRef = 0;
});
afterEach(() => {
  setCopyShelfPricesForTests(null);
});

/** Issue `count` purchase references for the seeded account, through the production path. */
async function issueReferences(count: number): Promise<void> {
  const account = fake.users[0];
  if (!account) throw new Error("seed the account before issuing references");
  for (let i = 0; i < count; i += 1) {
    const issued = await issuePurchaseReference(fake.sql, String(account.id));
    if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
    refTokens.push(issued.token);
  }
}

/** The next fixture reference, in issue order. */
function reference(): string {
  const token = refTokens[nextRef];
  nextRef += 1;
  if (!token) throw new Error("fixture ran out of purchase references");
  return token;
}

/** Stripe `created` timestamps (unix seconds), spaced to be unambiguous. */
const T0 = 1_700_000_000;
const T1 = T0 + 3_600; // yearly checkout
const T2 = T1 + 3_600; // a cancellation
const T3 = T2 + 3_600; // a follow-on event

function checkout(args: {
  eventId: string;
  created: number;
  customerId?: string;
  subscriptionId?: string;
  email?: string;
  mode?: string;
  /** D3: the purchase reference the grant travels on (required for a grant). */
  reference?: string;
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
        ...(args.mode === undefined ? {} : { mode: args.mode }),
        status: "complete",
        payment_status: "paid",
        customer_details: { email: args.email ?? EMAIL },
        customer: args.customerId ?? "cus_C",
        subscription: args.subscriptionId ?? "sub_m",
        amount_total: yearly ? YEARLY.amount : MONTHLY.amount,
        currency: "usd",
        line_items: { data: [{ price: { id: yearly ? "price_test_yearly" : "price_test_monthly" } }] },
        ...(args.reference === undefined ? {} : { client_reference_id: args.reference }),
      },
    },
  };
}

function invoice(args: {
  eventId: string;
  created: number;
  customerId?: string;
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
        customer: args.customerId ?? "cus_C",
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
  customerId?: string;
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
        customer: args.customerId ?? "cus_C",
      },
    },
  };
}

function refund(args: {
  eventId: string;
  created: number;
  customerId?: string;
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
        customer: args.customerId ?? "cus_C",
        ...(args.subscriptionId ? { subscription: args.subscriptionId } : {}),
        billing_details: { email: EMAIL },
      },
    },
  };
}

/** The existing account the events match. */
function seededAccount(): void {
  fake.users.push({
    id: "00000000-0000-4000-8000-000000000001",
    email: EMAIL,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
}

/** The monthly-then-yearly overlap: one account, two live subscriptions. */
async function seedMonthlyThenYearly(): Promise<void> {
  seededAccount();
  await issueReferences(2);
  await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_m",
    created: T0,
    subscriptionId: "sub_m",
    reference: reference(),
  }));
  await applyStripeEvent(fake.sql, checkout({
    eventId: "evt_chk_y",
    created: T1,
    subscriptionId: "sub_y",
    reference: reference(),
  }));
}

// ---------------------------------------------------------------------------
// Finding 1 — deleting one of two overlapping subscriptions must never revoke
// the account's Pro while the other subscription is still active.
// ---------------------------------------------------------------------------

describe("finding 1: overlapping subscriptions — deleting one never revokes the survivor's Pro", () => {
  test("two subs on one customer → delete the first → the grant survives (both stored-id directions)", async () => {
    await seedMonthlyThenYearly();

    // Delete the MONTHLY (not the stored id): Pro stays, stored id intact.
    const deleteMonthly = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m",
      created: T2,
      subscriptionId: "sub_m",
    }));
    expect(deleteMonthly.applied).toBe(true);
    expect(deleteMonthly.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });

  test("two subs on one customer → delete the second (the stored id) → the grant survives, dead id retired", async () => {
    await seedMonthlyThenYearly();
    const deleteYearly = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_y",
      created: T2,
      subscriptionId: "sub_y",
    }));
    expect(deleteYearly.applied).toBe(true);
    expect(deleteYearly.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe(null);
    // The surviving subscription keeps re-granting and re-anchors the id.
    const renewal = await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_m",
      created: T3,
      subscriptionId: "sub_m",
    }));
    expect(renewal.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_m");
  });

  test("deleting the ONLY subscription still clears Pro (single-subscription behavior unchanged)", async () => {
    seededAccount();
    await issueReferences(1);
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m", created: T0, subscriptionId: "sub_m", reference: reference() }));
    expect(fake.users[0]?.is_pro).toBe(true);

    const result = await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m",
      created: T2,
      subscriptionId: "sub_m",
    }));
    expect(result.applied).toBe(true);
    expect(result.note).toBeUndefined();
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users[0]?.stripe_subscription_id).toBe(null);
  });

  test("both overlapping subscriptions deleted → Pro clears with the last one", async () => {
    await seedMonthlyThenYearly();
    await applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_m", created: T2, subscriptionId: "sub_m" }));
    expect(fake.users[0]?.is_pro).toBe(true);
    await applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_y", created: T3, subscriptionId: "sub_y" }));
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("concurrent deletion deliveries of the two overlapping subscriptions are each recorded exactly once", async () => {
    // Note on concurrency: two racing deletions can each pass their guard
    // before the other records (the audit's A6 check-then-act window — a LOW
    // finding needing serialization, deliberately out of scope here), so the
    // end-state flag is not deterministic under this harness. What IS
    // guaranteed and pinned: no crash, each delivery recorded exactly once by
    // the durable log's unique event id, and no duplicate rows.
    await seedMonthlyThenYearly();
    const [a, b] = await Promise.all([
      applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_m", created: T2, subscriptionId: "sub_m" })),
      applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_y", created: T2 + 1, subscriptionId: "sub_y" })),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(fake.users).toHaveLength(1);
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_del_m")).toHaveLength(1);
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_del_y")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Finding 2 — one active paid subscription per customer: duplicate checkouts
// are prevented by the UI and detected loudly by the webhook; the switching
// design (cancel → buy the other plan at period end) never double-bills and
// never drops access.
// ---------------------------------------------------------------------------

describe("finding 2: one active subscription per customer — duplicate handling and switching", () => {
  test("a duplicate checkout on an account that already holds an active subscription is detected, granted once, and flagged for refund", async () => {
    seededAccount();
    await issueReferences(2);
    const monthly = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_m",
      created: T0,
      subscriptionId: "sub_m",
      reference: reference(),
    }))) as StripeEventResult;
    expect(monthly.note).toBeUndefined();

    const yearly = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_y",
      created: T1,
      subscriptionId: "sub_y",
      reference: reference(),
    }))) as StripeEventResult;
    expect(yearly.ok).toBe(true);
    // Money already charged on Stripe's side — fail-safe toward the paying
    // customer: the boolean stays granted, the duplicate is flagged loudly so
    // it can be refunded in the dashboard (refund handling preserves the
    // survivor).
    expect(yearly.applied).toBe(true);
    expect(yearly.note).toBe("duplicate_subscription_grant");
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("concurrent checkout attempts from the same buyer (signed in before paying): exactly one account, Pro granted", async () => {
    // Two different subscriptions bought at the same instant by the same
    // buyer, racing through the grant path: the buyer signed in BEFORE paying
    // (D3 — the upgrade flow issues the references to the signed-in account),
    // so each checkout carries its own reference bound to that one account.
    // Exactly ONE account exists afterwards, the buyer ends Pro either way,
    // and the second grant is the flagged duplicate.
    const buyerAccount = {
      id: "00000000-0000-4000-8000-000000000002",
      email: BUYER,
      password_hash: "hash",
      is_pro: false,
      created_at: new Date().toISOString(),
    };
    fake.users.push(buyerAccount);
    const buyerId = String(buyerAccount.id);
    for (let i = 0; i < 2; i += 1) {
      const issued = await issuePurchaseReference(fake.sql, buyerId);
      if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
      refTokens.push(issued.token);
    }
    const [a, b] = await Promise.all([
      applyStripeEvent(fake.sql, checkout({
        eventId: "evt_chk_m",
        created: T0,
        email: BUYER,
        customerId: "cus_buyer",
        subscriptionId: "sub_m",
        reference: reference(),
      })),
      applyStripeEvent(fake.sql, checkout({
        eventId: "evt_chk_y",
        created: T0,
        email: BUYER,
        customerId: "cus_buyer",
        subscriptionId: "sub_y",
        reference: reference(),
      })),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.email).toBe(BUYER);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.passwordResets).toHaveLength(0); // no claim email — the account existed before payment (D3)
  });

  test("identical concurrent redeliveries (same event id): one log row, one account, no corruption", async () => {
    // Both racing deliveries pass the read-side duplicate check before either
    // records (the A6 window), so a "duplicate" note is only guaranteed for
    // sequential delivery — but the durable log's unique event id still ends
    // with exactly one row and the account with exactly one grant.
    seededAccount();
    await issueReferences(2);
    const [a, b] = await Promise.all([
      applyStripeEvent(fake.sql, checkout({ eventId: "evt_same", created: T0, subscriptionId: "sub_m", reference: reference() })),
      applyStripeEvent(fake.sql, checkout({ eventId: "evt_same", created: T0, subscriptionId: "sub_m", reference: reference() })),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_m");
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_same")).toHaveLength(1);
  });

  test("monthly→yearly switch, step 1: renewals of the SAME subscription never flag a duplicate", async () => {
    seededAccount();
    await issueReferences(1);
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m", created: T0, subscriptionId: "sub_m", reference: reference() }));
    const renewal = (await applyStripeEvent(fake.sql, invoice({
      eventId: "evt_inv_m1",
      created: T1,
      subscriptionId: "sub_m",
    }))) as StripeEventResult;
    expect(renewal.applied).toBe(true);
    expect(renewal.note).toBeUndefined(); // not "duplicate_subscription_grant"
  });

  test("monthly→yearly switch, step 2 (the documented safe process): the monthly ends at period end, then the yearly is bought — no overlap, no double grant, no access gap", async () => {
    seededAccount();
    // The buyer is on monthly.
    await issueReferences(2);
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m", created: T0, subscriptionId: "sub_m", reference: reference() }));
    expect(fake.users[0]?.is_pro).toBe(true);
    // They cancel the monthly; Pro runs through the paid period…
    await applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_m", created: T1, subscriptionId: "sub_m" }));
    // …and they buy the yearly when the monthly period ends.
    const yearly = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_y",
      created: T2,
      subscriptionId: "sub_y",
      reference: reference(),
    }))) as StripeEventResult;
    expect(yearly.applied).toBe(true);
    expect(yearly.note).toBeUndefined(); // a switch, not a second concurrent subscription
    expect(fake.users).toHaveLength(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_y");
  });

  test("if the buyer overlaps anyway (buys yearly before the monthly ends), access never drops and the duplicate is refundable without stripping the survivor", async () => {
    await seedMonthlyThenYearly();
    expect(fake.users[0]?.is_pro).toBe(true);
    // Recovery: the duplicate yearly subscription is refunded BY ID (as the
    // dashboard recovery path does) — the monthly keeps the account Pro.
    const recoveryRefund = (await applyStripeEvent(fake.sql, refund({
      eventId: "evt_ref_y",
      created: T2,
      subscriptionId: "sub_y",
    }))) as StripeEventResult;
    expect(recoveryRefund.ok).toBe(true);
    expect(recoveryRefund.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true);
    // And the monthly still being paid keeps Pro until IT is cancelled.
    await applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_m", created: T3, subscriptionId: "sub_m" }));
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Finding 3 — a stale-dropped cancellation must not poison ordering: the
// cancellation is judged by its recorded time, per subscription, and a later
// legitimate id-less refund still revokes.
// ---------------------------------------------------------------------------

describe("finding 3: the stale-drop scenario end to end (ordering-log poisoning)", () => {
  test("a cancellation created between two grants, delivered after both, APPLIES per subscription — and a later id-less refund still revokes", async () => {
    await seedMonthlyThenYearly();
    // The monthly is cancelled between the two grants (created T0+1800) but
    // delivered after the yearly grant — Stripe outage / redelivery territory.
    const lateCancellation = (await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m_late",
      created: T0 + 1_800,
      subscriptionId: "sub_m",
    }))) as StripeEventResult;
    // FIXED: not dropped as stale by the yearly grant; it ends the monthly.
    expect(lateCancellation.note).toBe("preserved_other_entitlement");
    expect(fake.users[0]?.is_pro).toBe(true); // yearly still paid

    // Later, the customer gets the yearly fully refunded (id-less charge, the
    // real payload shape). With the log consistent (monthly ended, yearly
    // active), the refund is attributable to the ONE active subscription —
    // the ambiguity gate must NOT fire and Pro must revoke.
    const moneyBack = (await applyStripeEvent(fake.sql, refund({
      eventId: "evt_ref_y",
      created: T3,
    }))) as StripeEventResult;
    expect(moneyBack.ok).toBe(true);
    expect(moneyBack.note).toBeUndefined();
    expect(moneyBack.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false); // all money is back → Pro revoked
  });

  test("the same cancellation delivered promptly produces the same outcome (ordering no longer depends on delivery timing)", async () => {
    // Identical scenario, identical created times — only the delivery ORDER
    // differs (here the cancellation is processed before the yearly grant
    // exists in the log). The per-subscription outcome must match the
    // late-delivered case above: monthly ends, log consistent.
    seededAccount();
    await issueReferences(2);
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m", created: T0, subscriptionId: "sub_m", reference: reference() }));
    await applyStripeEvent(fake.sql, deletion({ eventId: "evt_del_m", created: T0 + 1_800, subscriptionId: "sub_m" }));
    expect(fake.users[0]?.is_pro).toBe(false); // only subscription → clears
    // Then the yearly is bought (after the monthly actually ended).
    const yearly = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_chk_y",
      created: T2,
      subscriptionId: "sub_y",
      reference: reference(),
    }))) as StripeEventResult;
    expect(yearly.applied).toBe(true);
    expect(yearly.note).toBeUndefined();
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("a genuinely superseded cancellation stays stale: a grant for the SAME subscription newer than the cancellation blocks it", async () => {
    seededAccount();
    await issueReferences(2);
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m", created: T0, subscriptionId: "sub_m", reference: reference() }));
    await applyStripeEvent(fake.sql, checkout({ eventId: "evt_chk_m_again", created: T1, subscriptionId: "sub_m", reference: reference() }));
    const staleCancellation = (await applyStripeEvent(fake.sql, deletion({
      eventId: "evt_del_m_old",
      created: T0 + 60, // older than the sub_m re-grant at T1
      subscriptionId: "sub_m",
    }))) as StripeEventResult;
    expect(staleCancellation.note).toBe("stale_deletion");
    expect(fake.users[0]?.is_pro).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Finding 4 — only subscription-mode checkouts grant Pro; a one-off payment
// session never grants (and never provisions).
// ---------------------------------------------------------------------------

describe("finding 4: checkout mode classification", () => {
  test("a payment-mode (one-off) session grants nothing, for an existing account", async () => {
    seededAccount();
    const result = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_oneoff",
      created: T0,
      subscriptionId: "",
      mode: "payment",
    }))) as StripeEventResult;
    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.note).toBe("one_off_payment");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.users).toHaveLength(1); // no second account attempted
  });

  test("a payment-mode session for an email with NO account provisions nothing", async () => {
    const result = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_oneoff_new",
      created: T0,
      email: BUYER,
      subscriptionId: "",
      mode: "payment",
    }))) as StripeEventResult;
    expect(result.note).toBe("one_off_payment");
    expect(fake.users).toHaveLength(0); // no account that nothing could revoke
  });

  test("a subscription-mode session still grants (positive classification)", async () => {
    seededAccount();
    await issueReferences(1);
    const result = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_sub_mode",
      created: T0,
      subscriptionId: "sub_m",
      mode: "subscription",
      reference: reference(),
    }))) as StripeEventResult;
    expect(result.applied).toBe(true);
    expect(result.note).toBeUndefined();
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("an old payload with no mode field but a subscription id still grants (documented tolerance)", async () => {
    seededAccount();
    await issueReferences(1);
    const result = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_legacy",
      created: T0,
      subscriptionId: "sub_m",
      // no `mode`
      reference: reference(),
    }))) as StripeEventResult;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("neither a mode nor a subscription id → no grant (nothing to revoke later)", async () => {
    seededAccount();
    const result = (await applyStripeEvent(fake.sql, checkout({
      eventId: "evt_idless",
      created: T0,
      subscriptionId: "",
      // no `mode`
    }))) as StripeEventResult;
    expect(result.note).toBe("one_off_payment");
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});
