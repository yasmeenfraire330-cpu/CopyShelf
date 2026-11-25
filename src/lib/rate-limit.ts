/**
 * Site-wide cost guard for the public generate endpoint.
 *
 * The generator calls a paid model, so one runaway account (or a script
 * driving one) could otherwise burn real money: SITE_LIMIT generations per
 * process inside SITE_WINDOW_MS, held in memory.
 *
 * There is no per-visitor limit here any more: since the free credit lives on
 * an account (one successful generation per account, ever — see
 * `~/lib/accounts/free-credit`), the endpoint refuses signed-out visitors
 * before any model call, so there is nothing per-visitor left to meter. A
 * sliding window is still deliberately simple and in-process — a restart (every
 * publish does one) clears the counter, and multiple server instances would
 * each keep their own. That is fine for a beta with one server.
 */

/** Generations the whole site may start inside SITE_WINDOW_MS. */
export const SITE_LIMIT = 200;
/** Sliding window for the site-wide ceiling (1 hour). */
export const SITE_WINDOW_MS = 60 * 60 * 1000;

export type LimitRefusal = {
  allowed: false;
  scope: "site";
  /** Whole minutes to wait, at least 1, so the copy never says "try again in 0 minutes". */
  retryAfterMinutes: number;
};

export type LimitDecision = { allowed: true } | LimitRefusal;

/** Timestamps of accepted generations across the site. */
let siteHits: number[] = [];

function prune(hits: number[], now: number, windowMs: number): number[] {
  const cutoff = now - windowMs;
  let index = 0;
  while (index < hits.length && (hits[index] ?? 0) <= cutoff) index += 1;
  return index === 0 ? hits : hits.slice(index);
}

function minutesUntilOldestExpires(hits: number[], now: number, windowMs: number): number {
  const oldest = hits[0];
  if (oldest === undefined) return 1;
  const msLeft = oldest + windowMs - now;
  return Math.max(1, Math.ceil(msLeft / 60000));
}

/**
 * Reserve one slot against the site-wide hourly ceiling.
 *
 * Signed-in callers are governed by their account's allowance (the free
 * one-generation credit, or Pro's daily guard) rather than any per-visitor
 * window, but the site-wide cost ceiling has to hold for them — one account
 * must not be able to spend the whole site's budget.
 */
export function reserveSiteSlot(now: number = Date.now()): LimitDecision {
  siteHits = prune(siteHits, now, SITE_WINDOW_MS);
  if (siteHits.length >= SITE_LIMIT) {
    return {
      allowed: false,
      scope: "site",
      retryAfterMinutes: minutesUntilOldestExpires(siteHits, now, SITE_WINDOW_MS),
    };
  }
  siteHits.push(now);
  return { allowed: true };
}

/** Visitor-facing wording for a refusal. No internal names, no numbers we don't enforce. */
export function limitMessage(refusal: LimitRefusal): string {
  const minutes = refusal.retryAfterMinutes;
  const wait = minutes === 1 ? "about a minute" : `about ${String(minutes)} minutes`;
  return `You've reached the temporary limit for now — the free beta caps heavy use so it keeps running for everyone. Please try again in ${wait}.`;
}

/** Current counters — used by server-side logs only, never sent to a browser. */
export function limitSnapshot(now: number = Date.now()): { site: number } {
  return {
    site: prune(siteHits, now, SITE_WINDOW_MS).length,
  };
}
