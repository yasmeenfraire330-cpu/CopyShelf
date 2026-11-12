/**
 * Manual accounts migration.
 *
 * The app applies this schema automatically on its first database use in each
 * process, so running this by hand is only needed to (re)create tables in a new
 * database, or to confirm a connection works before the app is live.
 *
 *   bun run migrate
 *
 * Requires DATABASE_URL to be set in the environment. It never prints the
 * connection string.
 */
import { sql } from "../src/db";
import { applySchema } from "../src/lib/accounts/schema";
import { passwordHasherName } from "../src/lib/accounts/password";
import type { Sql } from "../src/lib/accounts/types";

if (!process.env.DATABASE_URL?.trim()) {
  console.error(
    "No database is connected, so there is nothing to migrate. Connect the database first; the value is read from the environment.",
  );
  process.exit(1);
}

console.log(`Applying CopyShelf accounts schema (password hasher: ${passwordHasherName()})…`);

try {
  await applySchema(sql() as unknown as Sql);
  console.log("Schema is up to date: users, sessions, generations.");
} catch (error) {
  console.error("Migration failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}
