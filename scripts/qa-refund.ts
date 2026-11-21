/**
 * QA helper for the charge.refunded handler — run from the site root with
 * DATABASE_URL in the environment. It drives a full refund through the exact
 * same applyStripeEvent the live webhook handler runs, against the real
 * database (no Stripe API calls, no test-mode objects, no charges).
 *
 *   bun scripts/qa-refund.ts grant     <email> [customerId] [subscriptionId]
 *   bun scripts/qa-refund.ts refund    <email> [partial]
 *   bun scripts/qa-refund.ts ambiguous <email>            (two subs, id-less refund)
 *   bun scripts/qa-refund.ts cleanup   <email> <eventId...>
 *
 * D3 (2026-11-19): grants require an account that signed in BEFORE paying and
 * holds a purchase reference — nothing is provisioned on payment any more, so
 * `grant` issues a reference to the EXISTING non-Pro account and applies the
 * checkout carrying it. With the shipped PLACEHOLDER allowlist every grant is
 * REFUSED (price_not_allowlisted, fail closed); grants can be observed once the
 * owner sets the two live price ids in src/lib/accounts/prices.ts.
 *
 * `refund` reads the account's stored Stripe customer id and builds a
 * correctly-shaped charge.refunded event around it (full refund, or `partial`
 * to assert Pro is preserved). `ambiguous` grants TWO subscriptions against
 * the same account (the monthly + yearly case) and then delivers the
 * real-world shape — a FULL refund naming no subscription id — asserting the
 * ambiguity gate keeps Pro. `cleanup` removes every trace — the account and
 * the recorded stripe_events rows — and reports the post-cleanup counts, which
 * must all be 0.
 */
import { sql } from "../src/db";
import { applyStripeEvent } from "../src/lib/accounts/stripe-webhook";
import { issuePurchaseReference } from "../src/lib/accounts/purchases";
import { allowlistIsConfigured, COPY_SHELF_PRICES } from "../src/lib/accounts/prices";
import type { Row, Sql } from "../src/lib/accounts/types";

// Test-mode notice: STRIPE_TEST_SECRET_KEY (sk_test_…) present means the Stripe
// test-mode round; this script makes no Stripe API calls either way.
if ((process.env.STRIPE_TEST_SECRET_KEY ?? "").startsWith("sk_test_")) {
  console.log("mode: Stripe TEST key present (STRIPE_TEST_SECRET_KEY) — noted; this script makes no Stripe API calls.");
}

const db = sql() as unknown as Sql;

const [command, emailRaw, mode] = process.argv.slice(2);
const email = (emailRaw ?? "").trim().toLowerCase();
const nowSeconds = Math.floor(Date.now() / 1000);

if (!command || !email) {
  console.error("usage: qa-refund.ts grant     <email> [customerId] [subscriptionId]");
  console.error("       qa-refund.ts refund    <email> [partial]");
  console.error("       qa-refund.ts ambiguous <email>");
  console.error("       qa-refund.ts cleanup   <email> <eventId...>");
  process.exit(1);
}

/** Same shape the webhook records; printed so cleanup can remove them. */
const stamp = nowSeconds;
const grantEventId = `evt_qa_refund_grant_${stamp}`;
const refundEventId = `evt_qa_refund_refund_${stamp}`;
const grantTwoEventId = `evt_qa_refund_grant2_${stamp}`;
const ambiguousRefundEventId = `evt_qa_refund_ambrefund_${stamp}`;

/**
 * Issue a purchase reference for an EXISTING non-Pro account — the D3
 * replacement for the old no-account provisioning grant. References are all
 * issued BEFORE any grant: the issuer refuses a Pro account, and the real
 * duplicate case is two checkouts riding references issued before either
 * completed.
 */
async function issueFor(emailArg: string): Promise<string> {
  const rows = await db<Row>`
    select id, is_pro from users where lower(email) = ${emailArg} limit 1
  `;
  const user = rows[0];
  if (!user) {
    console.error(
      `no account for ${emailArg} — under D3 a grant requires the account to exist (sign-in before payment). Create it via sign-up first.`,
    );
    process.exit(1);
  }
  if (user.is_pro === true) {
    console.error(`the account for ${emailArg} is already Pro — the reference issuer refuses a Pro account.`);
    process.exit(1);
  }
  const issued = await issuePurchaseReference(db, String(user.id));
  if (!issued.ok) {
    console.error(`reference issue failed: ${issued.code}`);
    process.exit(1);
  }
  return issued.token;
}

/** Apply one checkout event carrying a pre-issued reference. */
async function applyGrant(
  token: string,
  emailArg: string,
  customerId: string,
  subscriptionId: string,
  eventIdArg: string,
  createdOffset: number,
): Promise<void> {
  const allowlistConfigured = allowlistIsConfigured();
  const allowlisted = Object.entries(COPY_SHELF_PRICES)[0];
  const priceId = allowlistConfigured ? allowlisted[0] : "price_test_monthly";
  const amount = allowlistConfigured ? allowlisted[1].amount : 1200;
  const result = await applyStripeEvent(db, {
    id: eventIdArg,
    created: nowSeconds + createdOffset,
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: emailArg },
        customer: customerId,
        subscription: subscriptionId,
        amount_total: amount,
        currency: "usd",
        line_items: { data: [{ price: { id: priceId } }] },
        client_reference_id: token,
      },
    },
  });
  if (!result.ok) {
    console.error(`applyStripeEvent failed: ${result.reason}`);
    process.exit(1);
  }
  if (!result.applied) {
    console.error(
      `grant for ${subscriptionId} did not apply (note=${result.note ?? "(none)"}). With the PLACEHOLDER allowlist this is the fail-closed rule working — run again after the owner sets the live price ids.`,
    );
    process.exit(1);
  }
}

