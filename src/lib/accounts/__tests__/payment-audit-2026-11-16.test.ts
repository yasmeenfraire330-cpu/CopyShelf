import { createHmac } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent, verifyStripeSignature, STRIPE_WEBHOOK_PATH } from "../stripe-webhook";
import { issuePurchaseReference, insertPurchase } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";
import { setWebhookDatabaseForTests } from "../stripe-webhook";
// The real serving dispatch (serve.ts binds port 3000 only when it is the entry
// point), driven over real HTTP on an ephemeral port — the same harness the
// BUG-1 regression suite uses.
import { handleRequest } from "../../../../serve";

/**
 * Payment-implementation audit, 2026-11-16 (axes A1–A5, spec
 * /home/team/shared/launch-kit/payment-audit-spec-2026-11-16.md).
 *
 * Local fixtures and constructed events ONLY — no network, no real Stripe
 * secrets, no requests to any deployed webhook URL. Every test names the audit
 * gap it closes. The two behavioural changes this suite pins:
 *
 *   A3 — the serving layer must reject a delivery whose `livemode` flag
 *        contradicts the webhook secret that verified it (live secret ↔
 *        livemode:false, test secret ↔ livemode:true): a cross-mode delivery
 *        used to be accepted and applied.
 *   A2 — a signature-accepted delivery of an event type the code does not
 *        handle (invoice.payment_failed, customer.subscription.updated, …)
 *        used to leave NO record in stripe_events and its redelivery never
 *        deduped — the agreed evidence standard (delivery 200 +
 *        signature-accepted record + correct-processing record + dedup) was
 *        unmet for that class of deliveries.
 */

const LIVE_SECRET = "whsec_audit_live_not_a_real_one";
const TEST_SECRET = "whsec_audit_test_not_a_real_one";
const EMAIL = "audit-2026-11-16@example.com";

const MONTHLY: AllowlistedPrice = { product: "prod_test_pro", amount: 1200, currency: "usd" };
const YEARLY: AllowlistedPrice = { product: "prod_test_pro", amount: 12000, currency: "usd" };
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: MONTHLY,
  price_test_yearly: YEARLY,
};

