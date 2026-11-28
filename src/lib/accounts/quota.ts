import type { PublicUser, Row, Sql } from "~/lib/accounts/types";
import {
  FREE_CREDIT_BUSY_MESSAGE,
  FREE_GENERATION_CAP,
  inspectFreeCredit,
} from "~/lib/accounts/free-credit";

/**
 * Per-account generation allowances.
 *
 * Two different rules now, one module:
 *
 * - A FREE account gets ONE successful generation, ever — the owner rule of
 *   2026-11-25. That limit is enforced atomically by the claim in
 *   `~/lib/accounts/free-credit`; this module only adds a read-only look at
 *   the same state so a request that cannot claim still gets an honest,
 *   specific refusal, and so the usage counter shows 1 of 1 once spent.
 * - A PRO account keeps its 100/day allowance as an abuse guard behind the
 *   published 100-a-day limit, per UTC day, with the same reset-time copy as
 *   before.
 *
 * Anonymous visitors are untouched by both: since the free credit lives on an
 * account, the generate endpoint no longer writes for signed-out callers at
 * all (they get the sign-in prompt). The anonymous branch below remains the
 * module's documented contract for callers without an account.
 */

/** Fair-use guard for Pro accounts. Advertised as "100 generations a day" — keep in step with the site copy. */
export const PRO_DAILY_GENERATION_CAP = 100;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Start of the current UTC day — the window the Pro cap counts over. */
export function startOfDayUtc(now: number): Date {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Start of the next UTC day — when the Pro allowance resets. */
export function startOfNextDayUtc(now: number): Date {
  return new Date(startOfDayUtc(now).getTime() + DAY_MS);
}

function hoursUntilReset(now: number): number {
  const msLeft = startOfNextDayUtc(now).getTime() - now;
  return Math.max(1, Math.ceil(msLeft / HOUR_MS));
}

/** Visitor-facing wording for a capped Pro account. Every number here is real. */
export function dailyCapMessage(cap: number, now: number = Date.now()): string {
  const hours = hoursUntilReset(now);
  const wait = hours === 1 ? "about an hour" : `about ${String(hours)} hours`;
  return `You've used all ${String(cap)} generations your account gets today. Your allowance resets in ${wait}.`;
}

/** The allowance that applies to this account: 1 ever for free, 100/day for Pro. */
export function capForUser(user: PublicUser): number {
  return user.isPro ? PRO_DAILY_GENERATION_CAP : FREE_GENERATION_CAP;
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

/**
 * How many generations this account has saved, ever. The `generations` table
 * only holds successes (rows are written after a validated success), so this
 * is the durable "has this account generated at all" record — the same record
 * that marks accounts created before the one-generation rule as used up.
 */
export async function countGenerationsEver(db: Sql, userId: string): Promise<number> {
  const rows = await db<Row>`
    select count(*)::int as used from generations
    where user_id = ${userId}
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
  /** Only a daily allowance resets; a spent free credit never does. */
  hoursUntilReset?: number;
  message: string;
  /** Why the refusal happened — the free credit has its own two reasons. */
  reason?: "free_credit_spent" | "free_credit_busy";
};

export type GenerationAllowance = AccountAllowance | AnonymousAllowance | CappedAllowance;

/**
 * The failure object the generate endpoint returns when an account's allowance
 * is spent. Kept as a pure helper so the exact wire shape — including which
 * plan the caller is on — is unit-testable without the model or the router.
 * `isPro` lets the UI pick the upgrade panel (free credit spent, or Pro hit its
 * abuse guard) without a second round-trip.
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
 * The caller's generation count — the data behind the counter in the generator.
 *
 * Free accounts count against the one-generation rule (any successful
 * generation ever, clamped to the cap of 1 so an account created before the
 * rule with several rows still reads "1 of 1"). Pro accounts count today's
 * generations against the 100/day guard.
 *
 * Signed out (or no database, or an uncountable error): the snapshot reports
 * signed-in false so the UI shows nothing rather than a made-up number. A
 * signed-in user whose count cannot be read is reported the same way on
 * purpose: showing "0 of 1" while the credit is actually spent would invite a
 * wasted attempt, and the gate on the endpoint is authoritative anyway.
 */
export async function usageForSession(
  db: Sql | null,
  user: PublicUser | null,
): Promise<UsageSnapshot> {
  if (!user || !db) return { signedIn: false };
  try {
    if (!user.isPro) {
      const used = Math.min(await countGenerationsEver(db, user.id), FREE_GENERATION_CAP);
      return { signedIn: true, isPro: false, used, cap: FREE_GENERATION_CAP };
    }
    const used = await countGenerationsToday(db, user.id);
    return { signedIn: true, isPro: true, used, cap: PRO_DAILY_GENERATION_CAP };
  } catch {
    return { signedIn: false };
  }
}

/**
 * Decide whether this caller may start a generation, before any model call.
 *
 * - A free account: a read-only look at the one-generation credit. `spent`
 *   and `busy` are refused with the credit's own copy; `available` allows the
 *   request, which then claims the credit atomically (free-credit.ts) — the
 *   claim, not this look, is what two concurrent requests race on.
 * - A Pro account: count today's saved generations and refuse the request
 *   that would exceed the 100/day guard, with the real hours until reset.
 * - Signed out: no account lookup and no account limit — the endpoint no
 *   longer generates for signed-out visitors (they get the sign-in prompt),
 *   but callers of this module without an account keep the documented
 *   pass-through.
 *
 * A database error here is surfaced to the caller on purpose: silently letting
 * a request through when the allowance cannot be checked is how a bill gets
 * run up.
 */
export async function resolveGenerationAllowance(args: {
  db: Sql | null;
  user: PublicUser | null;
  now?: number;
}): Promise<GenerationAllowance> {
  const { db, user } = args;
  const now = args.now ?? Date.now();

  if (!user) return { allowed: true, mode: "anonymous" };

  if (!db) {
    // Should not happen: a session cannot exist without a database. Treat it
    // as refused rather than uncap the account — for free and Pro alike.
    if (!user.isPro) {
      return {
        allowed: false,
        mode: "account",
        used: 0,
        cap: FREE_GENERATION_CAP,
        message:
          "We couldn't confirm your account's free generation just now, so nothing was generated. Please try again in a moment.",
        reason: "free_credit_busy",
      };
    }
    return {
      allowed: false,
      mode: "account",
      used: PRO_DAILY_GENERATION_CAP,
      cap: PRO_DAILY_GENERATION_CAP,
      hoursUntilReset: hoursUntilReset(now),
      message: dailyCapMessage(PRO_DAILY_GENERATION_CAP, now),
    };
  }

  if (!user.isPro) {
    const state = await inspectFreeCredit(db, user.id, now);
    if (state.credit === "available") {
      return {
        allowed: true,
        mode: "account",
        used: 0,
        cap: FREE_GENERATION_CAP,
        remaining: FREE_GENERATION_CAP,
      };
    }
    return {
      allowed: false,
      mode: "account",
      used: state.credit === "spent" ? FREE_GENERATION_CAP : 0,
      cap: FREE_GENERATION_CAP,
      message: state.credit === "spent" ? state.message : FREE_CREDIT_BUSY_MESSAGE,
      reason: state.credit === "spent" ? "free_credit_spent" : "free_credit_busy",
    };
  }

  const used = await countGenerationsToday(db, user.id, now);
  if (used >= PRO_DAILY_GENERATION_CAP) {
    return {
      allowed: false,
      mode: "account",
      used,
      cap: PRO_DAILY_GENERATION_CAP,
      hoursUntilReset: hoursUntilReset(now),
      message: dailyCapMessage(PRO_DAILY_GENERATION_CAP, now),
    };
  }

  return {
    allowed: true,
    mode: "account",
    used,
    cap: PRO_DAILY_GENERATION_CAP,
    remaining: Math.max(0, PRO_DAILY_GENERATION_CAP - used),
  };
}
