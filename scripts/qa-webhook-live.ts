/**
 * Live webhook end-to-end check.
 * 1. Signs a synthetic checkout.session.completed for a QA email with the REAL
 *    STRIPE_WEBHOOK_SECRET and delivers it to the LIVE endpoint.
 * 2. Verifies the QA account flips to is_pro=true in the production DB.
 * 3. Signs + delivers customer.subscription.deleted, verifies is_pro=false.
 * 4. Deletes the QA account.
 * Never prints the secret.
 *
 * Test-mode round: when STRIPE_TEST_SECRET_KEY (sk_test_…) is present in the
 * environment, the script runs against TEST MODE instead — it signs with
 * STRIPE_TEST_WEBHOOK_SECRET and delivers to the dev endpoint, exercising the
 * webhook's try-then-fallback branch. Only test-mode objects are used. The
 * live round (no test key in env) runs exactly as before.
 */
// Module marker: this script runs under Bun (which accepts top-level await in
// ESM), and marking it a module also keeps `tsc --noEmit` clean about it.
export {};
const TEST_MODE = (process.env.STRIPE_TEST_SECRET_KEY ?? "").startsWith("sk_test_");
const SECRET = (
  TEST_MODE ? process.env.STRIPE_TEST_WEBHOOK_SECRET : process.env.STRIPE_WEBHOOK_SECRET
) ?? "";
if (!SECRET.startsWith("whsec_")) {
  console.error(
    TEST_MODE
      ? "FAIL: STRIPE_TEST_SECRET_KEY is set (test mode) but STRIPE_TEST_WEBHOOK_SECRET is missing/invalid in env"
      : "FAIL: STRIPE_WEBHOOK_SECRET missing/invalid in env",
  );
  process.exit(1);
}
console.log(TEST_MODE ? "mode: TEST (STRIPE_TEST_SECRET_KEY present; signing with STRIPE_TEST_WEBHOOK_SECRET)" : "mode: live");
const WEBHOOK_URL = TEST_MODE
  ? "https://3e1ea26d4e607bfcfda390d3d90d53ce-dev.cto.site/api/stripe/webhook"
  : "https://3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app/api/stripe/webhook";
const EMAIL = `qa.webhook+${Date.now()}@example.com`;
const { createHmac } = await import("node:crypto");

function signedHeaders(body: string): Record<string, string> {
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
  return { "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${sig}` };
}
async function send(type: string, obj: unknown): Promise<number> {
  const body = JSON.stringify({ id: `evt_qa_${Date.now()}`, object: "event", type, data: { object: obj } });
  const res = await fetch(WEBHOOK_URL, { method: "POST", headers: signedHeaders(body), body });
  return res.status;
}
// Minimal-but-faithful event shapes, carrying the ids real Stripe events carry:
// checkout.session.completed has customer + subscription; the deleted event's
// object IS the subscription (id = subscription id, customer = customer id).
const QA_CUSTOMER = `cus_qa_live_${Date.now()}`;
const QA_SUBSCRIPTION = `sub_qa_live_${Date.now()}`;
const session = {
  object: "checkout_session",
  id: `cs_live_qa_${Date.now()}`,
  mode: "subscription",
  payment_status: "paid",
  customer: QA_CUSTOMER,
  subscription: QA_SUBSCRIPTION,
  customer_details: { email: EMAIL, name: "QA Webhook" },
  metadata: { business: "copyshelf", billing: "monthly" },
};

const s1 = await send("checkout.session.completed", session);
console.log(`checkout.session.completed -> HTTP ${s1}`);
// check via the QA CLI's own helpers is overkill; query directly through the site's db handle
const { db, isDatabaseConfigured } = await import("../src/lib/accounts/db.ts");
if (!isDatabaseConfigured()) { console.error("FAIL: no DB in env"); process.exit(1); }
// The handler only flags EXISTING accounts (never auto-creates), so create one via the real signup path first.
const { signUpUser } = await import("../src/lib/accounts/users.ts");
const created = await signUpUser(db, { email: EMAIL, password: "Qa-Webhook-2026-Pass!" });
console.log(`signup: ${"ok" in created && created.ok ? "created" : JSON.stringify(created)}`);
const before = (await db`select is_pro from users where lower(email) = ${EMAIL} limit 1`) as Array<{ is_pro: boolean }>;
console.log(`before webhook: is_pro=${before[0]?.is_pro}`);
const s0 = await send("checkout.session.completed", session);
console.log(`checkout.session.completed (after signup) -> HTTP ${s0}`);
const rows = (await db`select is_pro, stripe_customer_id, stripe_subscription_id from users where lower(email) = ${EMAIL} limit 1`) as Array<{ is_pro: boolean; stripe_customer_id: string | null; stripe_subscription_id: string | null }>;
console.log(`after completed: rows=${rows.length} is_pro=${rows[0]?.is_pro} stored customer=${rows[0]?.stripe_customer_id} subscription=${rows[0]?.stripe_subscription_id}`);

const s2 = await send("customer.subscription.deleted", { object: "subscription", id: QA_SUBSCRIPTION, customer: QA_CUSTOMER, metadata: { business: "copyshelf" } });
console.log(`customer.subscription.deleted -> HTTP ${s2}`);
const rows2 = (await db`select is_pro from users where lower(email) = ${EMAIL} limit 1`) as Array<{ is_pro: boolean }>;
console.log(`after deleted: is_pro=${rows2[0]?.is_pro}`);

await db`delete from users where lower(email) = ${EMAIL}`;
const gone = (await db`select count(*)::int as n from users where lower(email) = ${EMAIL}`) as Array<{ n: number }>;
console.log(`cleanup: remaining=${gone[0]?.n}`);
console.log(s1 === 200 && rows[0]?.is_pro === true && s2 === 200 && rows2[0]?.is_pro === false && gone[0]?.n === 0
  ? "END-TO-END: PASS"
  : "END-TO-END: FAIL");