function signedHeader(payload: string, secret: string, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${String(t)}.${payload}`).digest("hex");
  return `t=${String(t)},v1=${signature}`;
}

// --- unit fixtures -----------------------------------------------------------

let seq = 0;
function envelope(
  type: string,
  object: Record<string, unknown>,
  opts: { id?: string; created?: number | null; livemode?: boolean } = {},
): Record<string, unknown> {
  seq += 1;
  return {
    id: opts.id ?? `evt_audit_${String(seq)}`,
    type,
    created: opts.created === undefined ? 1000 : opts.created,
    ...(opts.livemode === undefined ? {} : { livemode: opts.livemode }),
    data: { object },
  };
}

const checkoutObject = (
  email: string,
  subscriptionId = "sub_audit_1",
  reference?: string,
  customerId = "cus_audit_1",
) => ({
  object: "checkout.session",
  mode: "subscription",
  status: "complete",
  payment_status: "paid",
  customer_details: { email },
  customer: customerId,
  subscription: subscriptionId,
  amount_total: MONTHLY.amount,
  currency: "usd",
  line_items: { data: [{ price: { id: "price_test_monthly" } }] },
  ...(reference === undefined ? {} : { client_reference_id: reference }),
});

const chargeObject = (email: string) => ({
  object: "charge",
  amount: 1200,
  amount_refunded: 1200,
  refunded: true,
  customer: "cus_audit_1",
  billing_details: { email },
});

const deletionObject = (subscriptionId = "sub_audit_1") => ({
  object: "subscription",
  id: subscriptionId,
  customer: "cus_audit_1",
});

const invoiceObject = (email: string, status = "paid", subscriptionId = "sub_audit_1") => ({
  object: "invoice",
  status,
  subscription: subscriptionId,
  customer: "cus_audit_1",
  customer_email: email,
  // A real $12 renewal in minor units; the grant requires amount_paid > 0,
  // and the line-item price must be on the allowlist (D3).
  amount_paid: MONTHLY.amount,
  currency: "usd",
  lines: { data: [{ price: { id: "price_test_monthly" } }] },
});

const updatedSubscriptionObject = (subscriptionId = "sub_audit_1") => ({
  object: "subscription",
  id: subscriptionId,
  customer: "cus_audit_1",
  cancel_at_period_end: true,
  status: "active",
});

function seedProAccount(db: FakeDb, email = EMAIL): void {
  db.users.push({
    id: "00000000-0000-4000-8000-0000000000a1",
    email,
    password_hash: "hash",
    is_pro: true,
    stripe_customer_id: "cus_audit_1",
    stripe_subscription_id: "sub_audit_1",
    created_at: new Date().toISOString(),
  });
  // The seeded Pro account in-story bought sub_audit_1 (revocation identity,
  // 2026-11-19): record the purchase so deletion/refund gates can attribute
  // the subscription this business sold. Written through the production
  // `insertPurchase`; fixture setup only.
  void insertPurchase(db.sql, {
    accountId: "00000000-0000-4000-8000-0000000000a1",
    eventId: "evt_sold_sub_audit_1",
    customerId: "cus_audit_1",
    subscriptionId: "sub_audit_1",
    invoiceId: "",
    productId: "prod_test_pro",
    priceId: "price_test_monthly",
    amountPaid: MONTHLY.amount,
    currency: "usd",
    kind: "first_payment",
    createdSeconds: 900,
  });
}

let fake: FakeDb;
beforeEach(() => {
  fake = new FakeDb();
  setCopyShelfPricesForTests(TEST_PRICES);
});
afterEach(() => {
  setCopyShelfPricesForTests(null);
});

/** Seed a non-Pro account and issue it `count` references through the production path. */
async function seedAccountWithReferences(email = EMAIL, count = 1): Promise<string[]> {
  fake.users.push({
    id: `00000000-0000-4000-8000-${String(fake.users.length + 1).padStart(12, "0")}`,
    email,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
  const tokens: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const issued = await issuePurchaseReference(fake.sql, String(fake.users[fake.users.length - 1]!.id));
    if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
    tokens.push(issued.token);
  }
  return tokens;
}

// --- A1: signature validation surface ----------------------------------------

describe("A1 signature validation", () => {
  test(
    "GAP(A1) key-rollover headers: a header carrying several v1 signatures is accepted " +
      "when ANY one of them verifies, and rejected when none does",
    () => {
      const payload = JSON.stringify(checkoutObject(EMAIL));
      const right = createHmac("sha256", LIVE_SECRET).update(`100.${payload}`).digest("hex");
      const wrong = createHmac("sha256", "whsec_other").update(`100.${payload}`).digest("hex");

      const rolloverOk = verifyStripeSignature({
        payload,
        header: `t=100,v1=${wrong},v1=${right}`,
        secret: LIVE_SECRET,
        nowSeconds: 100,
      });
      expect(rolloverOk.ok).toBe(true);

      const rolloverBad = verifyStripeSignature({
        payload,
        header: `t=100,v1=${wrong},v1=${wrong}`,
        secret: LIVE_SECRET,
        nowSeconds: 100,
      });
      expect(rolloverBad.ok).toBe(false);
    },
  );

  test(
    "GAP(A1) malformed headers are all rejected: two t= entries, a non-numeric t, " +
      "a chunk without '=', and a header with no v1 at all",
    () => {
      const payload = JSON.stringify(checkoutObject(EMAIL));
      const signature = createHmac("sha256", LIVE_SECRET).update(`100.${payload}`).digest("hex");

      expect(
        verifyStripeSignature({ payload, header: `t=100,t=101,v1=${signature}`, secret: LIVE_SECRET, nowSeconds: 100 }).ok,
      ).toBe(false);
      expect(
        verifyStripeSignature({ payload, header: `t=10x0,v1=${signature}`, secret: LIVE_SECRET, nowSeconds: 100 }).ok,
      ).toBe(false);
      expect(verifyStripeSignature({ payload, header: "no-equals-chunk", secret: LIVE_SECRET, nowSeconds: 100 }).ok).toBe(
        false,
      );
      expect(verifyStripeSignature({ payload, header: "t=100", secret: LIVE_SECRET, nowSeconds: 100 }).ok).toBe(false);
    },
  );

  test("GAP(A1) a signature dated in the FUTURE beyond the tolerance is rejected, not just past-dated ones", () => {
    const payload = JSON.stringify(checkoutObject(EMAIL));
    const future = 1_000_000 + 400; // 400s ahead of `now`
    const header = signedHeader(payload, LIVE_SECRET, future);
    expect(
      verifyStripeSignature({ payload, header, secret: LIVE_SECRET, nowSeconds: 1_000_000 }).ok,
    ).toBe(false);
  });

  test("GAP(A1) a whitespace-padded header still verifies (Stripe clients pad between fields)", () => {
    const payload = JSON.stringify(checkoutObject(EMAIL));
    const header = signedHeader(payload, LIVE_SECRET);
    const padded = ` ${header.replace("t=", "t= ")} `;
    expect(verifyStripeSignature({ payload, header: padded, secret: LIVE_SECRET }).ok).toBe(true);
  });
});

// --- A2: duplicate handling and the evidence standard -------------------------

describe("A2 duplicate handling / evidence standard", () => {
  test(
    "GAP(A2) a simulated concurrent double-delivery of the same checkout grants exactly one account " +
      "through the single-use reference, and records the event exactly once",
    async () => {
      // D3: the account exists BEFORE the payment (sign-in first) and the
      // checkout carries its purchase reference. Two racing deliveries of the
      // same event: one grant, one purchase row (the reference is single-use
      // and the event id dedups), never two.
      const [token] = await seedAccountWithReferences(EMAIL, 1);
      const event = envelope("checkout.session.completed", checkoutObject(EMAIL, "sub_audit_1", token), {
        id: "evt_audit_race_1",
      });

      const [first, second] = await Promise.all([
        applyStripeEvent(fake.sql, event),
        applyStripeEvent(fake.sql, event),
      ]);

      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(fake.users.length).toBe(1);
      expect(fake.users[0]?.is_pro).toBe(true);
      expect(fake.purchases.length).toBe(1); // one purchase recorded, not two
      expect(
        fake.stripeEvents.filter((row) => row.event_id === "evt_audit_race_1").length,
      ).toBe(1);
    },
  );

  test("GAP(A2) a concurrent double-delivery of the same full refund clears Pro once and records once", async () => {
    seedProAccount(fake);
    const event = envelope("charge.refunded", chargeObject(EMAIL), { id: "evt_audit_race_2" });

    const [first, second] = await Promise.all([
      applyStripeEvent(fake.sql, event),
      applyStripeEvent(fake.sql, event),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents.filter((row) => row.event_id === "evt_audit_race_2").length).toBe(1);
  });

  test(
    "DEFECT(A2) a signature-accepted delivery of an event type the code does not handle " +
      "(invoice.payment_failed) is recorded in the event log and its redelivery dedups — " +
      "the agreed evidence standard (signature-accepted record + dedup)",
    async () => {
      seedProAccount(fake);
      const event = envelope("invoice.payment_failed", invoiceObject(EMAIL, "open"), { id: "evt_audit_failed_1" });

      const first = await applyStripeEvent(fake.sql, event);
      expect(first.ok).toBe(true);
      expect(first.applied).toBe(false);
      // Nothing was applied…
      expect(fake.users[0]?.is_pro).toBe(true);
      // …but the accepted delivery IS on the durable record (pre-fix: no row at all).
      expect(
        fake.stripeEvents.filter((row) => row.event_id === "evt_audit_failed_1").length,
      ).toBe(1);

      // A redelivery of the same event id dedups instead of re-processing.
      const replay = await applyStripeEvent(fake.sql, event);
      expect(replay.ok).toBe(true);
      expect(replay.note).toBe("duplicate");
      expect(fake.stripeEvents.filter((row) => row.event_id === "evt_audit_failed_1").length).toBe(1);
    },
  );

  test("GAP(A2) the recorded row for an unhandled type carries customer/email anchors but never a guessed subscription id", async () => {
    const event = envelope("invoice.payment_failed", invoiceObject(EMAIL, "open"), { id: "evt_audit_failed_2" });
    await applyStripeEvent(fake.sql, event);
    const row = fake.stripeEvents.find((candidate) => candidate.event_id === "evt_audit_failed_2");
    expect(row?.type).toBe("invoice.payment_failed");
    expect(row?.customer_id).toBe("cus_audit_1");
    expect(row?.email).toBe(EMAIL);
    // object.id on an invoice is the INVOICE id — recording it as a subscription
    // id would poison per-subscription attribution. It is never guessed.
    expect(row?.subscription_id).toBe(null);
  });

  test(
    "GAP(A2) dedup keys on the event envelope id only — the delivery identity never exists in the " +
      "handler, so the same event under a different delivery is still the same record",
    async () => {
      seedProAccount(fake);
      const event = envelope("charge.refunded", chargeObject(EMAIL), { id: "evt_audit_delivery_1" });
      const first = await applyStripeEvent(fake.sql, event);
      expect(first.applied).toBe(true);

      // Same envelope id, a different delivery identity (the code has no field
      // for it — applyStripeEvent never consults one): still a duplicate.
      const second = await applyStripeEvent(fake.sql, { ...event, deliveryAttempt: 2 });
      expect(second.ok).toBe(true);
      expect(second.note).toBe("duplicate");
      expect(fake.stripeEvents.length).toBe(1);
    },
  );
});

// --- A4: access-change matrix overlap cases -----------------------------------

describe("A4 access-change matrix overlaps", () => {
  test(
    "GAP(A4) a failed payment is not an entitlement signal: acknowledged, nothing applied, " +
      "and the recorded row cannot block the successful retry invoice that follows",
    async () => {
      seedProAccount(fake);
      fake.users[0]!.is_pro = false;

      const failed = envelope("invoice.payment_failed", invoiceObject(EMAIL, "open"), {
        id: "evt_audit_failed_3",
        created: 100,
      });
      const failedResult = await applyStripeEvent(fake.sql, failed);
      expect(failedResult.ok).toBe(true);
      expect(failedResult.applied).toBe(false);
      expect(fake.users[0]?.is_pro).toBe(false);

      // The retry succeeds — the failed-payment row (unhandled type) is inert
      // to the ordering guards, which filter by handled types only.
      const retry = envelope("invoice.paid", invoiceObject(EMAIL), { id: "evt_audit_paid_3", created: 200 });
      const retryResult = await applyStripeEvent(fake.sql, retry);
      expect(retryResult.ok).toBe(true);
      expect(retryResult.applied).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(true);
    },
  );

  test(
    "GAP(A4) a full refund created AFTER the subscription already ended (deletion recorded first) " +
      "is a harmless re-assertion: Pro stays cleared and the refund is recorded",
    async () => {
      seedProAccount(fake);
      const deletion = envelope("customer.subscription.deleted", deletionObject(), {
        id: "evt_audit_del_1",
        created: 1000,
      });
      expect((await applyStripeEvent(fake.sql, deletion)).applied).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(false);

      const refund = envelope("charge.refunded", chargeObject(EMAIL), { id: "evt_audit_ref_1", created: 2000 });
      const refundResult = await applyStripeEvent(fake.sql, refund);
      expect(refundResult.ok).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(false);
      expect(
        fake.stripeEvents.some((row) => row.event_id === "evt_audit_ref_1" && row.type === "charge.refunded"),
      ).toBe(true);
    },
  );

  test(
    "GAP(A4) refund-after-period-end with a resubscription in between: a refund older than the " +
      "new grant is stale and cannot clear the resubscription's Pro",
    async () => {
      seedProAccount(fake);
      // Period ends…
      const deletion = envelope("customer.subscription.deleted", deletionObject(), {
        id: "evt_audit_del_2",
        created: 1100,
      });
      expect((await applyStripeEvent(fake.sql, deletion)).applied).toBe(true);
      // …the customer resubscribes with a NEW subscription — signed in first
      // (D3): the reference is issued once the deletion has cleared Pro.
      const issued = await issuePurchaseReference(fake.sql, String(fake.users[0]!.id));
      if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
      const resub = envelope("checkout.session.completed", checkoutObject(EMAIL, "sub_audit_2", issued.token), {
        id: "evt_audit_resub_2",
        created: 1200,
      });
      expect((await applyStripeEvent(fake.sql, resub)).applied).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(true);
      // …then a refund created BETWEEN the deletion and the resubscription
      // arrives late. It is stale against the newer grant.
      const refund = envelope("charge.refunded", chargeObject(EMAIL), { id: "evt_audit_ref_2", created: 1150 });
      const refundResult = await applyStripeEvent(fake.sql, refund);
      expect(refundResult.ok).toBe(true);
      expect(refundResult.note).toBe("stale_refund");
      expect(fake.users[0]?.is_pro).toBe(true);
    },
  );

  test(
    "GAP(A4) customer.subscription.updated (cancel_at_period_end) stays a no-op — access runs to " +
      "period end — and its redelivery dedups once the recording fix is in",
    async () => {
      seedProAccount(fake);
      const updated = envelope("customer.subscription.updated", updatedSubscriptionObject(), {
        id: "evt_audit_upd_1",
        created: 900,
      });
      const first = await applyStripeEvent(fake.sql, updated);
      expect(first.ok).toBe(true);
      expect(first.applied).toBe(false);
      expect(fake.users[0]?.is_pro).toBe(true);

      // Deliberately unhandled ≠ unrecorded: the accepted delivery is on the log
      // and its redelivery is a duplicate.
      expect(
        fake.stripeEvents.some((row) => row.event_id === "evt_audit_upd_1"),
      ).toBe(true);
      const replay = await applyStripeEvent(fake.sql, updated);
      expect(replay.note).toBe("duplicate");

      // The real cancellation still ends the entitlement afterwards.
      const deletion = envelope("customer.subscription.deleted", deletionObject(), {
        id: "evt_audit_del_3",
        created: 1000,
      });
      expect((await applyStripeEvent(fake.sql, deletion)).applied).toBe(true);
      expect(fake.users[0]?.is_pro).toBe(false);
    },
  );
});

// --- A1/A3: the HTTP serving layer (real dispatch, ephemeral port) -------------

// --- console capture: keep the audit run quiet, like the BUG-1 suite ---
const originalConsole = {
  error: console.error,
  log: console.log,
  warn: console.warn,
};
let errLines: string[];
let logLines: string[];
let warnLines: string[];

const savedLive = process.env.STRIPE_WEBHOOK_SECRET;
const savedTest = process.env.STRIPE_TEST_WEBHOOK_SECRET;
let server: Bun.Server;

function setSecrets(live: string | null, test: string | null): void {
  if (live === null) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = live;
  if (test === null) delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
  else process.env.STRIPE_TEST_WEBHOOK_SECRET = test;
}

/** A subscription checkout delivery for the serving path, signed with `secret`. */
function servingEvent(opts: {
  id: string;
  email?: string;
  livemode?: boolean;
  created?: number;
  token?: string;
  customer?: string;
  subscription?: string;
}): string {
  const object = checkoutObject(
    opts.email ?? EMAIL,
    opts.subscription ?? "sub_audit_1",
    opts.token,
    opts.customer,
  );
  return JSON.stringify({
    id: opts.id,
    type: "checkout.session.completed",
    created: opts.created ?? Math.floor(Date.now() / 1000),
    ...(opts.livemode === undefined ? {} : { livemode: opts.livemode }),
    data: { object },
  });
}

async function post(server: Bun.Server, payload: string, header: string | null): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (header !== null) headers["stripe-signature"] = header;
  return fetch(`http://127.0.0.1:${String(server.port)}${STRIPE_WEBHOOK_PATH}`, {
    method: "POST",
    headers,
    body: payload,
  });
}

