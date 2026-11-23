/**
 * QA helper for the D3 grant path — run from the site root with DATABASE_URL in
 * the environment. It exercises the reference-bound checkout grant through the
 * exact same applyStripeEvent the live webhook handler runs (no Stripe charges,
 * no test-mode objects).
 *
 *   bun scripts/qa-provisioning.ts grant <email> [customerId] [subscriptionId]
 *   bun scripts/qa-provisioning.ts cleanup <email> <eventId>
 *
 * D3 (2026-11-19): there is NO pay-before-signup provisioning any more — a
 * grant requires an account that signed in first and holds a purchase
 * reference. `grant` issues a reference to the EXISTING account (the issuer
 * refuses a Pro account), then applies a correctly-shaped checkout event
 * carrying it. With the shipped PLACEHOLDER allowlist every grant is REFUSED
 * (price_not_allowlisted) — that is the fail-closed rule working; a real grant
 * can only be observed once the owner sets the two live price ids in
 * src/lib/accounts/prices.ts. `cleanup` removes every trace (the account
 * cascades its references and purchases) and the recorded events.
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

const [command, emailRaw, customerIdArg, subscriptionIdArg] = process.argv.slice(2);
const email = (emailRaw ?? "").trim().toLowerCase();
const eventId = `evt_qa_grant_${Math.floor(Date.now() / 1000)}`;

if (!command || !email) {
  console.error("usage: qa-provisioning.ts grant <email> [customerId] [subscriptionId]");
  console.error("       qa-provisioning.ts cleanup <email> <eventId>");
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
    `cleanup: deleted ${String(removedUsers.length)} account row(s) for ${email} (purchase_references and purchases cascade), ${String(removedEvents.length)} stripe_events row(s)${evtId ? ` (${evtId})` : ""}`,
  );
  process.exit(0);
}

if (command !== "grant") {
  console.error("unknown command");
  process.exit(1);
}

const user = existing[0];
if (!user) {
  console.error(
    `no account for ${email} — under D3 a grant requires the account to exist (sign-in before payment). Create it via sign-up first.`,
  );
  process.exit(1);
}
if (user.is_pro === true) {
  console.error(
    `the account for ${email} is already Pro (id=${String(user.id)}) — the reference issuer refuses a Pro account (duplicate checkouts are prevented at issue time).`,
  );
  process.exit(1);
}

const allowlistConfigured = allowlistIsConfigured();
console.log(`allowlist: ${allowlistConfigured ? "configured" : "PLACEHOLDER/UNCONFIGURED — every grant is refused (fail closed)"}`);

const issued = await issuePurchaseReference(db, String(user.id));
if (!issued.ok) {
  console.error(`reference issue failed: ${issued.code}`);
  process.exit(1);
}
console.log(`reference: issued for account ${String(user.id)} (hash stored, 24h TTL)`);

/** The allowlisted price the event names — the shipped map until the owner replaces it. */
const allowlisted = Object.entries(COPY_SHELF_PRICES)[0];
const priceId = allowlistConfigured ? allowlisted[0] : "price_test_monthly";
const amount = allowlistConfigured ? allowlisted[1].amount : 1200;

/** The synthetic-but-real-shaped event: completed, paid, reference + price attached. */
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
      amount_total: amount,
      currency: "usd",
      line_items: { data: [{ price: { id: priceId } }] },
      client_reference_id: issued.token,
    },
  },
};

const result = await applyStripeEvent(db, event);
if (!result.ok) {
  console.error(`applyStripeEvent failed: ${result.reason}`);
  process.exit(1);
}

console.log(`event id:       ${eventId}`);
console.log(`webhook result: applied=${String(result.applied)} matched=${String(result.matched)} note=${result.note ?? "(none)"}`);
if (!result.applied && result.note === "price_not_allowlisted") {
  console.log(
    "(expected with the placeholder allowlist: the reference is refused and burned. Re-run after the owner sets the live price ids.)",
  );
}

const userRows = await db<Row>`
  select id, email, is_pro, stripe_customer_id, stripe_subscription_id, created_at
    from users where lower(email) = ${email} limit 1
`;
const after = userRows[0];
if (after) {
  console.log(`account:     id=${String(after.id)} is_pro=${String(after.is_pro)} stripe_customer_id=${String(after.stripe_customer_id)} stripe_subscription_id=${String(after.stripe_subscription_id)}`);
} else {
  console.log("account:     NONE (no account was provisioned — under D3 a payment never creates one)");
}
process.exit(0);
