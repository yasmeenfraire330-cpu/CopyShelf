/**
 * Preview database setup: schema + synthetic accounts only.
 *
 *   bun run preview:setup
 *
 * Runs the same startup guard as the preview server (src/lib/preview/guard.ts)
 * and refuses — exit 1, nothing contacted, no string printed — when
 * `PREVIEW_DATABASE_URL` is missing, is not a valid postgres:// URL, or
 * resolves to the production host+database. Only after the guard passes does
 * this script connect, and then only to the preview database: `DATABASE_URL`
 * is set from `PREVIEW_DATABASE_URL` for this process before any query runs
 * (db.ts reads it lazily per call).
 *
 * What it does, in order:
 *   1. applies the accounts schema (users, sessions, generations) — idempotent;
 *   2. refuses to seed anything if the database already holds an account other
 *      than the synthetic ones below — this seeds an empty preview database
 *      only, never one with real accounts;
 *   3. seeds exactly two synthetic accounts and nothing else (no generations,
 *      no sessions, no real addresses):
 *        preview-free@example.com   free
 *        preview-pro@example.com    Pro (is_pro set true)
 *      Passwords are generated per run, never printed, never stored in
 *      plaintext. Re-runs skip accounts that already exist and re-assert the
 *      Pro flag.
 */
import { sql } from "../src/db";
import { passwordHasherName } from "../src/lib/accounts/password";
import { applySchema } from "../src/lib/accounts/schema";
import type { Row, Sql } from "../src/lib/accounts/types";
import { signUpUser } from "../src/lib/accounts/users";
import { evaluatePreviewDatabase } from "../src/lib/preview/guard";

const SEED_ACCOUNTS = [
  { email: "preview-free@example.com", pro: false },
  { email: "preview-pro@example.com", pro: true },
] as const;

const randomPassword = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const decision = evaluatePreviewDatabase({
  previewUrl: process.env.PREVIEW_DATABASE_URL,
  productionUrl: process.env.DATABASE_URL,
});

if (!decision.ok) {
  console.error(`Refusing to touch any database: ${decision.reason}`);
  process.exit(1);
}
if (decision.warning) console.warn(decision.warning);

process.env.DATABASE_URL = decision.databaseUrl;

const db = sql() as unknown as Sql;

try {
  await applySchema(db);
  console.log(`Schema is up to date: users, sessions, generations (password hasher: ${passwordHasherName()}).`);
} catch (error) {
  console.error("Schema failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}

let existing: Row[];
try {
  existing = await db<Row>`select email from users`;
} catch (error) {
  console.error("Could not read the users table:", error instanceof Error ? error.message : error);
  process.exit(1);
}
const seedEmails = new Set<string>(SEED_ACCOUNTS.map((account) => account.email));
const foreign = existing.map((row) => String(row.email)).filter((email) => !seedEmails.has(email));
if (foreign.length > 0) {
  console.error(
    `Refusing to seed: ${String(foreign.length)} non-synthetic account(s) already exist here. ` +
      "This script seeds an empty preview database only.",
  );
  process.exit(1);
}

for (const account of SEED_ACCOUNTS) {
  const result = await signUpUser(db, { email: account.email, password: randomPassword() });
  if (result.ok) {
    console.log(`Seeded synthetic ${account.pro ? "Pro" : "free"} account ${account.email}.`);
  } else if (result.code === "email_taken") {
    console.log(`Synthetic account ${account.email} already exists; left as is.`);
  } else {
    console.error(`Seeding ${account.email} failed: ${result.message}`);
    process.exit(1);
  }
  if (account.pro) {
    await db`update users set is_pro = true where email = ${account.email}`;
  }
}

console.log("Preview database ready: schema applied, synthetic accounts only.");
