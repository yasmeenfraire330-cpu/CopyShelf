/**
 * Shared types for the accounts core.
 *
 * Everything here is server-side only. Nothing in `src/lib/accounts` is imported
 * by a client component except the `createServerFn` wrappers in `server.ts`,
 * whose handlers never leave the server.
 */

/**
 * A tagged-template query function with the same call shape as the Neon HTTP
 * driver in `~/db` (`sql\`select ...\`` → `Promise<rows>`).
 *
 * Every data-access function takes one of these instead of reaching for the
 * global helper, which is what lets the test suite inject a fake database
 * without a Postgres server and without a production dependency.
 */
export type Sql = <T = Record<string, unknown>>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T[]>;

export type Row = Record<string, unknown>;

/** What the rest of the app is allowed to know about a signed-in user. */
export type PublicUser = {
  id: string;
  email: string;
  /** True when Stripe has told us this account paid for CopyShelf Pro. */
  isPro: boolean;
  /** ISO-8601 string — never a raw Date, so it can cross the server boundary. */
  createdAt: string;
};

/**
 * Shape of every account mutation result. Failures carry a visitor-facing
 * `message` that is already safe to render: no stack traces, no internal names.
 */
export type AuthSuccess = { ok: true; user: PublicUser };
export type AuthFailure = {
  ok: false;
  code:
    | "invalid_input"
    | "email_taken"
    | "invalid_credentials"
    | "unavailable"
    | "server_error"
    | "rate_limited";
  message: string;
};
export type AuthResult = AuthSuccess | AuthFailure;

/** A timestamp column can arrive as a Date or a string depending on the driver. */
export function toIso(value: unknown, fallback: Date = new Date()): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    return value;
  }
  if (typeof value === "number") return new Date(value).toISOString();
  return fallback.toISOString();
}
