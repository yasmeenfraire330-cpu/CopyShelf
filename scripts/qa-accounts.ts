/**
 * QA helper for the accounts feature — run from the site root with DATABASE_URL
 * in the environment. It exists so the runbook steps in ACCOUNTS.md (session
 * round trip, saved generations, daily cap) can be verified against the real
 * database without touching anything but the named QA account.
 *
 *   bun run scripts/qa-accounts.ts check  qa@example.com   # user, sessions, generations
 *   bun run scripts/qa-accounts.ts seed   qa@example.com 20 # add N generation rows for today
 *   bun run scripts/qa-accounts.ts setpro qa@example.com true|false
 *   bun run scripts/qa-accounts.ts delete qa@example.com   # remove the account (cascades)
 *
 * It never prints the connection string, a password hash or a session token.
 */
import { sql } from "../src/db";
import type { Row, Sql } from "../src/lib/accounts/types";

// Test-mode notice: STRIPE_TEST_SECRET_KEY (sk_test_…) present means the Stripe
// test-mode round; this script makes no Stripe API calls either way.
if ((process.env.STRIPE_TEST_SECRET_KEY ?? "").startsWith("sk_test_")) {
  console.log("mode: Stripe TEST key present (STRIPE_TEST_SECRET_KEY) — noted; this script makes no Stripe API calls.");
}

const db = sql() as unknown as Sql;

const [command, emailRaw, arg] = process.argv.slice(2);
const email = (emailRaw ?? "").trim().toLowerCase();

if (!command || !email) {
  console.error("usage: qa-accounts.ts check|seed|setpro|delete <email> [arg]");
  process.exit(1);
}

const userRows = await db<Row>`
  select id, email, is_pro, created_at from users where lower(email) = ${email} limit 1
`;
const user = userRows[0];

if (command === "check") {
  if (!user) {
    console.log(`no account for ${email}`);
    process.exit(0);
  }
  const sessions = await db<Row>`
    select count(*)::int as n from sessions where user_id = ${user.id}
  `;
  const generations = await db<Row>`
    select count(*)::int as total,
           count(*) filter (where created_at >= date_trunc('day', now() at time zone 'utc'))::int as today
    from generations where user_id = ${user.id}
  `;
  console.log(
    `account ${String(user.email)} id=${String(user.id).slice(0, 8)}… is_pro=${String(user.is_pro)} sessions=${String(sessions[0]?.n)} generations_total=${String(generations[0]?.total)} generations_today=${String(generations[0]?.today)}`,
  );
} else if (command === "seed") {
  if (!user) {
    console.error(`no account for ${email} — sign up first`);
    process.exit(1);
  }
  const count = Math.max(0, Math.min(2000, Number(arg ?? "0") | 0));
  if (count > 0) {
    // One statement, N rows: same jsonb shape saveGeneration writes.
    await db<Row>`
      insert into generations (user_id, inputs, outputs, created_at)
      select ${user.id},
             ${JSON.stringify({ productName: "QA cap seed", category: "QA", rawNotes: "seeded by scripts/qa-accounts.ts for the daily-cap verification", targetCustomer: "", tone: "confident", includeWords: "" })}::jsonb,
             ${JSON.stringify({ title: "QA seed row", bullets: ["a", "b", "c", "d", "e"], description: "Seeded by the QA script for the daily-cap verification. Not real product copy.", metaDescription: "QA seed row." })}::jsonb,
             now()
      from generate_series(1, ${count})
    `;
  }
  console.log(`seeded ${String(count)} generation row(s) for ${email}`);
} else if (command === "setpro") {
  if (!user) {
    console.error(`no account for ${email}`);
    process.exit(1);
  }
  await db<Row>`
    update users set is_pro = ${arg === "true"} where id = ${user.id}
  `;
  console.log(`is_pro=${arg} set for ${email}`);
} else if (command === "delete") {
  // sessions and generations cascade; this removes every trace of the account.
  const removed = await db<Row>`
    delete from users where lower(email) = ${email} returning id
  `;
  console.log(`deleted ${String(removed.length)} account row(s) for ${email}`);
} else {
  console.error("unknown command");
  process.exit(1);
}

process.exit(0);
