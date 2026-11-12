import { sql } from "~/db";
import type { Sql } from "~/lib/accounts/types";

/**
 * Server-only database handle for the accounts core.
 *
 * This is a thin adapter over the existing helper in `~/db` (Neon's HTTP driver,
 * resolved lazily from `DATABASE_URL`). It exists so every accounts function can
 * take a `Sql` argument and be unit-tested with a fake, while production keeps
 * the one driver the site already ships with — no TCP `pg` client, no new
 * dependency.
 *
 * `sql()` throws when no database is connected. Account features must never turn
 * that into a stack trace in a visitor's browser, so callers check
 * `isDatabaseConfigured()` first and degrade honestly instead.
 */
export const db: Sql = async (strings, ...values) => {
  const client = sql() as unknown as Sql;
  return client(strings, ...values);
};

/**
 * True when the process has a database connection string. The value itself is
 * never logged, returned or rendered — only this boolean.
 */
export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}
