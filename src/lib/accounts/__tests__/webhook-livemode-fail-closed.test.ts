import { createHmac } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { handleStripeWebhookRequest, setWebhookDatabaseForTests } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";

/**
 * FAIL-CLOSED regression tests (2026-11-19, LB-2).
 *
 * The defect these pin: the endpoint accepted a delivery verified with
 * STRIPE_TEST_WEBHOOK_SECRET whose `livemode` flag was false, because the A3
 * cross-mode check only rejects a *contradiction* between the verifying secret
 * and the flag. A genuine test-mode event is not a contradiction, so it was
 * applied — a test-mode subscription bought real Pro in production. A payload
 * with no `livemode` flag at all was also accepted ("absence cannot be judged").
 *
 * The fix is a gate on the event's own flag, independent of which secrets are
 * configured: only `livemode === true` is applied, unless a local run opts in
 * with STRIPE_ALLOW_TEST_EVENTS=1. These tests hold the line in both
 * directions — test-mode deliveries are refused, and the live path is
 * unchanged.
 */

const LIVE_SECRET = "whsec_live_failclosed_not_a_real_one";

// D3: only allowlisted CopyShelf Pro prices grant Pro; the fixtures below buy
// the monthly price at its allowlisted $12.00.
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: { product: "prod_test_pro", amount: 1200, currency: "usd" },
};
const TEST_SECRET = "whsec_test_failclosed_not_a_real_one";
const EMAIL = "failclosed@example.com";
const NOW = Math.floor(Date.now() / 1000);

function signed(payload: string, secret: string, timestamp: number = NOW): string {
  const signature = createHmac("sha256", secret).update(`${String(timestamp)}.${payload}`).digest("hex");
  return `t=${String(timestamp)},v1=${signature}`;
}

// D3: a real checkout always carries the account's single-use purchase
// reference — minted fresh for every test against the account seeded below.
let referenceToken = "";

function checkoutEvent(args: {
  id: string;
  livemode?: boolean | undefined;
  created?: number;
}): string {
  const event: Record<string, unknown> = {
    id: args.id,
    type: "checkout.session.completed",
    created: args.created ?? NOW,
    data: {
      object: {
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: EMAIL },
        customer: "cus_failclosed",
        subscription: "sub_failclosed",
        amount_total: 1200,
        currency: "usd",
        line_items: { data: [{ price: { id: "price_test_monthly" } }] },
        client_reference_id: referenceToken,
      },
    },
  };
  if (args.livemode !== undefined) event.livemode = args.livemode;
  return JSON.stringify(event);
}

function deletionEvent(args: { id: string; livemode: boolean; created: number }): string {
  return JSON.stringify({
    id: args.id,
    type: "customer.subscription.deleted",
    created: args.created,
    livemode: args.livemode,
    data: {
      object: {
        object: "subscription",
        id: "sub_failclosed",
        customer: "cus_failclosed",
        status: "canceled",
      },
    },
  });
}

function post(payload: string, header: string): Promise<Response> {
  return handleStripeWebhookRequest(
    new Request("https://example.test/api/stripe/webhook", {
      method: "POST",
      headers: { "stripe-signature": header, "content-type": "application/json" },
      body: payload,
    }),
  );
}

let fake: FakeDb;
const savedLive = process.env.STRIPE_WEBHOOK_SECRET;
const savedTest = process.env.STRIPE_TEST_WEBHOOK_SECRET;
const savedOptIn = process.env.STRIPE_ALLOW_TEST_EVENTS;
const originalError = console.error;
const originalLog = console.log;

beforeAll(() => {
  console.error = () => {};
  console.log = () => {};
});

