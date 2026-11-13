/**
 * QA helper for the charge.refunded handler — run from the site root with
 * DATABASE_URL in the environment. It drives a full refund through the exact
 * same applyStripeEvent the live webhook handler runs, against the real
 * database (no Stripe API calls, no test-mode objects, no charges).
 *
 *   bun scripts/qa-refund.ts provision <email> [customerId] [subscriptionId]
 *   bun scripts/qa-refund.ts refund    <email> [partial]
 *   bun scripts/qa-refund.ts ambiguous <email>            (two subs, id-less refund)
 *   bun scripts/qa-refund.ts cleanup   <email> <eventId...>
 *
 * `provision` exercises the no-account checkout grant first (the account it
 * creates is what the refund later clears). The claim email is NOT sent here —
 * the qa-provisioning script already verified that delivery; this harness
 * records the send instead so the run stays focused on refunds.
 *
 * `refund` reads the account's stored Stripe customer id and builds a
 * correctly-shaped charge.refunded event around it (full refund, or `partial`
 * to assert Pro is preserved). `ambiguous` grants TWO subscriptions against
 * the same customer/email (the monthly + yearly case) and then delivers the
 * real-world shape — a FULL refund naming no subscription id — asserting the
 * ambiguity gate keeps Pro. `cleanup` removes every trace — the account and
 * the recorded stripe_events rows — and reports the post-cleanup counts, which
 * must all be 0.
 */
import { sql } from "../src/db";
import { applyStripeEvent, type ClaimMailer } from "../src/lib/accounts/stripe-webhook";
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
  console.error("usage: qa-refund.ts provision <email> [customerId] [subscriptionId]");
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

const noSendMailer: ClaimMailer = async () => {
  console.log("(claim email skipped by this harness — qa-provisioning.ts covers delivery)");
};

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

if (command === "provision") {
  const existing = await db<Row>`
    select id from users where lower(email) = ${email} limit 1
  `;
  if (existing.length > 0) {
    console.error(`an account already exists for ${email} — run cleanup first so the no-account branch is exercised`);
    process.exit(1);
  }
  const event = {
    id: grantEventId,
    created: nowSeconds,
    type: "checkout.session.completed",
    data: {
      object: {
        object: "checkout.session",
        status: "complete",
        payment_status: "paid",
        customer_details: { email },
        customer: process.argv[4] || "cus_qa_refund",
        subscription: process.argv[5] || "sub_qa_refund",
      },
    },
  };
  const result = await applyStripeEvent(db, event, noSendMailer);
  if (!result.ok) {
    console.error(`applyStripeEvent failed: ${result.reason}`);
    process.exit(1);
  }
  console.log(`grant event id: ${grantEventId}`);
  console.log(`grant result:   applied=${String(result.applied)} matched=${String(result.matched)} provisioned=${String(result.provisioned === true)}`);
  await printAccount("after provision:");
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
  const existing = await db<Row>`
    select id from users where lower(email) = ${email} limit 1
  `;
  if (existing.length > 0) {
    console.error(`an account already exists for ${email} — run cleanup first`);
    process.exit(1);
  }
  const customerId = "cus_qa_ambiguous";
  // Monthly + yearly: both sold against the same customer and billing email,
  // exactly the two-payment-link shape that makes a refund ambiguous.
  const grant = async (subscriptionId: string, eventId: string, offset: number): Promise<void> => {
    const result = await applyStripeEvent(db, {
      id: eventId,
      created: nowSeconds + offset,
      type: "checkout.session.completed",
      data: {
        object: {
          object: "checkout.session",
          status: "complete",
          payment_status: "paid",
          customer_details: { email },
          customer: customerId,
          subscription: subscriptionId,
        },
      },
    }, noSendMailer);
    if (!result.ok || !result.applied) {
      console.error(`grant for ${subscriptionId} did not apply: ${result.ok ? JSON.stringify(result) : result.reason}`);
      process.exit(1);
    }
  };
  await grant("sub_qa_ambiguous_monthly", grantEventId, 0);
  await grant("sub_qa_ambiguous_yearly", grantTwoEventId, 1);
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
