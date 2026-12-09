import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { applyStripeEvent } from "../stripe-webhook";
import {
  claimReference,
  findSpendableReference,
  hashReference,
  insertPurchase,
  issuePurchaseReference,
  isReferenceTokenShape,
  markReferenceRefused,
  newReferenceToken,
  REFERENCE_TTL_MS,
} from "../purchases";
import {
  allowlistIsConfigured,
  allowlistedPrice,
  setCopyShelfPricesForTests,
  verifyAllowlistedPurchase,
  COPY_SHELF_PRICES,
  type AllowlistedPrice,
} from "../prices";

/**
 * D3 — verified purchase references (design 2026-11-19, brief 2026-11-19).
 *
 * The grant path no longer matches by email and never provisions an account:
 * `checkout.session.completed` grants Pro only through a live, unexpired,
 * unspent purchase reference bound to a signed-in account, and only for a
 * payment that names an allowlisted price with the allowlisted amount and
 * currency. `invoice.paid` grants only through the account's STORED
 * subscription id with `amount_paid > 0`, status `paid`, currency `usd` and an
 * allowlisted line-item price.
 *
 * THE RULE UNDER TEST FIRST: an empty, missing or PLACEHOLDER allowlist
 * refuses EVERY grant — fail closed, never fall open, never fall back to
 * email matching. The production module ships with the placeholder map, so
 * most of this file swaps in a real-shaped test map and the placeholder rule
 * gets its own suite at the end (running with the shipped map untouched).
 */

const MONTHLY: AllowlistedPrice = { product: "prod_test_pro", amount: 1200, currency: "usd" };
const YEARLY: AllowlistedPrice = { product: "prod_test_pro", amount: 12000, currency: "usd" };
const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: MONTHLY,
  price_test_yearly: YEARLY,
};

/**
 * A literal placeholder map, used to prove the fail-closed rule independently
 * of what the shipped constant happens to hold. Since 2026-11-23 the shipped
 * constant holds the two real CopyShelf price ids, so a test that wants to
 * exercise "unconfigured means refuse everything" must supply its own
 * placeholders rather than rely on the module's own state.
 */
const PLACEHOLDER_PRICES: Record<string, AllowlistedPrice> = {
  price_PLACEHOLDER_MONTHLY: { product: "prod_PLACEHOLDER", amount: 1200, currency: "usd" },
  price_PLACEHOLDER_YEARLY: { product: "prod_PLACEHOLDER", amount: 12000, currency: "usd" },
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

/** Issue a real reference for an account through the production code path. */
async function issuedToken(accountId: string): Promise<string> {
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);
  return issued.token;
}

/** The checkout payload the webhook expects for a granted first payment. */
function checkoutObject(overrides: Record<string, unknown> = {}, token?: string): Record<string, unknown> {
  return {
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    id: "cs_test_1",
    customer_details: { email: "merchant@example.com" },
    customer: "cus_test_1",
    subscription: "sub_test_1",
    amount_total: 1200,
    currency: "usd",
    line_items: { data: [{ price: { id: "price_test_monthly" } }] },
    ...(token ? { client_reference_id: token } : {}),
    ...overrides,
  };
}

function checkoutEvent(
  id: string,
  object: Record<string, unknown> = {},
  token?: string,
  created: number | null = 1_700_000_000,
): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "checkout.session.completed",
    data: { object: checkoutObject(object, token) },
  };
}

