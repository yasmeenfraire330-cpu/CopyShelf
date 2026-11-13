/**
 * QA helper for checkout→account provisioning — run from the site root with
 * DATABASE_URL in the environment. It exercises the webhook's no-account grant
 * branch directly against the real database (no Stripe charges, no test-mode
 * objects): a synthetic but correctly-shaped checkout.session.completed event
 * goes through the exact same applyStripeEvent the live webhook handler runs.
 *
 *   bun scripts/qa-provisioning.ts provision <email> [customerId] [subscriptionId]
 *   bun scripts/qa-provisioning.ts cleanup <email> <eventId>
 *
 * `provision` prints what to verify by hand: the created user row (never the
 * password hash), the claim-token row, the claim link, and whether the claim
 * email actually went out through the real mail pipeline. `cleanup` removes
 * every trace: the account (cascades its claim token) and the recorded event,
 * so the production stripe_events log stays honest.
 */
import { sql } from "../src/db";
import { applyStripeEvent } from "../src/lib/accounts/stripe-webhook";
import { sendClaimAccountEmail } from "../src/lib/accounts/mail";
import type { Row, Sql } from "../src/lib/accounts/types";

// Test-mode notice: STRIPE_TEST_SECRET_KEY (sk_test_…) present means the Stripe
// test-mode round; this script makes no Stripe API calls either way.
if ((process.env.STRIPE_TEST_SECRET_KEY ?? "").startsWith("sk_test_")) {
  console.log("mode: Stripe TEST key present (STRIPE_TEST_SECRET_KEY) — noted; this script makes no Stripe API calls.");
}

const db = sql() as unknown as Sql;

const [command, emailRaw, customerIdArg, subscriptionIdArg] = process.argv.slice(2);
const email = (emailRaw ?? "").trim().toLowerCase();
const eventId = `evt_qa_provisioning_${Math.floor(Date.now() / 1000)}`;

if (!command || !email) {
  console.error("usage: qa-provisioning.ts provision <email> [customerId] [subscriptionId]");
  console.error("       qa-provisioning.ts cleanup  <email> <eventId>");
  process.exit(1);
}

const existing = await db<Row>`
  select id, email, is_pro from users where lower(email) = ${email} limit 1
`;

if (command === "cleanup") {
  const evtId = customerIdArg ?? "";
  const removedUsers = await db<Row>`
    delete from users where lower(email) = ${email} returning id
  `;
  const removedEvents = evtId
    ? await db<Row>`delete from stripe_events where event_id = ${evtId} returning event_id`
    : [];
  console.log(
    `cleanup: deleted ${String(removedUsers.length)} account row(s) for ${email}, ${String(removedEvents.length)} stripe_events row(s)${evtId ? ` (${evtId})` : ""}`,
  );
  process.exit(0);
}

if (command !== "provision") {
  console.error("unknown command");
  process.exit(1);
}

if (existing.length > 0) {
  console.error(
    `an account already exists for ${email} (id=${String(existing[0]?.id)}) — delete it first (scripts/qa-accounts.ts delete) so the NO-ACCOUNT branch is exercised`,
  );
  process.exit(1);
}

/** The synthetic-but-real-shaped event: completed, paid, email + ids attached. */
const event = {
  id: eventId,
  created: Math.floor(Date.now() / 1000),
  type: "checkout.session.completed",
  data: {
    object: {
      object: "checkout.session",
      status: "complete",
      payment_status: "paid",
      customer_details: { email },
      customer: customerIdArg || "cus_qa_provisioning",
      subscription: subscriptionIdArg || "sub_qa_provisioning",
    },
  },
};

/** Hand the email to the REAL mail pipeline, recording the outcome either way. */
let mailOutcome = "not attempted";
const e2eMailer = async (args: { to: string; claimLink: string }): Promise<void> => {
  try {
    await sendClaimAccountEmail(args);
    mailOutcome = "SENT via the real mail pipeline";
  } catch (error) {
    mailOutcome = `FAILED (contained): ${error instanceof Error ? error.message : String(error)}`;
  }
};

const result = await applyStripeEvent(db, event, e2eMailer);
if (!result.ok) {
  console.error(`applyStripeEvent failed: ${result.reason}`);
  process.exit(1);
}

const userRows = await db<Row>`
  select id, email, is_pro, stripe_customer_id, stripe_subscription_id, created_at
    from users where lower(email) = ${email} limit 1
`;
const user = userRows[0];
const tokenRows = user
  ? await db<Row>`
      select user_id, expires_at from password_resets where user_id = ${user.id}
    `
  : [];

console.log(`event id:       ${eventId}`);
console.log(`webhook result: applied=${String(result.applied)} matched=${String(result.matched)} provisioned=${String(result.provisioned === true)}`);
if (user) {
  console.log(`(a) user row:    id=${String(user.id)} email=${String(user.email)} is_pro=${String(user.is_pro)} stripe_customer_id=${String(user.stripe_customer_id)} stripe_subscription_id=${String(user.stripe_subscription_id)}`);
} else {
  console.log("(a) user row:    NONE (provisioning did not create an account)");
}
const claimSummary =
  tokenRows.length === 1
    ? `1 row, expires_at=${String(tokenRows[0]?.expires_at)}`
    : `${String(tokenRows.length)} rows (expected 1)`;
console.log(`(b) claim token: ${claimSummary}`);
console.log(`(c) claim email: ${mailOutcome}`);
if (result.provisioned) {
  console.log(`(d) claim link:  ${result.claimLink ?? "(none)"}`);
}
process.exit(0);