async function printAccount(label: string): Promise<Row | undefined> {
  const rows = await db<Row>`
    select id, email, is_pro, stripe_customer_id, stripe_subscription_id
      from users where lower(email) = ${email} limit 1
  `;
  const user = rows[0];
  console.log(
    user
      ? `${label} is_pro=${String(user.is_pro)} stripe_customer_id=${String(user.stripe_customer_id)} stripe_subscription_id=${String(user.stripe_subscription_id)}`
      : `${label} NO ACCOUNT ROW`,
  );
  return user;
}

if (command === "cleanup") {
  // Every event id the earlier commands printed, in one list.
  const eventIds = process.argv.slice(4).filter((id) => !!id.trim());
  const removedUsers = await db<Row>`
    delete from users where lower(email) = ${email} returning id
  `;
  const removedEvents = eventIds.length
    ? await db<Row>`
        delete from stripe_events where event_id = any(${eventIds}) returning event_id
      `
    : [];
  // The proof the brief asks for: after cleanup, both counts are 0.
  const leftUsers = await db<Row>`
    select count(*)::int as n from users where lower(email) = ${email}
  `;
  const leftEvents = eventIds.length
    ? await db<Row>`
        select count(*)::int as n from stripe_events where event_id = any(${eventIds})
      `
    : [{ n: 0 }];
  console.log(
    `cleanup: deleted ${String(removedUsers.length)} account row(s), ${String(removedEvents.length)} stripe_events row(s)`,
  );
  console.log(
    `cleanup verification: users rows left = ${String(leftUsers[0]?.n)}, stripe_events rows left = ${String(leftEvents[0]?.n)} (must both be 0)`,
  );
  process.exit(0);
}

if (command === "grant") {
  const token = await issueFor(email);
  await applyGrant(token, email, process.argv[4] || "cus_qa_refund", process.argv[5] || "sub_qa_refund", grantEventId, 0);
  console.log(`grant event id: ${grantEventId}`);
  await printAccount("after grant:");
  process.exit(0);
}

if (command === "refund") {
  const rows = await db<Row>`
    select id, is_pro, stripe_customer_id, stripe_subscription_id
      from users where lower(email) = ${email} limit 1
  `;
  const user = rows[0];
  if (!user) {
    console.error(`no account for ${email} — run 'provision' first`);
    process.exit(1);
  }
  const customerId = String(user.stripe_customer_id ?? "cus_qa_refund");
  const partial = mode === "partial";
  const event = {
    id: refundEventId,
    created: nowSeconds + 1,
    type: "charge.refunded",
    data: {
      object: {
        object: "charge",
        id: "ch_qa_refund",
        amount: 1200,
        amount_refunded: partial ? 600 : 1200,
        refunded: !partial,
        customer: customerId,
        billing_details: { email },
      },
    },
  };
  const result = await applyStripeEvent(db, event);
  if (!result.ok) {
    console.error(`applyStripeEvent failed: ${result.reason}`);
    process.exit(1);
  }
  console.log(`refund event id: ${refundEventId} (${partial ? "PARTIAL" : "FULL"})`);
  console.log(
    `refund result:   applied=${String(result.applied)} matched=${String(result.matched)} note=${result.note ?? "(none)"}`,
  );
  await printAccount("after refund:   ");
  process.exit(0);
}

if (command === "ambiguous") {
  const customerId = "cus_qa_ambiguous";
  // Monthly + yearly: two reference-bound grants on the SAME account, both
  // riding references issued before either completed — exactly the
  // two-payment shape that makes a refund ambiguous.
  const tokenA = await issueFor(email);
  const tokenB = await issueFor(email);
  await applyGrant(tokenA, email, customerId, "sub_qa_ambiguous_monthly", grantEventId, 0);
  await applyGrant(tokenB, email, customerId, "sub_qa_ambiguous_yearly", grantTwoEventId, 1);
  console.log(`grant event ids: ${grantEventId} ${grantTwoEventId}`);
  await printAccount("after two grants: ");

  // The real-world refund shape: FULL, and naming no subscription id.
  const result = await applyStripeEvent(db, {
    id: ambiguousRefundEventId,
    created: nowSeconds + 2,
    type: "charge.refunded",
    data: {
      object: {
        object: "charge",
        id: "ch_qa_ambiguous",
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        customer: customerId,
        billing_details: { email },
      },
    },
  });
  if (!result.ok) {
    console.error(`applyStripeEvent failed: ${result.reason}`);
    process.exit(1);
  }
  console.log(`ambiguous refund event id: ${ambiguousRefundEventId}`);
  console.log(
    `refund result:   applied=${String(result.applied)} matched=${String(result.matched)} note=${result.note ?? "(none)"}`,
  );
  const user = await printAccount("after ambiguous refund: ");
  const keptPro = user?.is_pro === true;
  console.log(
    keptPro
      ? "PASS: ambiguity gate kept Pro on an unattributable full refund (cleanup: cleanup <email> " +
        [grantEventId, grantTwoEventId, ambiguousRefundEventId].join(" ") +
        ")"
      : "FAIL: Pro was revoked on an ambiguous refund — investigate before shipping",
  );
  process.exit(keptPro ? 0 : 1);
}

console.error("unknown command");
process.exit(1);
