import { createHmac } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { handleStripeWebhookRequest, setWebhookDatabaseForTests } from "../stripe-webhook";
import { findSpendableReference, issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests } from "../prices";

/**
 * Reference durability (owner instruction 2026-11-23): a refused foreign-price
 * event must NOT burn a valid purchase reference.
 *
 * Before this change, `applyCheckoutGrant` refused a checkout naming a price
 * outside the allowlist AND burned the reference (`markReferenceRefused`). If
 * that event happened to carry a genuine CopyShelf buyer's token — a
 * shared-account mix-up — the buyer could never be granted and had to request
 * a fresh link, for a payment that was never ours. The fix: the price-refusal
 * branch still refuses, logs and records, but leaves the reference spendable;
 * misuse stays bounded by the single-use claim and the 24-hour expiry. The
 * account-vanished burn is unchanged (there is no buyer waiting behind it).
 *
 * These tests drive the REAL `handleStripeWebhookRequest` with genuinely signed
 * payloads over the FakeDb (the webhook-livemode-fail-closed harness), and run
 * against the SHIPPED allowlist — the two verified live CopyShelf price ids —
 * with BrandBoost's real starter price as the foreign price. No test map: the
 * ids below are the ones production will actually see.
 */

const LIVE_SECRET = "whsec_reference_durability_not_a_real_one";
const EMAIL = "durability-buyer@example.com";
const BYSTANDER_EMAIL = "durability-bystander@example.com";
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const BYSTANDER_ID = "00000000-0000-4000-8000-000000000002";
const NOW = Math.floor(Date.now() / 1000);

/** The live CopyShelf Pro monthly price (verified 2026-11-23 against the Payment Link). */
const COPYSHELF_MONTHLY = "price_1UTROkRjuVQmoRtwbV74dppO";
/** BrandBoost's live starter price on the same Stripe account — the foreign price. */
const BRANDBOOST_STARTER = "price_1UTR81RjuVQmoRtwmYf3IJnq";

function signed(payload: string, secret: string = LIVE_SECRET, timestamp: number = NOW): string {
  const signature = createHmac("sha256", secret).update(`${String(timestamp)}.${payload}`).digest("hex");
  return `t=${String(timestamp)},v1=${signature}`;
}

/** A paid subscription checkout, signed and ready to deliver. */
function delivery(args: {
  id: string;
  token: string;
  priceId: string;
  amount?: number;
  created?: number;
}): { payload: string; header: string } {
  const payload = JSON.stringify({
    id: args.id,
    type: "checkout.session.completed",
    created: args.created ?? NOW,
    // The endpoint is live-only: a real delivery always carries the flag.
    livemode: true,
    data: {
      object: {
        object: "checkout.session",
        id: `cs_${args.id}`,
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: EMAIL },
        customer: "cus_durability",
        subscription: `sub_${args.id}`,
        amount_total: args.amount ?? 1200,
        currency: "usd",
        line_items: { data: [{ price: { id: args.priceId } }] },
        client_reference_id: args.token,
      },
    },
  });
  return { payload, header: signed(payload) };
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

/** A foreign business's checkout: its own customer and email, OUR buyer's token. */
function foreignDelivery(args: { id: string; token: string }): { payload: string; header: string } {
  const payload = JSON.stringify({
    id: args.id,
    type: "checkout.session.completed",
    created: NOW,
    livemode: true,
    data: {
      object: {
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: "foreign-buyer@brandboost.example" },
        customer: "cus_brandboost_foreign",
        subscription: `sub_${args.id}`,
        amount_total: 9900,
        currency: "usd",
        line_items: { data: [{ price: { id: BRANDBOOST_STARTER } }] },
        client_reference_id: args.token,
      },
    },
  });
  return { payload, header: signed(payload) };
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
  process.env.STRIPE_WEBHOOK_SECRET = LIVE_SECRET;
  delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
  delete process.env.STRIPE_ALLOW_TEST_EVENTS;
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

beforeEach(() => {
  fake = new FakeDb();
  setWebhookDatabaseForTests(fake.sql);
  // The SHIPPED allowlist — the two verified live CopyShelf price ids. Other
  // suites swap a test map in; restore the constant so the ids above decide.
  setCopyShelfPricesForTests(null);
});

afterEach(() => {
  setCopyShelfPricesForTests(null);
  setWebhookDatabaseForTests(null);
});