describe("A1/A3 webhook serving layer (real dispatch over HTTP)", () => {
  beforeAll(() => {
    setSecrets(LIVE_SECRET, null);
    errLines = [];
    logLines = [];
    warnLines = [];
    console.error = (...args: unknown[]) => {
      errLines.push(args.map(String).join(" "));
    };
    console.log = (...args: unknown[]) => {
      logLines.push(args.map(String).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handleRequest });
  });

  beforeEach(() => {
    fake = new FakeDb();
    setWebhookDatabaseForTests(fake.sql);
    setSecrets(LIVE_SECRET, null);
  });

  afterEach(() => {
    setSecrets(LIVE_SECRET, null);
  });

  afterAll(() => {
    server.stop(true);
    console.error = originalConsole.error;
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    setWebhookDatabaseForTests(null);
    if (savedLive === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = savedLive;
    if (savedTest === undefined) delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
    else process.env.STRIPE_TEST_WEBHOOK_SECRET = savedTest;
  });

  test("GAP(A1) with neither webhook secret configured the endpoint refuses EVERY delivery with 503, applies nothing, and leaks no secret material", async () => {
    setSecrets(null, null);
    const payload = servingEvent({ id: "evt_audit_nosecret", livemode: true });
    const response = await post(server, payload, signedHeader(payload, LIVE_SECRET));

    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).toBe("Webhook is not configured.");
    expect(body).not.toContain("whsec");
    expect(fake.users.length).toBe(0);
    expect(fake.stripeEvents.length).toBe(0);
    expect(errLines.some((line) => line.includes("STRIPE_WEBHOOK_SECRET is not configured"))).toBe(true);
  });

  test("GAP(A1) signature-failure responses never echo the signature, the payload or secret material", async () => {
    const payload = servingEvent({ id: "evt_audit_leak", livemode: true });
    const header = signedHeader(payload, "whsec_attacker_guess");

    const wrongSecret = await post(server, payload, header);
    expect(wrongSecret.status).toBe(400);
    const body = await wrongSecret.text();
    expect(body).toBe("Signature check failed.");
    expect(body).not.toContain("whsec");
    expect(body).not.toContain(header.slice(-16));
    expect(fake.stripeEvents.length).toBe(0);

    const malformed = await post(server, payload, "garbage-no-equals");
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).not.toContain("whsec");
  });

  test(
    "FAIL-CLOSED (2026-11-19): with ONLY the test secret configured a test-mode delivery " +
      "(livemode:false) is REFUSED — the endpoint is live-only — and a delivery signed with any " +
      "other secret is refused too",
    async () => {
      setSecrets(null, TEST_SECRET);

      // This used to be accepted (the old GAP(A3) behaviour: a test-only
      // endpoint applied test-mode events). Fail-closed refuses it: a test-mode
      // subscription must never buy real entitlement. No opt-in, no grant,
      // nothing recorded.
      const testDelivery = servingEvent({ id: "evt_audit_testonly_1", livemode: false });
      const refused = await post(server, testDelivery, signedHeader(testDelivery, TEST_SECRET));
      expect(refused.status).toBe(400);
      expect(fake.users[0]?.is_pro ?? false).toBe(false);
      expect(fake.stripeEvents.length).toBe(0);

      // D3 (union with #15): on an EXPLICITLY opted-in local run
      // (STRIPE_ALLOW_TEST_EVENTS=1) the reference path still grants — the
      // account signed in before paying, and its purchase reference binds the
      // grant to that account even on a test-mode round.
      process.env.STRIPE_ALLOW_TEST_EVENTS = "1";
      try {
        const [token] = await seedAccountWithReferences(EMAIL, 1);
        const optInDelivery = servingEvent({ id: "evt_audit_testonly_3", livemode: false, token });
        const ok = await post(server, optInDelivery, signedHeader(optInDelivery, TEST_SECRET));
        expect(ok.status).toBe(200);
        expect(fake.users[0]?.is_pro).toBe(true);
      } finally {
        delete process.env.STRIPE_ALLOW_TEST_EVENTS;
      }

      const foreign = servingEvent({ id: "evt_audit_testonly_2", livemode: true });
      const rejected = await post(server, foreign, signedHeader(foreign, LIVE_SECRET));
      expect(rejected.status).toBe(400);
      expect(fake.stripeEvents.filter((row) => row.event_id === "evt_audit_testonly_2").length).toBe(0);
    },
  );

  test(
    "FAIL-CLOSED (2026-11-19): a local run that opts in with STRIPE_ALLOW_TEST_EVENTS=1 still " +
      "applies a test-mode delivery — the escape hatch is explicit and is never set in production",
    async () => {
      setSecrets(null, TEST_SECRET);
      // D3 fixture: the account signed in before paying and holds a reference —
      // the opt-in test-mode round grants through that reference.
      const [token] = await seedAccountWithReferences(EMAIL, 1);
      process.env.STRIPE_ALLOW_TEST_EVENTS = "1";
      try {
        const testDelivery = servingEvent({ id: "evt_audit_testonly_optin", livemode: false, token });
        const ok = await post(server, testDelivery, signedHeader(testDelivery, TEST_SECRET));
        expect(ok.status).toBe(200);
        expect(fake.users[0]?.is_pro).toBe(true);
      } finally {
        delete process.env.STRIPE_ALLOW_TEST_EVENTS;
      }
    },
  );

  test(
    "DEFECT(A3) a delivery signed with the LIVE secret but flagged livemode:false is refused 400, " +
      "nothing applied, nothing recorded",
    async () => {
      const payload = servingEvent({ id: "evt_audit_crossmode_1", livemode: false });
      const response = await post(server, payload, signedHeader(payload, LIVE_SECRET));

      expect(response.status).toBe(400);
      expect(fake.users.length).toBe(0);
      expect(fake.stripeEvents.length).toBe(0);
      // Since 2026-11-19 the fail-closed gate fires before the cross-mode check,
      // so the refusal is logged as live-only rather than as a contradiction.
      expect(
        errLines.some((line) => line.includes("cross-mode") || line.includes("live events only")),
      ).toBe(true);
    },
  );

  test(
    "DEFECT(A3) a delivery that only the TEST secret verifies but which is flagged livemode:true " +
      "is a cross-mode contradiction: rejected 400 instead of being applied to this endpoint's data",
    async () => {
      setSecrets(LIVE_SECRET, TEST_SECRET);

      const payload = servingEvent({ id: "evt_audit_crossmode_2", livemode: true });
      const response = await post(server, payload, signedHeader(payload, TEST_SECRET));

      expect(response.status).toBe(400);
      expect(fake.users.length).toBe(0);
      expect(fake.stripeEvents.length).toBe(0);
    },
  );

  test(
    "FAIL-CLOSED (2026-11-19): with both secrets configured, live-secret + livemode:true applies " +
      "and test-secret + livemode:false (the test-mode battery's shape) is REFUSED",
    async () => {
      setSecrets(LIVE_SECRET, TEST_SECRET);

      // D3 fixture: two accounts, each signed in before paying with its own
      // reference — the mode check applies both, provisioning nothing.
      const [liveToken] = await seedAccountWithReferences(EMAIL, 1);
      const [testToken] = await seedAccountWithReferences("second-audit@example.com", 1);
      const live = servingEvent({ id: "evt_audit_mode_ok_1", livemode: true, token: liveToken });
      expect((await post(server, live, signedHeader(live, LIVE_SECRET))).status).toBe(200);

      // #15: the exact shape that granted production Pro to a test-mode
      // checkout before 2026-11-19 — a test-mode event with no opt-in — must
      // never apply again: refused, nothing recorded, no account provisioned,
      // the second account's entitlement untouched.
      const testMode = servingEvent({
        id: "evt_audit_mode_ok_2",
        livemode: false,
        email: "second-audit@example.com",
        customer: "cus_audit_2",
        subscription: "sub_audit_2",
      });
      expect((await post(server, testMode, signedHeader(testMode, TEST_SECRET))).status).toBe(400);
      expect(fake.users.length).toBe(2);
      expect(fake.users.some((u) => u.email === "second-audit@example.com" && u.is_pro)).toBe(false);

      // D3 (union with #15): with the explicit local opt-in the second
      // account's own reference grants on a test-mode round — the entitlement
      // lands on the reference's account, provisioning nothing.
      process.env.STRIPE_ALLOW_TEST_EVENTS = "1";
      try {
        const optInMode = servingEvent({
          id: "evt_audit_mode_ok_3",
          livemode: false,
          email: "second-audit@example.com",
          token: testToken,
          customer: "cus_audit_2",
          subscription: "sub_audit_2",
        });
        expect((await post(server, optInMode, signedHeader(optInMode, TEST_SECRET))).status).toBe(200);
        expect(fake.users.length).toBe(2);
        expect(fake.users.some((u) => u.email === "second-audit@example.com" && u.is_pro)).toBe(true);
      } finally {
        delete process.env.STRIPE_ALLOW_TEST_EVENTS;
      }
    },
  );

  test(
    "FAIL-CLOSED (2026-11-19): a payload with NO livemode flag is refused — absence is not evidence " +
      "of live mode, so it fails closed rather than open",
    async () => {
      const [token] = await seedAccountWithReferences(EMAIL, 1);
      const payload = servingEvent({ id: "evt_audit_noflag", token });
      const response = await post(server, payload, signedHeader(payload, LIVE_SECRET));
      expect(response.status).toBe(400);
      expect(fake.users[0]?.is_pro ?? false).toBe(false);
      expect(fake.stripeEvents.length).toBe(0);
    },
  );
});
