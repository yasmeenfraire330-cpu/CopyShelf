/**
 * In-memory abuse / cost guard for the public generate endpoint.
 *
 * The generator calls a paid model and is reachable without an account, so a
 * single visitor (or a script) could otherwise burn real money. Two limits:
 *
 *   - per visitor: PER_IP_LIMIT generations inside PER_IP_WINDOW_MS
 *   - site-wide:   GLOBAL_LIMIT generations inside GLOBAL_WINDOW_MS
 *
 * Both are deliberately simple sliding windows held in process memory. Nothing
 * is persisted: a restart (every publish does one) clears every counter, and
 * multiple server instances would each keep their own. That is fine for a beta
 * with one server; per-account, database-backed caps arrive with accounts.
 */

/** Generations one visitor may start inside PER_IP_WINDOW_MS. */
export const PER_IP_LIMIT = 6;
/** Sliding window for the per-visitor limit (10 minutes). */
export const PER_IP_WINDOW_MS = 10 * 60 * 1000;
/** Generations the whole site may start inside GLOBAL_WINDOW_MS. */
export const GLOBAL_LIMIT = 200;
/** Sliding window for the site-wide ceiling (1 hour). */
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
/** Stop the per-visitor map growing without bound. */
const MAX_TRACKED_VISITORS = 5000;

export type LimitRefusal = {
  allowed: false;
  scope: "visitor" | "site";
  /** Whole minutes to wait, at least 1, so the copy never says "try again in 0 minutes". */
  retryAfterMinutes: number;
};

export type LimitDecision = { allowed: true } | LimitRefusal;

/** Timestamps of accepted generations, per visitor key. */
const visitorHits = new Map<string, number[]>();
/** Timestamps of accepted generations across the site. */
let siteHits: number[] = [];

function prune(hits: number[], now: number, windowMs: number): number[] {
  const cutoff = now - windowMs;
  let index = 0;
  while (index < hits.length && (hits[index] ?? 0) <= cutoff) index += 1;
  return index === 0 ? hits : hits.slice(index);
}

/** Drop visitors whose last hit has aged out of the window entirely. */
function pruneVisitors(now: number): void {
  if (visitorHits.size <= MAX_TRACKED_VISITORS) return;
  for (const [key, hits] of visitorHits) {
    if (hits.length === 0 || (hits[hits.length - 1] ?? 0) <= now - PER_IP_WINDOW_MS) {
      visitorHits.delete(key);
    }
    if (visitorHits.size <= MAX_TRACKED_VISITORS) return;
  }
}

function minutesUntilOldestExpires(hits: number[], now: number, windowMs: number): number {
  const oldest = hits[0];
  if (oldest === undefined) return 1;
  const msLeft = oldest + windowMs - now;
  return Math.max(1, Math.ceil(msLeft / 60000));
}

/**
 * Reserve one generation slot for `visitorKey`, or refuse with how long to wait.
 * A slot is only counted when the call is allowed, so refused requests cannot
 * extend someone's lockout.
 */
export function reserveGenerationSlot(visitorKey: string, now: number = Date.now()): LimitDecision {
  pruneVisitors(now);

  siteHits = prune(siteHits, now, GLOBAL_WINDOW_MS);
  if (siteHits.length >= GLOBAL_LIMIT) {
    return {
      allowed: false,
      scope: "site",
      retryAfterMinutes: minutesUntilOldestExpires(siteHits, now, GLOBAL_WINDOW_MS),
    };
  }

  const key = visitorKey || "unknown";
  const hits = prune(visitorHits.get(key) ?? [], now, PER_IP_WINDOW_MS);
  if (hits.length >= PER_IP_LIMIT) {
    visitorHits.set(key, hits);
    return {
      allowed: false,
      scope: "visitor",
      retryAfterMinutes: minutesUntilOldestExpires(hits, now, PER_IP_WINDOW_MS),
    };
  }

  hits.push(now);
  visitorHits.set(key, hits);
  siteHits.push(now);
  return { allowed: true };
}

/**
 * Reserve one slot against the site-wide hourly ceiling only.
 *
 * Signed-in callers are governed by their account's daily allowance rather than
 * the per-IP window, but the site-wide cost ceiling still has to hold for them —
 * one account must not be able to spend the whole site's budget.
 */
export function reserveSiteSlot(now: number = Date.now()): LimitDecision {
  siteHits = prune(siteHits, now, GLOBAL_WINDOW_MS);
  if (siteHits.length >= GLOBAL_LIMIT) {
    return {
      allowed: false,
      scope: "site",
      retryAfterMinutes: minutesUntilOldestExpires(siteHits, now, GLOBAL_WINDOW_MS),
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
export function limitSnapshot(now: number = Date.now()): { site: number; visitors: number } {
  return {
    site: prune(siteHits, now, GLOBAL_WINDOW_MS).length,
    visitors: visitorHits.size,
  };
}
