import type { Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";
import { isValidEmail, normalizeEmail } from "~/lib/accounts/users";
import { ATTEMPT_TTL_MS, type LoginGuardDecision } from "~/lib/accounts/login-guard";

/**
 * Password-reset request throttling (audit B3) — the same guard pattern as
 * login-guard.ts, reusing the `login_attempts` table (schema.ts).
 *
 * Requesting a reset link is itself an abuse surface: a flood of requests
 * hammers the mail provider and can turn the flow into a mail-bombing vector
 * against any address. Two independent caps, both sliding windows over recorded
 * *requests* (a reset flood is not a failed sign-in, so every processed request
 * counts, known account or not):
 *
 *   - per email:  RESET_EMAIL_MAX_REQUESTS requests inside RESET_EMAIL_WINDOW_MS
 *     pause further requests for that email. One address cannot be bombed.
 *   - per IP:     RESET_IP_MAX_REQUESTS requests inside RESET_IP_WINDOW_MS pause
 *     further requests from that address, across all emails. One host cannot
 *     walk a list of addresses through the flow.
 *
 * Rows are written as `kind = 'reset'` and `success = true`:
 *
 *   - the login guard counts only `success = false` rows, so reset requests can
 *     never feed the sign-in cooldown or the sign-in IP cap (requesting a reset
 *     must not be able to lock an account's sign-in — the same isolation rule
 *     sign-up failures already follow);
 *   - a successful sign-in's failure-streak clearing deletes only
 *     `success = false` rows, so it never erases reset counts;
 *   - `kind` separates the species inside the shared table, so reset counting
 *     sees only reset rows (never sign-in successes, which also carry
 *     `success = true`).
 *
 * Anti-enumeration properties, inherited from the login guard's design:
 *
 *   - No user enumeration. The guard never looks at the users table; requests
 *     for unknown addresses are recorded and capped exactly like known ones,
 *     and a tripped cap changes nothing the visitor can observe — the handler
 *     answers the same unified success either way (the caller in server.ts
 *     owns that; it must never surface the refusal).
 *   - No permanent lockout. Refused requests are recorded nowhere, so hammering
 *     a capped email or IP cannot extend the lock; every window expires by
 *     itself (the oldest recorded request leaving the window is what unlocks).
 *   - Fail-open on the check, best-effort on the write. The limiter must never
 *     become the thing that breaks a password reset; a count failure lets the
 *     request through and the record write never fails the request.
 *
 * Pure data access — no cookies, no request, no server functions — so the whole
 * behaviour is exercisable with the fake database. Request wiring (the IP)
 * lives in server.ts, exactly as for the login guard.
 */

/** Reset requests allowed for one email inside RESET_EMAIL_WINDOW_MS. */
export const RESET_EMAIL_MAX_REQUESTS = 3;
/** Length of the per-email sliding window (1 hour). */
export const RESET_EMAIL_WINDOW_MS = 60 * 60 * 1000;
/** Reset requests allowed for one IP inside RESET_IP_WINDOW_MS, across emails. */
export const RESET_IP_MAX_REQUESTS = 20;
/** Length of the per-IP sliding window (1 hour). */
export const RESET_IP_WINDOW_MS = 60 * 60 * 1000;

/** The shared table species that marks a row as a reset-request record. */
const RESET_KIND = "reset";

type RequestCountRow = {
  email_requests: number;
  oldest_email_request: unknown;
  ip_requests: number;
  oldest_ip_request: unknown;
};

/**
 * Both per-email and per-IP counters in one round trip. The `ip` parameter may
 * be null (address unreadable): SQL `ip = null` matches no rows, so unreadable
 * addresses only ever count toward the per-email cap — a shared "unknown"
 * bucket could lock innocent strangers to one another. `'reset'` is written as
 * a SQL literal, not a parameter: the species of row is part of the statement
 * itself, which is also what lets the test fake recognise the query.
 */
async function countRecentRequests(
  db: Sql,
  email: string,
  ip: string | null,
  now: number,
): Promise<RequestCountRow> {
  const emailCutoff = new Date(now - RESET_EMAIL_WINDOW_MS).toISOString();
  const ipCutoff = new Date(now - RESET_IP_WINDOW_MS).toISOString();
  const rows = await db<RequestCountRow>`
    select
      (select count(*)::int from login_attempts
        where kind = 'reset' and email = ${email} and attempted_at > ${emailCutoff}::timestamptz) as email_requests,
      (select min(attempted_at) from login_attempts
        where kind = 'reset' and email = ${email} and attempted_at > ${emailCutoff}::timestamptz) as oldest_email_request,
      (select count(*)::int from login_attempts
        where kind = 'reset' and ip = ${ip} and attempted_at > ${ipCutoff}::timestamptz) as ip_requests,
      (select min(attempted_at) from login_attempts
        where kind = 'reset' and ip = ${ip} and attempted_at > ${ipCutoff}::timestamptz) as oldest_ip_request
  `;
  const row = rows[0];
  return {
    email_requests: Number(row?.email_requests ?? 0),
    oldest_email_request: row?.oldest_email_request ?? null,
    ip_requests: Number(row?.ip_requests ?? 0),
    oldest_ip_request: row?.oldest_ip_request ?? null,
  };
}

/** Whole minutes to wait, at least 1, so any surfaced copy never says "0 minutes". */
function minutesLeft(oldest: unknown, now: number, windowMs: number): number {
  const oldestMs = new Date(toIso(oldest, new Date(now))).getTime();
  return Math.max(1, Math.ceil((oldestMs + windowMs - now) / 60000));
}

/**
 * Whether a reset request for `email` from `ip` may run. Malformed emails are
 * allowed through: they fail validation downstream without ever being recorded,
 * and junk input is not a reset flood.
 */
export async function checkResetRequestAllowed(
  db: Sql,
  input: { email: unknown; ip: string | null },
  now: number = Date.now(),
): Promise<LoginGuardDecision> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return { allowed: true };

  let counts: RequestCountRow;
  try {
    counts = await countRecentRequests(db, email, input.ip, now);
  } catch (error) {
    console.error("[copyshelf] reset guard could not count requests — allowing the request", error);
    return { allowed: true };
  }

  if (counts.email_requests >= RESET_EMAIL_MAX_REQUESTS) {
    return {
      allowed: false,
      scope: "email",
      retryAfterMinutes: minutesLeft(counts.oldest_email_request, now, RESET_EMAIL_WINDOW_MS),
    };
  }
  if (counts.ip_requests >= RESET_IP_MAX_REQUESTS) {
    return {
      allowed: false,
      scope: "ip",
      retryAfterMinutes: minutesLeft(counts.oldest_ip_request, now, RESET_IP_WINDOW_MS),
    };
  }
  return { allowed: true };
}

/**
 * Record a reset request the handler actually processed — known account or not
 * (the response is identical either way, so the counters must be too). Requests
 * refused by the guard are never recorded, so they cannot extend a lock;
 * malformed emails are never recorded either.
 */
export async function recordResetRequest(
  db: Sql,
  input: { email: unknown; ip: string | null },
  now: number = Date.now(),
): Promise<void> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return;
  const pruneCutoff = new Date(now - ATTEMPT_TTL_MS).toISOString();
  // Success is interpolated (not a bare literal) so the column order in the
  // values list matches the statement's column list position for position —
  // the same shape the login guard's record writes use.
  const success = true;
  try {
    await db`delete from login_attempts where attempted_at < ${pruneCutoff}::timestamptz`;
    await db`
      insert into login_attempts (email, ip, success, attempted_at, kind)
      values (${email}, ${input.ip}, ${success}, ${new Date(now).toISOString()}::timestamptz, ${RESET_KIND})
    `;
  } catch (error) {
    console.error("[copyshelf] could not record password-reset request", error);
  }
}