afterAll(() => {
  console.error = originalError;
  console.log = originalLog;
  if (savedLive === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = savedLive;
  if (savedTest === undefined) delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
  else process.env.STRIPE_TEST_WEBHOOK_SECRET = savedTest;
  if (savedOptIn === undefined) delete process.env.STRIPE_ALLOW_TEST_EVENTS;
  else process.env.STRIPE_ALLOW_TEST_EVENTS = savedOptIn;
  setWebhookDatabaseForTests(null);
});

beforeEach(async () => {
  fake = new FakeDb();
  setWebhookDatabaseForTests(fake.sql);
  fake.users.push({
    id: "00000000-0000-4000-8000-000000000042",
    email: EMAIL,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
  // D3 fixture: the account signed in before paying; mint its reference.
  const issued = await issuePurchaseReference(fake.sql, "00000000-0000-4000-8000-000000000042");
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  referenceToken = issued.token;
  setCopyShelfPricesForTests(TEST_PRICES);
  // The production configuration this defect was found in: BOTH secrets set,
  // no test-mode opt-in.
  process.env.STRIPE_WEBHOOK_SECRET = LIVE_SECRET;
  process.env.STRIPE_TEST_WEBHOOK_SECRET = TEST_SECRET;
  delete process.env.STRIPE_ALLOW_TEST_EVENTS;
});

afterEach(() => {
  setCopyShelfPricesForTests(null);
  setWebhookDatabaseForTests(null);
});

const proNow = (): unknown => fake.users.find((u) => u.email === EMAIL)?.is_pro;

describe("LB-2 fail-closed: test-mode events never grant production Pro", () => {
  test("a test-signed, livemode:false checkout is refused and grants nothing", async () => {
    const payload = checkoutEvent({ id: "evt_fc_test_mode", livemode: false });

    const response = await post(payload, signed(payload, TEST_SECRET));

    expect(response.status).toBe(400);
    expect(await response.text()).toBe("This endpoint accepts live events only.");
    expect(proNow()).toBe(false);
    // Refused before the event log: no audit row, so nothing dedups later.
    expect(fake.stripeEvents.length).toBe(0);
  });

  test("a delivery with no livemode flag is refused (absence fails closed)", async () => {
    const payload = checkoutEvent({ id: "evt_fc_no_flag" });

    const response = await post(payload, signed(payload, LIVE_SECRET));

    expect(response.status).toBe(400);
    expect(proNow()).toBe(false);
    expect(fake.stripeEvents.length).toBe(0);
  });

  test("a live-signed event claiming livemode:false is still refused", async () => {
    const payload = checkoutEvent({ id: "evt_fc_live_signed_test_flagged", livemode: false });

    const response = await post(payload, signed(payload, LIVE_SECRET));

    expect(response.status).toBe(400);
    expect(proNow()).toBe(false);
  });

  test("a genuine live event still grants Pro (the live path is untouched)", async () => {
    const payload = checkoutEvent({ id: "evt_fc_live_ok", livemode: true });

    const response = await post(payload, signed(payload, LIVE_SECRET));

    expect(response.status).toBe(200);
    expect(proNow()).toBe(true);
    expect(fake.stripeEvents.length).toBe(1);
  });

  test("a test-mode cancellation cannot revoke a live customer's Pro", async () => {
    const grant = checkoutEvent({ id: "evt_fc_grant_first", livemode: true, created: NOW });
    expect((await post(grant, signed(grant, LIVE_SECRET))).status).toBe(200);
    expect(proNow()).toBe(true);

    const cancel = deletionEvent({ id: "evt_fc_test_cancel", livemode: false, created: NOW + 30 });
    const response = await post(cancel, signed(cancel, TEST_SECRET));

    expect(response.status).toBe(400);
    expect(proNow()).toBe(true);
  });

  test("a genuine live cancellation still revokes Pro", async () => {
    const grant = checkoutEvent({ id: "evt_fc_grant_second", livemode: true, created: NOW });
    expect((await post(grant, signed(grant, LIVE_SECRET))).status).toBe(200);

    const cancel = deletionEvent({ id: "evt_fc_live_cancel", livemode: true, created: NOW + 30 });
    const response = await post(cancel, signed(cancel, LIVE_SECRET));

    expect(response.status).toBe(200);
    expect(proNow()).toBe(false);
  });

  test("a local run that opts in with STRIPE_ALLOW_TEST_EVENTS=1 still applies test events", async () => {
    process.env.STRIPE_ALLOW_TEST_EVENTS = "1";
    const payload = checkoutEvent({ id: "evt_fc_optin", livemode: false });

    const response = await post(payload, signed(payload, TEST_SECRET));

    expect(response.status).toBe(200);
    expect(proNow()).toBe(true);
  });

  test("the opt-in does not weaken the live path: live events still apply with it set", async () => {
    process.env.STRIPE_ALLOW_TEST_EVENTS = "1";
    const payload = checkoutEvent({ id: "evt_fc_optin_live", livemode: true });

    const response = await post(payload, signed(payload, LIVE_SECRET));

    expect(response.status).toBe(200);
    expect(proNow()).toBe(true);
  });

  test("with only the live secret configured, a test-signed delivery is still refused", async () => {
    delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
    const payload = checkoutEvent({ id: "evt_fc_live_only", livemode: false });

    const response = await post(payload, signed(payload, TEST_SECRET));

    // Signature fails first (no test secret to verify against) — 400 either way,
    // and no entitlement. Pinned so the fallback path cannot regress into a grant.
    expect(response.status).toBe(400);
    expect(proNow()).toBe(false);
  });
});
