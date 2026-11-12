import type { PublicUser, Row, Sql } from "~/lib/accounts/types";

/**
 * Per-account daily generation allowance.
 *
 * Two ceilings, one mechanism: a free account gets DAILY_GENERATION_CAP, a Pro
 * account gets PRO_DAILY_GENERATION_CAP as an abuse guard behind the "unlimited
 * reasonable use" plan. Neither is a price and neither is presented as one —
 * they are the same kind of guard as the site-wide hourly limit. Anonymous
 * visitors are untouched by both: they stay on the in-memory per-IP limiter in
 * `~/lib/rate-limit`. This module decides which of the three applies.
 */

/** Generations a signed-in free account may save per UTC day. */
export const DAILY_GENERATION_CAP = 20;

/**
 * Fair-use guard for Pro accounts. Pro is sold as "unlimited reasonable use";
 * this ceiling exists only so one runaway account cannot run up an unbounded
 * model bill. It is 25× the free allowance and is never advertised as a cap —
 * a Pro account only ever meets it by scripting the endpoint.
 */
export const PRO_DAILY_GENERATION_CAP = 500;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Start of the current UTC day — the window the cap counts over. */
export function startOfDayUtc(now: number): Date {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Start of the next UTC day — when the allowance resets. */
export function startOfNextDayUtc(now: number): Date {
  return new Date(startOfDayUtc(now).getTime() + DAY_MS);
}

function hoursUntilReset(now: number): number {
  const msLeft = startOfNextDayUtc(now).getTime() - now;
  return Math.max(1, Math.ceil(msLeft / HOUR_MS));
}

/** Visitor-facing wording for a capped account. Every number here is real. */
export function dailyCapMessage(cap: number, now: number = Date.now()): string {
  const hours = hoursUntilReset(now);
  const wait = hours === 1 ? "about an hour" : `about ${String(hours)} hours`;
  return `You've used all ${String(cap)} generations your account gets today. Your allowance resets in ${wait}.`;
}

/** The daily allowance that applies to this account. */
export function capForUser(user: PublicUser): number {
  return user.isPro ? PRO_DAILY_GENERATION_CAP : DAILY_GENERATION_CAP;
}

/** How many generations this account has saved since the start of the UTC day. */
export async function countGenerationsToday(
  db: Sql,
  userId: string,
  now: number = Date.now(),
): Promise<number> {
  const since = startOfDayUtc(now).toISOString();
  const rows = await db<Row>`
    select count(*)::int as used from generations
    where user_id = ${userId} and created_at >= ${since}::timestamptz
  `;
  const used = Number(rows[0]?.used ?? 0);
  return Number.isFinite(used) && used > 0 ? used : 0;
}

export type AccountAllowance = {
  allowed: true;
  mode: "account";
  used: number;
  cap: number;
  remaining: number;
};

export type AnonymousAllowance = { allowed: true; mode: "anonymous" };

export type CappedAllowance = {
  allowed: false;
  mode: "account";
  used: number;
  cap: number;
  hoursUntilReset: number;
  message: string;
};

export type GenerationAllowance = AccountAllowance | AnonymousAllowance | CappedAllowance;

/**
 * The failure object the generate endpoint returns when an account's daily
 * allowance is spent. Kept as a pure helper so the exact wire shape — including
 * which plan the caller is on — is unit-testable without the model or the
 * router. `isPro` lets the UI pick the upgrade panel (free) or the plain
 * message (Pro hit its abuse guard) without a second round-trip.
 */
export type AccountCapFailure = {
  ok: false;
  code: "account_cap";
  message: string;
  used: number;
  cap: number;
  isPro: boolean;
};

export function accountCapFailure(allowance: CappedAllowance, isPro: boolean): AccountCapFailure {
  return {
    ok: false,
    code: "account_cap",
    message: allowance.message,
    used: allowance.used,
    cap: allowance.cap,
    isPro,
  };
}

export type UsageSnapshot =
  | { signedIn: true; isPro: boolean; used: number; cap: number }
  | { signedIn: false };

/**
 * Today's generation count for the caller — the data behind the
 * "X of Y used today" counter in the generator.
 *
 * Signed out (or no database, or an uncountable error): the snapshot reports
 * signed-in false so the UI shows nothing rather than a made-up number. A
 * signed-in user whose count cannot be read is reported the same way on
 * purpose: showing "0 of 20" while the counter is actually spent would invite
 * a wasted attempt, and the cap check on the endpoint is authoritative anyway.
 */
export async function usageForSession(
  db: Sql | null,
  user: PublicUser | null,
): Promise<UsageSnapshot> {
  if (!user || !db) return { signedIn: false };
  try {
    const used = await countGenerationsToday(db, user.id);
    return { signedIn: true, isPro: user.isPro, used, cap: capForUser(user) };
  } catch {
    return { signedIn: false };
  }
}

/**
 * Decide whether this caller may start a generation, before any model call.
 *
 * - Signed in: count today's saved generations and refuse the request that would
 *   exceed the cap, with the real number of hours until the reset.
 * - Signed out: no account lookup and no account limit — the caller goes on to
 *   the existing IP limiter instead.
 *
 * A database error here is surfaced to the caller on purpose: silently letting a
 * request through when the cap cannot be checked is how a bill gets run up.
 */
export async function resolveGenerationAllowance(args: {
  db: Sql | null;
  user: PublicUser | null;
  now?: number;
}): Promise<GenerationAllowance> {
  const { db, user } = args;
  const now = args.now ?? Date.now();

  if (!user) return { allowed: true, mode: "anonymous" };

  const cap = capForUser(user);
  if (!db) {
    // Should not happen: a session cannot exist without a database. Treat it as
    // capped rather than free so a broken handle never uncaps the account.
    return {
      allowed: false,
      mode: "account",
      used: cap,
      cap,
      hoursUntilReset: hoursUntilReset(now),
      message: dailyCapMessage(cap, now),
    };
  }

  const used = await countGenerationsToday(db, user.id, now);
  if (used >= cap) {
    return {
      allowed: false,
      mode: "account",
      used,
      cap,
      hoursUntilReset: hoursUntilReset(now),
      message: dailyCapMessage(cap, now),
    };
  }

  return {
    allowed: true,
    mode: "account",
    used,
    cap,
    remaining: Math.max(0, cap - used),
  };
}