function seedAccount(id: string, email: string): void {
  fake.users.push({
    id,
    email,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
}

/** Issue a real reference through the production path; the buyer signed in first. */
async function issuedToken(accountId: string): Promise<string> {
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  return issued.token;
}

const buyer = (): { is_pro: unknown; subscription: unknown } => {
  const row = fake.users.find((user) => String(user.id) === ACCOUNT_ID);
  return { is_pro: row?.is_pro, subscription: row?.stripe_subscription_id };
};

describe("reference durability: a refused foreign price does not burn the buyer's reference", () => {
  test("a rejected foreign-price event leaves the reference usable", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    const token = await issuedToken(ACCOUNT_ID);

    const delivery1 = foreignDelivery({ id: "evt_foreign_price", token });
    const response = await post(delivery1.payload, delivery1.header);

    // Acknowledged, recorded, and nothing applied.
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify({ received: true }));
    expect(buyer().is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((event) => event.event_id === "evt_foreign_price")).toBe(true);
    // The reference is untouched: the row is still `issued` and the lookup
    // still reports it spendable — not refused, not used, not expired.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    expect((await findSpendableReference(fake.sql, token)).state).toBe("ok");
  });

  test("the right buyer then completes the intended purchase", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    seedAccount(BYSTANDER_ID, BYSTANDER_EMAIL);
    const bystanderBefore = JSON.stringify(fake.users.find((user) => String(user.id) === BYSTANDER_ID));
    const token = await issuedToken(ACCOUNT_ID);

    // First, the mix-up the fix exists for: a foreign-price event carrying the
    // buyer's token is refused, and the reference survives it.
    const foreign = foreignDelivery({ id: "evt_mixed_up_foreign", token });
    expect((await post(foreign.payload, foreign.header)).status).toBe(200);
    expect(buyer().is_pro).toBe(false);

    // Then the buyer completes the purchase they actually made.
    const genuine = delivery({ id: "evt_genuine_monthly", token, priceId: COPYSHELF_MONTHLY });
    const response = await post(genuine.payload, genuine.header);

    expect(response.status).toBe(200);
    expect(buyer().is_pro).toBe(true);
    expect(buyer().subscription).toBe("sub_evt_genuine_monthly");
    const purchase = fake.purchases[0];
    expect(purchase?.price_id).toBe(COPYSHELF_MONTHLY);
    expect(purchase?.amount_paid).toBe(1200);
    expect(purchase?.currency).toBe("usd");
    expect(purchase?.account_id).toBe(ACCOUNT_ID);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
    // And the bystander account is byte-identical: the grant touched nobody else.
    expect(JSON.stringify(fake.users.find((user) => String(user.id) === BYSTANDER_ID))).toBe(bystanderBefore);
  });

  test("an expired reference refuses a genuine paid checkout (durable)", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    const token = await issuedToken(ACCOUNT_ID);
    fake.purchaseReferences[0]!.expires_at = new Date(Date.now() - 1000).toISOString();

    const expired = delivery({ id: "evt_expired_durability", token, priceId: COPYSHELF_MONTHLY });
    const response = await post(expired.payload, expired.header);

    expect(response.status).toBe(200);
    expect(buyer().is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    // The expiry is made durable on first sight, so the state outlives the run.
    expect(fake.purchaseReferences[0]?.status).toBe("expired");
    expect((await findSpendableReference(fake.sql, token)).state).toBe("expired");
  });

  test("single use: a second paid checkout with the same token is refused (used)", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    const token = await issuedToken(ACCOUNT_ID);

    const first = delivery({ id: "evt_first_spend", token, priceId: COPYSHELF_MONTHLY });
    expect((await post(first.payload, first.header)).status).toBe(200);
    expect(buyer().is_pro).toBe(true);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");

    // A DIFFERENT paid CopyShelf checkout event carrying the same token.
    const second = delivery({
      id: "evt_second_spend",
      token,
      priceId: COPYSHELF_MONTHLY,
      created: NOW + 30,
    });
    const response = await post(second.payload, second.header);

    expect(response.status).toBe(200);
    // No second purchase row, no changed grant, the claim stays on the first.
    expect(fake.purchases).toHaveLength(1);
    expect(buyer().is_pro).toBe(true);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
    expect(fake.purchaseReferences[0]?.checkout_session_id).toBe("cs_evt_first_spend");
    // The second delivery is acknowledged and on the durable record.
    expect(fake.stripeEvents.some((event) => event.event_id === "evt_second_spend")).toBe(true);
  });

  test("duplicate delivery grants once", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    const token = await issuedToken(ACCOUNT_ID);
    const theDelivery = delivery({ id: "evt_dup_delivery", token, priceId: COPYSHELF_MONTHLY });

    expect((await post(theDelivery.payload, theDelivery.header)).status).toBe(200);
    expect(buyer().is_pro).toBe(true);

    // Stripe redelivers the identical event id.
    const again = await post(theDelivery.payload, theDelivery.header);

    expect(again.status).toBe(200);
    expect(buyer().is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(1);
    expect(fake.stripeEvents).toHaveLength(1);
    expect(fake.purchaseReferences[0]?.status).toBe("paid");
  });

  test("the account-vanished burn still burns", async () => {
    seedAccount(ACCOUNT_ID, EMAIL);
    const token = await issuedToken(ACCOUNT_ID);
    fake.users = []; // the account vanished between the lookup and the grant

    const vanished = delivery({ id: "evt_vanished_account", token, priceId: COPYSHELF_MONTHLY });
    const response = await post(vanished.payload, vanished.header);

    expect(response.status).toBe(200);
    expect(fake.purchases).toHaveLength(0);
    // No buyer is waiting behind this reference — its account is gone — so the
    // burn stays: the durable `refused` state is honest about the dead end.
    expect(fake.purchaseReferences[0]?.status).toBe("refused");
    expect((await findSpendableReference(fake.sql, token)).state).toBe("refused");
  });
});
