import type { Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";
import { isValidEmail, normalizeEmail } from "~/lib/accounts/users";
import type { RequestLogger } from "~/lib/request-log";

/**
 * Login rate limiting for CopyShelf — brute-force protection that survives
 * restarts and serves both live and local environments, because it is backed by
 * the same database the accounts core uses (table `login_attempts`, schema.ts).
 *
 * Two independent caps, both sliding windows over recorded *failures*:
 *
 *   - per email:  EMAIL_MAX_FAILURES failures inside EMAIL_COOLDOWN_MS pause
 *     further sign-in attempts for that email. This is the targeted-guessing
 *     guard: one address cannot be pummelled indefinitely.
 *   - per IP:     IP_MAX_FAILURES failures inside IP_WINDOW_MS pause further
 *     sign-in attempts from that address, across all emails. This is the spray
 *     guard: one host cannot walk a password list over many accounts.
 *
 * Safety properties the design guarantees:
 *
 *   - No user enumeration. The guard never looks at the users table and its
 *     refusal fires for unknown addresses exactly as for known ones, so a
 *     lockout confirms nothing about whether an account exists. The refusal
 *     message names only the attempt volume and the wait.
 *   - No permanent lockout. Attempts refused by the guard are recorded
 *     nowhere, so hammering a locked account does not extend the lock; every
 *     cooldown expires by itself (the oldest recorded failure leaving the
 *     window is what unlocks) and there is no manual unlock to do.
 *   - Instant refusal, no sleep. The refusal reveals nothing an attacker does
 *     not already know (their own failure count), and delaying it would only
 *     let a bot farm hold server resources with cheap rejected requests.
 *   - Fail-open on the check, best-effort on the write. If the guard's count
 *     query cannot run, sign-in proceeds and the credential check downstream
 *     keeps its own error path; if a record write fails, the sign-in result is
 *     unaffected. The limiter must never become the thing that breaks a login.
 *
 * The functions here are pure data access — no cookies, no request, no server
 * functions — so the whole behaviour is exercisable with the fake database.
 * Request wiring (the IP itself) lives in server.ts.
 */

/** Failed sign-ins allowed for one email inside EMAIL_COOLDOWN_MS. */
export const EMAIL_MAX_FAILURES = 5;
/** Length of the per-email sliding window / cooldown (15 minutes). */
export const EMAIL_COOLDOWN_MS = 15 * 60 * 1000;
/** Failed attempts allowed for one IP inside IP_WINDOW_MS, across all emails. */
export const IP_MAX_FAILURES = 30;
/** Length of the per-IP sliding window (1 hour). */
export const IP_WINDOW_MS = 60 * 60 * 1000;
/** Recorded attempts older than this are pruned opportunistically on write. */
export const ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

export type LoginGuardRefusal = {
  allowed: false;
  /** Which cap tripped — the per-email cooldown or the per-IP spray guard. */
  scope: "email" | "ip";
  /** Whole minutes to wait, at least 1, so the copy never says "0 minutes". */
  retryAfterMinutes: number;
};

export type LoginGuardDecision = { allowed: true } | LoginGuardRefusal;

/** Rows that count toward the caps: failures only. Success rows are audit. */
type CountRow = { email_fails: number; oldest_email_fail: unknown; ip_fails: number; oldest_ip_fail: unknown };

/**
 * Both per-email and per-IP counters in one round trip. The `ip` parameter may
 * be null (address unreadable): SQL `ip = null` matches no rows, so unreadable
 * addresses only ever count toward the per-email cap — a shared "unknown"
 * bucket could lock innocent strangers to one another.
 */
async function countRecentFailures(db: Sql, email: string, ip: string | null, now: number): Promise<CountRow> {
  const emailCutoff = new Date(now - EMAIL_COOLDOWN_MS).toISOString();
  const ipCutoff = new Date(now - IP_WINDOW_MS).toISOString();
  const rows = await db<CountRow>`
    select
      (select count(*)::int from login_attempts
        where success = false and email = ${email} and attempted_at > ${emailCutoff}::timestamptz) as email_fails,
      (select min(attempted_at) from login_attempts
        where success = false and email = ${email} and attempted_at > ${emailCutoff}::timestamptz) as oldest_email_fail,
      (select count(*)::int from login_attempts
        where success = false and ip = ${ip} and attempted_at > ${ipCutoff}::timestamptz) as ip_fails,
      (select min(attempted_at) from login_attempts
        where success = false and ip = ${ip} and attempted_at > ${ipCutoff}::timestamptz) as oldest_ip_fail
  `;
  const row = rows[0];
  return {
    email_fails: Number(row?.email_fails ?? 0),
    oldest_email_fail: row?.oldest_email_fail ?? null,
    ip_fails: Number(row?.ip_fails ?? 0),
    oldest_ip_fail: row?.oldest_ip_fail ?? null,
  };
}

function minutesLeft(oldest: unknown, now: number, windowMs: number): number {
  const oldestMs = new Date(toIso(oldest, new Date(now))).getTime();
  return Math.max(1, Math.ceil((oldestMs + windowMs - now) / 60000));
}

/**
 * Whether a sign-in attempt for `email` from `ip` may run. Malformed emails are
 * allowed through: they fail validation downstream without ever being recorded,
 * and junk input is not brute force.
 */
export async function checkSignInAllowed(
  db: Sql,
  input: { email: unknown; ip: string | null },
  now: number = Date.now(),
): Promise<LoginGuardDecision> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return { allowed: true };

  let counts: CountRow;
  try {
    counts = await countRecentFailures(db, email, input.ip, now);
  } catch (error) {
    console.error("[copyshelf] login guard could not count attempts — allowing the attempt", error);
    return { allowed: true };
  }

  if (counts.email_fails >= EMAIL_MAX_FAILURES) {
    return {
      allowed: false,
      scope: "email",
      retryAfterMinutes: minutesLeft(counts.oldest_email_fail, now, EMAIL_COOLDOWN_MS),
    };
  }
  if (counts.ip_fails >= IP_MAX_FAILURES) {
    return {
      allowed: false,
      scope: "ip",
      retryAfterMinutes: minutesLeft(counts.oldest_ip_fail, now, IP_WINDOW_MS),
    };
  }
  return { allowed: true };
}