function invoiceEvent(
  id: string,
  object: Record<string, unknown> = {},
  created: number | null = 1_700_000_000,
): unknown {
  return {
    ...(id ? { id } : {}),
    ...(created !== null ? { created } : {}),
    type: "invoice.paid",
    data: {
      object: {
        object: "invoice",
        id: "in_test_1",
        status: "paid",
        customer: "cus_test_1",
        subscription: "sub_test_1",
        customer_email: "merchant@example.com",
        amount_paid: 1200,
        currency: "usd",
        lines: { data: [{ price: { id: "price_test_monthly" } }] },
        ...object,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// The allowlist: the fail-closed configuration gate
// ---------------------------------------------------------------------------

describe("the price allowlist (D3 §3.3)", () => {
  test("a PLACEHOLDER map is unconfigured and refuses every grant", () => {
    // The rule that must not break: a map still holding placeholders refuses
    // everything, whether or not the real ids have been supplied elsewhere.
    setCopyShelfPricesForTests(PLACEHOLDER_PRICES);
    expect(allowlistIsConfigured()).toBe(false);
    expect(allowlistedPrice("price_anything_at_all")).toBeNull();
    expect(
      verifyAllowlistedPurchase({
        priceIds: ["price_anything_at_all"],
        amount: 1200,
        currency: "usd",
      }).ok,
    ).toBe(false);
  });

  test("the shipped map is CONFIGURED with the verified live CopyShelf prices", () => {
    // The constant as it ships. These are the ids the live Payment Links sell
    // (verified 2026-11-23 against their own line items) — if this test ever
    // fails, the allowlist has drifted from what Stripe actually charges.
    setCopyShelfPricesForTests(null);
    expect(allowlistIsConfigured()).toBe(true);
    expect(Object.keys(COPY_SHELF_PRICES).sort()).toEqual([
      "price_1UTROkRjuVQmoRtwbV74dppO",
      "price_1UTROkRjuVQmoRtwcTMfvFr4",
      "price_1UhIQpLthLGuGXfz4Hryk2F9",
      "price_1UhITaLthLGuGXfzePVj7WJ9",
    ]);
    // The original product's monthly $12.00 and yearly $120.00 prices.
    expect(allowlistedPrice("price_1UTROkRjuVQmoRtwbV74dppO")).toEqual({
      product: "prod_VUQCFB6rHvr93u",
      amount: 1200,
      currency: "usd",
    });
    expect(allowlistedPrice("price_1UTROkRjuVQmoRtwcTMfvFr4")).toEqual({
      product: "prod_VUQCFB6rHvr93u",
      amount: 12000,
      currency: "usd",
    });
    expect(allowlistedPrice("price_1UhIQpLthLGuGXfz4Hryk2F9")).toEqual({
      product: "prod_VijuQO63388iyC",
      amount: 1200,
      currency: "usd",
    });
    // And nothing else is on it — including every BrandBoost price on the same
    // Stripe account.
    for (const foreign of [
      "price_1UTR81RjuVQmoRtwmYf3IJnq", // BrandBoost starter $99/mo
      "price_1UTR81RjuVQmoRtw9vbIXvQB", // BrandBoost growth $299/mo
      "price_1UTR81RjuVQmoRtw6DC9T2Ro", // BrandBoost scale $799/mo
      "price_1UTR81RjuVQmoRtwZkwj9wbp", // BrandBoost proof $49 one-off
    ]) {
      expect(allowlistedPrice(foreign)).toBeNull();
    }
  });

  test("a configured map resolves its own prices and refuses unknown ones", () => {
    expect(allowlistIsConfigured()).toBe(true);
    expect(allowlistedPrice("price_test_monthly")).toEqual(MONTHLY);
    expect(allowlistedPrice("price_not_on_the_list")).toBeNull();
  });

  test("an EMPTY allowlist configures to nothing and refuses every grant", () => {
    setCopyShelfPricesForTests({});
    expect(allowlistIsConfigured()).toBe(false);
    expect(allowlistedPrice("price_test_monthly")).toBeNull();
  });

  test("every allowlist entry field is checked: placeholder key, product, amount, currency", () => {
    const bad: [string, AllowlistedPrice][] = [
      ["price_PLACEHOLDER_X", MONTHLY],
      ["price_test_x", { ...MONTHLY, product: "prod_PLACEHOLDER" }],
      ["price_test_x", { ...MONTHLY, amount: 0 }],
      ["price_test_x", { ...MONTHLY, amount: Number.NaN }],
      ["price_test_x", { ...MONTHLY, currency: "eur" as "usd" }],
    ];
    for (const [key, value] of bad) {
      setCopyShelfPricesForTests({ [key]: value });
      expect(allowlistIsConfigured()).toBe(false);
    }
    setCopyShelfPricesForTests(TEST_PRICES);
    expect(allowlistIsConfigured()).toBe(true);
  });

  test("verifyAllowlistedPurchase: at least one price, all allowlisted, exact amount, usd", () => {
    const ok = verifyAllowlistedPurchase({
      priceIds: ["price_test_yearly"],
      amount: 12000,
      currency: "usd",
    });
    expect(ok.ok).toBe(true);

    const cases: [string, { priceIds: string[]; amount: number | null; currency: string }][] = [
      ["no price named", { priceIds: [], amount: 1200, currency: "usd" }],
      ["unknown price", { priceIds: ["price_other"], amount: 1200, currency: "usd" }],
      ["missing amount", { priceIds: ["price_test_monthly"], amount: null, currency: "usd" }],
      ["zero amount", { priceIds: ["price_test_monthly"], amount: 0, currency: "usd" }],
      ["wrong amount", { priceIds: ["price_test_monthly"], amount: 999, currency: "usd" }],
      ["non-usd", { priceIds: ["price_test_monthly"], amount: 1200, currency: "eur" }],
    ];
    for (const [name, args] of cases) {
      expect(verifyAllowlistedPurchase(args).ok, name).toBe(false);
    }
  });

  test("a payment naming prices the allowlist never sells together is refused", () => {
    expect(
      verifyAllowlistedPurchase({
        priceIds: ["price_test_monthly", "price_test_yearly"],
        amount: 1200,
        currency: "usd",
      }).ok,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issuing: signed-in account, hash-only storage, one-subscription rule
// ---------------------------------------------------------------------------

describe("issuing a purchase reference", () => {
  test("a signed-in free account gets a token; only its SHA-256 hash is stored", async () => {
    const accountId = seedAccount();
    const issued = await issuePurchaseReference(fake.sql, accountId);
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    expect(isReferenceTokenShape(issued.token)).toBe(true);
    expect(fake.purchaseReferences).toHaveLength(1);
    const row = fake.purchaseReferences[0]!;
    expect(row.reference_hash).toBe(hashReference(issued.token));
    expect(JSON.stringify(fake.purchaseReferences)).not.toContain(issued.token);
    expect(row.account_id).toBe(accountId);
    expect(row.status).toBe("issued");
    // 24 hours, not the reset flow's 60 minutes.
    const ttl = new Date(String(row.expires_at)).getTime() - new Date(String(row.issued_at)).getTime();
    expect(ttl).toBe(REFERENCE_TTL_MS);
  });

  test("an account that is already Pro is refused (duplicate checkout prevented at issue time)", async () => {
    const accountId = seedAccount({ is_pro: true, stripe_subscription_id: "sub_live" });
    const issued = await issuePurchaseReference(fake.sql, accountId);
    expect(issued.ok).toBe(false);
    if (issued.ok) return;
    expect(issued.code).toBe("already_pro");
    expect(fake.purchaseReferences).toHaveLength(0);
  });

  test("an unknown account is refused", async () => {
    const issued = await issuePurchaseReference(fake.sql, "nobody");
    expect(issued.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Spending: single-use, expiry, tamper-resistance
// ---------------------------------------------------------------------------

describe("finding and spending a reference", () => {
  test("a live issued reference resolves to its own account", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const found = await findSpendableReference(fake.sql, token);
    expect(found.state).toBe("ok");
    if (found.state !== "ok") return;
    expect(found.accountId).toBe(accountId);
  });

  test("a malformed or unknown token is unknown — tampering grants nobody", async () => {
    seedAccount();
    expect((await findSpendableReference(fake.sql, "")).state).toBe("unknown");
    expect((await findSpendableReference(fake.sql, "short")).state).toBe("unknown");
    expect((await findSpendableReference(fake.sql, "invalid characters!!!")).state).toBe("unknown");
    expect((await findSpendableReference(fake.sql, newReferenceToken())).state).toBe("unknown");
  });

  test("a reference is single-use: after the claim it reads as used", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const found = await findSpendableReference(fake.sql, token);
    if (found.state !== "ok") throw new Error("expected spendable");
    expect(await claimReference(fake.sql, found.id, "cs_test_1")).toBe(true);
    expect((await findSpendableReference(fake.sql, token)).state).toBe("used");
    // The claim is one conditional update: a second claim loses.
    expect(await claimReference(fake.sql, found.id, "cs_test_2")).toBe(false);
  });

  test("an expired reference is marked expired and never spendable", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const later = Date.now() + REFERENCE_TTL_MS + 1;
    const found = await findSpendableReference(fake.sql, token, later);
    expect(found.state).toBe("expired");
    expect(fake.purchaseReferences[0]?.status).toBe("expired");
    // Still refused afterwards, with the durable state in place.
    expect((await findSpendableReference(fake.sql, token)).state).toBe("expired");
  });

  test("a refused reference never becomes spendable again", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const found = await findSpendableReference(fake.sql, token);
    if (found.state !== "ok") throw new Error("expected spendable");
    await markReferenceRefused(fake.sql, found.id);
    expect((await findSpendableReference(fake.sql, token)).state).toBe("refused");
  });
});

// ---------------------------------------------------------------------------
// The two happy paths
// ---------------------------------------------------------------------------

describe("happy path: first payment through a reference", () => {
  test("a paid subscription checkout grants Pro on the reference's account and records the purchase", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_first", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_customer_id).toBe("cus_test_1");
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_test_1");

    // Exactly one purchase row: what was bought is now answerable.
    expect(fake.purchases).toHaveLength(1);
    const purchase = fake.purchases[0]!;
    expect(purchase.account_id).toBe(accountId);
    expect(purchase.kind).toBe("first_payment");
    expect(purchase.price_id).toBe("price_test_monthly");
    expect(purchase.product_id).toBe("prod_test_pro");
    expect(purchase.amount_paid).toBe(1200);
    expect(purchase.currency).toBe("usd");
    expect(purchase.stripe_subscription_id).toBe("sub_test_1");

    // The reference is spent once, bound to the session.
    const row = fake.purchaseReferences[0]!;
    expect(row.status).toBe("paid");
    expect(row.used_at).not.toBeNull();
    expect(row.checkout_session_id).toBe("cs_test_1");
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_first")).toBe(true);
  });

  test("the grant ignores the payer's email: an account sharing the Stripe email is not granted", async () => {
    // The heart of D3: whoever controls the email on the Stripe customer can no
    // longer grant themselves Pro. Only the reference's account is touched.
    const accountId = seedAccount();
    seedAccount({ id: "00000000-0000-4000-8000-000000000002", email: "merchant@example.com" });
    const token = await issuedToken(accountId);
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_email_trap", { customer_details: { email: "merchant@example.com" } }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[1]?.is_pro).toBe(false);
  });
});

describe("happy path: renewal matched by the stored subscription id", () => {
  test("a paid renewal invoice re-grants the account that holds the subscription", async () => {
    const accountId = seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_renewal"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.matched).toBe(1);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.purchases).toHaveLength(1);
    expect(fake.purchases[0]?.kind).toBe("renewal");
    expect(fake.purchases[0]?.account_id).toBe(accountId);
    expect(fake.purchases[0]?.stripe_invoice_id).toBe("in_test_1");
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_renewal")).toBe(true);
  });

  test("invoice.payment_succeeded is treated the same way", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const event = invoiceEvent("evt_renewal_ps") as { type: string };
    event.type = "invoice.payment_succeeded";
    const result = await applyStripeEvent(fake.sql, event);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
  });

  test("an invoice is never matched by email — even the invoice's own billing email", async () => {
    seedAccount({ email: "someone@else.org", is_pro: false });
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_email_invoice", { customer_email: "someone@else.org" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unmatched_invoice");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_email_invoice")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Every refusal: record, log, grant nothing
// ---------------------------------------------------------------------------

describe("checkout refusals (each records the event and grants nothing)", () => {
  test("absent client_reference_id", async () => {
    seedAccount();
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_noref"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("missing_purchase_reference");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_noref")).toBe(true);
    expect(fake.purchases).toHaveLength(0);
  });

  test("unknown reference (a tampered or foreign token)", async () => {
    seedAccount();
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_unknown", {}, newReferenceToken()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unknown_purchase_reference");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
  });

  test("expired reference", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    fake.purchaseReferences[0]!.expires_at = new Date(Date.now() - 1000).toISOString();
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_expired", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("expired_purchase_reference");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("already-used reference (a second payment rode one link)", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    // Simulate the first payment having spent it, and the account already Pro.
    fake.purchaseReferences[0]!.status = "paid";
    fake.purchaseReferences[0]!.used_at = new Date().toISOString();
    fake.users[0]!.is_pro = true;
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_reused", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("used_purchase_reference");
  });

  test("a price outside the allowlist is refused and grants nothing, leaving the reference spendable", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_otherprice", { line_items: { data: [{ price: { id: "price_OTHER_BUSINESS" } }] } }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(false);
    // The refusal is recorded, but the reference is NOT burned: a payment that
    // is not ours is not the buyer's fault, and the buyer it was issued to
    // still gets to complete the purchase they asked for.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_otherprice")).toBe(true);
  });

  test("an amount that does not match the allowlisted price is refused", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_wrongamount", { amount_total: 1 }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a session with no price named anywhere binds its reference and grants nothing yet (fail closed)", async () => {
    // The REAL payload shape (finding 3(a), 2026-11-25): a genuine
    // checkout.session.completed carries no line_items and the app holds no
    // Stripe API key to fetch them, so the session alone cannot prove the
    // price — and must not grant without one. What it does prove is the
    // verified reference, so the reference is bound to the session's
    // subscription and the grant waits for the invoice that carries the price.
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const object = checkoutObject({ line_items: undefined }, token);
    const result = await applyStripeEvent(fake.sql, {
      id: "evt_noprice",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: { object },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("reference_bound_awaiting_price");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    // The bind, not the grant: the reference records the subscription it was
    // spent on and stays spendable until an invoice proves the price.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
    expect(fake.purchaseReferences[0]?.stripe_subscription_id).toBe("sub_test_1");
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_noprice")).toBe(true);
  });

  test("a non-usd session is refused", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_eur", { currency: "eur" }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
  });

  test("payment_status no_payment_required is never a purchase (D2's rule in the reference path)", async () => {
    seedAccount();
    const token = await issuedToken(ACCOUNT_ID);
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_free", { payment_status: "no_payment_required" }, token),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unpaid_session");
    expect(fake.users[0]?.is_pro).toBe(false);
    // An absent payment_status cannot prove money moved either.
    const absent = checkoutObject({}, token);
    delete absent.payment_status;
    const result2 = await applyStripeEvent(fake.sql, {
      id: "evt_nops",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: { object: absent },
    });
    if (!result2.ok) return;
    expect(result2.note).toBe("unpaid_session");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a one-off (payment-mode) session grants nothing, reference or not", async () => {
    seedAccount();
    const result = await applyStripeEvent(
      fake.sql,
      checkoutEvent("evt_oneoff", { mode: "payment", subscription: undefined }, newReferenceToken()),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("one_off_payment");
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a checkout whose reference's account no longer exists grants nothing", async () => {
    const token = await issuedToken(seedAccount());
    fake.users = []; // the account vanished mid-flight
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_gone", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unknown_purchase_reference");
    expect(fake.purchases).toHaveLength(0);
  });
});

describe("invoice refusals (each records the event and grants nothing)", () => {
  test("amount_paid missing or zero", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const missing = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_amount_missing", { amount_paid: undefined }),
    );
    if (!missing.ok) return;
    expect(missing.note).toBe("unpaid_invoice");
    expect(fake.users[0]?.is_pro).toBe(true); // untouched, but also never re-granted
    expect(fake.purchases).toHaveLength(0);

    const zero = await applyStripeEvent(fake.sql, invoiceEvent("evt_amount_zero", { amount_paid: 0 }));
    if (!zero.ok) return;
    expect(zero.note).toBe("unpaid_invoice");
  });

  test("status not paid", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_draft", { status: "draft" }));
    if (!result.ok) return;
    expect(result.note).toBe("unpaid_invoice");
    expect(fake.purchases).toHaveLength(0);
  });

  test("currency not usd", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_eur_invoice", { currency: "eur", lines: { data: [{ price: { id: "price_test_monthly" } }] } }),
    );
    if (!result.ok) return;
    expect(result.note).toBe("non_usd_invoice");
    expect(fake.purchases).toHaveLength(0);
  });

  test("a line-item price outside the allowlist", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_invoice_otherprice", { lines: { data: [{ price: { id: "price_OTHER_BUSINESS" } }] } }),
    );
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_invoice_otherprice")).toBe(true);
  });

  test("no price named at all", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_invoice_noprice", { lines: { data: [] } }),
    );
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
  });

  test("an invoice with no subscription context does nothing", async () => {
    seedAccount();
    const result = await applyStripeEvent(
      fake.sql,
      invoiceEvent("evt_oneoff_invoice", { subscription: undefined, lines: { data: [] } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBeUndefined();
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The rule that must not be broken: a placeholder allowlist refuses EVERY grant
// ---------------------------------------------------------------------------

describe("with a PLACEHOLDER allowlist, every grant is refused", () => {
  beforeEach(() => {
    // A map still holding placeholders. Since 2026-11-23 the shipped constant
    // carries the real price ids, so the fail-closed rule is proved with an
    // explicit placeholder map rather than the module's own state.
    setCopyShelfPricesForTests(PLACEHOLDER_PRICES);
  });

  test("a paid checkout through a perfectly valid reference grants nothing", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_placeholder_checkout", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
    expect(fake.users[0]?.is_pro).toBe(false);
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_placeholder_checkout")).toBe(true);
    // And the reference stays spendable (the refusal is on record, not burned):
    // a payment that is not ours is not the buyer's fault, and misuse stays
    // bounded by the single-use claim and the reference expiry.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
  });

  test("a paid renewal invoice grants nothing", async () => {
    seedAccount({ is_pro: true, stripe_subscription_id: "sub_test_1" });
    const result = await applyStripeEvent(fake.sql, invoiceEvent("evt_placeholder_invoice"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("price_not_allowlisted");
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_placeholder_invoice")).toBe(true);
  });

  test("the placeholder map used here is what the fail-closed rule is about", () => {
    expect(Object.keys(PLACEHOLDER_PRICES).length).toBe(2);
    for (const key of Object.keys(PLACEHOLDER_PRICES)) {
      expect(key).toContain("PLACEHOLDER");
    }
  });
});

// ---------------------------------------------------------------------------
// The durable purchase record
// ---------------------------------------------------------------------------

describe("the purchases record", () => {
  test("one row per event: a redelivery inserts nothing the second time", async () => {
    const accountId = seedAccount({ is_pro: true });
    await insertPurchase(fake.sql, {
      accountId,
      eventId: "evt_dup_purchase",
      customerId: "cus_test_1",
      subscriptionId: "sub_test_1",
      invoiceId: "",
      productId: "prod_test_pro",
      priceId: "price_test_monthly",
      amountPaid: 1200,
      currency: "usd",
      kind: "first_payment",
      createdSeconds: 1_700_000_000,
    });
    await insertPurchase(fake.sql, {
      accountId,
      eventId: "evt_dup_purchase",
      customerId: "cus_test_1",
      subscriptionId: "sub_test_1",
      invoiceId: "",
      productId: "prod_test_pro",
      priceId: "price_test_monthly",
      amountPaid: 1200,
      currency: "usd",
      kind: "first_payment",
      createdSeconds: 1_700_000_000,
    });
    expect(fake.purchases).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The sign-in gate on startCheckout (owner decision 2026-11-19)
//
// A buyer must sign in or create an account BEFORE purchasing: no session, no
// reference, no checkout link — the purchase binds to the authenticated
// account only, and no email fallback can mint one. The handler is driven
// through mocks of its seams (the session resolver, the database handle and
// the createServerFn wrapper); issuePurchaseReference, purchases.ts and the
// handler code itself run for real against the FakeDb.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Account binding on the spend side (owner decision 2026-11-19)
// ---------------------------------------------------------------------------

describe("account binding: the payment's customer must agree with the reference", () => {
  beforeEach(() => {
    fake = new FakeDb();
    setCopyShelfPricesForTests(TEST_PRICES);
  });

  test("a checkout whose Stripe customer id belongs to ANOTHER account refuses both — nobody is granted", async () => {
    const accountA = seedAccount();
    // Account B already holds the Stripe customer id the checkout will carry:
    // the session "resolves to" B while the reference binds A.
    seedAccount({
      id: "00000000-0000-4000-8000-000000000002",
      email: "b@example.com",
      stripe_customer_id: "cus_test_1",
    });
    const token = await issuedToken(accountA);
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_cross_account", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("customer_account_conflict");
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(false); // A: not granted
    expect(fake.users[1]?.is_pro).toBe(false); // B: not granted
    expect(fake.purchases).toHaveLength(0);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_cross_account")).toBe(true);
    // The reference holder did nothing wrong: the reference stays spendable.
    expect(fake.purchaseReferences[0]?.status).toBe("issued");
  });

  test("the same checkout with no conflicting holder grants the reference's account as usual", async () => {
    const accountId = seedAccount();
    seedAccount({
      id: "00000000-0000-4000-8000-000000000002",
      email: "b@example.com",
      stripe_customer_id: "cus_someone_else",
    });
    const token = await issuedToken(accountId);
    const result = await applyStripeEvent(fake.sql, checkoutEvent("evt_agreeing", {}, token));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[1]?.is_pro).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Revocation identity (owner decision 2026-11-19): no email tier, only
// verified Stripe identifiers and this business's own purchases record
// ---------------------------------------------------------------------------

/** A customer.subscription.deleted payload carrying ONLY a billing email. */
function deletionEmailOnly(id: string, email: string, created = 1_700_000_100): unknown {
  return {
    id,
    type: "customer.subscription.deleted",
    created,
    data: {
      object: { object: "subscription", customer_email: email },
    },
  };
}

/** A charge.refunded payload carrying ONLY a billing email (full refund). */
function refundEmailOnly(id: string, email: string, created = 1_700_000_100): unknown {
  return {
    id,
    type: "charge.refunded",
    created,
    data: {
      object: {
        object: "charge",
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        billing_details: { email },
      },
    },
  };
}

describe("revocation identity: an unverifiable event changes nothing and is recorded", () => {
  beforeEach(() => {
    fake = new FakeDb();
    setCopyShelfPricesForTests(TEST_PRICES);
  });

  test("a deletion with no verifiable identifier (email only) leaves Pro untouched", async () => {
    seedAccount({ is_pro: true, email: "owner@example.com" });
    const result = await applyStripeEvent(
      fake.sql,
      deletionEmailOnly("evt_del_email_only", "owner@example.com"),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unverifiable_ownership");
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_del_email_only")).toBe(true);
  });

  test("a refund with no verifiable identifier (email only) leaves Pro untouched", async () => {
    seedAccount({ is_pro: true, email: "owner@example.com" });
    const result = await applyStripeEvent(
      fake.sql,
      refundEmailOnly("evt_refund_email_only", "owner@example.com"),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unverifiable_ownership");
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_refund_email_only")).toBe(true);
  });

  test("a deletion naming a subscription the purchases record never sold changes nothing", async () => {
    seedAccount({ is_pro: true, stripe_customer_id: "cus_test_1" });
    // No purchases row: sub_foreign was never sold by this business.
    const result = await applyStripeEvent(fake.sql, {
      id: "evt_del_unsold",
      type: "customer.subscription.deleted",
      created: 1_700_000_100,
      data: { object: { object: "subscription", id: "sub_foreign", customer: "cus_test_1" } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unverifiable_ownership");
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBeUndefined();
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_del_unsold")).toBe(true);
  });

  test("a refund naming a subscription the purchases record never sold changes nothing", async () => {
    seedAccount({ is_pro: true, stripe_customer_id: "cus_test_1" });
    const result = await applyStripeEvent(fake.sql, {
      id: "evt_refund_unsold",
      type: "charge.refunded",
      created: 1_700_000_100,
      data: {
        object: {
          object: "charge",
          amount: 1200,
          amount_refunded: 1200,
          refunded: true,
          customer: "cus_test_1",
          subscription: "sub_foreign",
          billing_details: { email: "merchant@example.com" },
        },
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.note).toBe("unverifiable_ownership");
    expect(result.applied).toBe(false);
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.stripeEvents.some((e) => e.event_id === "evt_refund_unsold")).toBe(true);
  });

  test("the gate is not over-broad: a deletion for a subscription the account DID buy still revokes", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_owned_grant", {}, token));
    expect(fake.users[0]?.is_pro).toBe(true);
    const result = await applyStripeEvent(fake.sql, {
      id: "evt_del_owned",
      type: "customer.subscription.deleted",
      created: 1_700_000_100,
      data: { object: { object: "subscription", id: "sub_test_1", customer: "cus_test_1" } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("the gate is not over-broad: a refund naming the bought subscription still revokes", async () => {
    const accountId = seedAccount();
    const token = await issuedToken(accountId);
    await applyStripeEvent(fake.sql, checkoutEvent("evt_owned_refund", {}, token));
    const result = await applyStripeEvent(fake.sql, {
      id: "evt_refund_owned",
      type: "charge.refunded",
      created: 1_700_000_100,
      data: {
        object: {
          object: "charge",
          amount: 1200,
          amount_refunded: 1200,
          refunded: true,
          customer: "cus_test_1",
          subscription: "sub_test_1",
          billing_details: { email: "merchant@example.com" },
        },
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(fake.users[0]?.is_pro).toBe(false);
  });
});