/**
 * The IP half alone, for sign-up: mass account creation is an IP-scale abuse,
 * and a failed sign-up must never be able to lock sign-in for the email it
 * named (the address may belong to someone who already has the account).
 */
export async function checkSignupIpAllowed(
  db: Sql,
  input: { ip: string | null },
  now: number = Date.now(),
  log?: RequestLogger,
): Promise<LoginGuardDecision> {
  if (!input.ip) return { allowed: true };
  try {
    const ipCutoff = new Date(now - IP_WINDOW_MS).toISOString();
    const rows = await db<{ ip_fails: number; oldest_ip_fail: unknown }>`
      select
        (select count(*)::int from login_attempts
          where success = false and ip = ${input.ip} and attempted_at > ${ipCutoff}::timestamptz) as ip_fails,
        (select min(attempted_at) from login_attempts
          where success = false and ip = ${input.ip} and attempted_at > ${ipCutoff}::timestamptz) as oldest_ip_fail
    `;
    const row = rows[0];
    if (Number(row?.ip_fails ?? 0) >= IP_MAX_FAILURES) {
      return {
        allowed: false,
        scope: "ip",
        retryAfterMinutes: minutesLeft(row?.oldest_ip_fail, now, IP_WINDOW_MS),
      };
    }
    return { allowed: true };
  } catch (error) {
    if (log) log.error("login guard could not count signup attempts; allowing", error);
    else console.error("[copyshelf] login guard could not count sign-up attempts — allowing the attempt", error);
    return { allowed: true };
  }
}

/** One prune + record pass. Never throws: a logging failure must not fail a login. */
async function writeAttempt(
  db: Sql,
  email: string,
  ip: string | null,
  success: boolean,
  now: number,
  log?: RequestLogger,
): Promise<void> {
  const pruneCutoff = new Date(now - ATTEMPT_TTL_MS).toISOString();
  try {
    await db`delete from login_attempts where attempted_at < ${pruneCutoff}::timestamptz`;
    if (success) {
      // A successful sign-in clears that email's failure streak: whoever just
      // proved the password is not the one the failures were counting.
      await db`delete from login_attempts where email = ${email} and success = false`;
    }
    await db`
      insert into login_attempts (email, ip, success, attempted_at)
      values (${email}, ${ip}, ${success}, ${new Date(now).toISOString()}::timestamptz)
    `;
  } catch (error) {
    if (log) log.error("could not record login attempt", error);
    else console.error("[copyshelf] could not record login attempt", error);
  }
}

/**
 * Record a sign-in attempt the handler actually processed: `success` for an
 * accepted password, a failure for `invalid_credentials`. Attempts refused by
 * the guard are never recorded, so they cannot extend a lockout; malformed
 * input is never recorded either.
 */
export async function recordSignInAttempt(
  db: Sql,
  input: { email: unknown; ip: string | null; success: boolean },
  now: number = Date.now(),
): Promise<void> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return;
  await writeAttempt(db, email, input.ip, input.success, now);
}

/**
 * Record a failed sign-up (duplicate email) against the caller's IP only —
 * the email column stays empty, so the row can never count toward the
 * per-email sign-in cooldown.
 */
export async function recordSignupFailure(
  db: Sql,
  input: { ip: string | null },
  now: number = Date.now(),
  log?: RequestLogger,
): Promise<void> {
  await writeAttempt(db, "", input.ip, false, now, log);
}

/** Visitor-facing wording for a refusal. No account hint, no enforced numbers we don't keep. */
export function loginLockMessage(refusal: LoginGuardRefusal): string {
  const minutes = refusal.retryAfterMinutes;
  const wait = minutes === 1 ? "about a minute" : `about ${String(minutes)} minutes`;
  const target = refusal.scope === "email" ? "for this email" : "from this network";
  return `Too many failed sign-in attempts ${target}. For safety, sign-in is paused — try again in ${wait}.`;
}
