/**
 * Whether a signed-in account has spent its generation allowance.
 *
 * The generator's counter already reported "1 of 1 used", but the Generate
 * button stayed enabled because the button's disabled state only looked at
 * loading and configuration. This predicate is the single source of truth for
 * both the counter and the button, so the two can never disagree again.
 *
 * Deliberately conservative — it only ever disables when the answer is certain:
 *  - signed out  → false. There is no allowance to spend; the server refuses the
 *    request and explains why (sign in / sign up), so the button stays live.
 *  - unknown usage (null) or a missing/zero cap → false. We never disable on a
 *    failed lookup; the server remains the enforcement point.
 *  - Pro at 100/100 and free at 1/1 → true. That is "no allowance left".
 *
 * Pure so the rule is unit-testable; the component renders from it.
 */

export type AllowanceSnapshot = {
  signedIn: boolean;
  isPro: boolean;
  used: number;
  cap: number;
};

export function allowanceExhausted(usage: AllowanceSnapshot | null | undefined): boolean {
  if (!usage || !usage.signedIn) return false;
  if (!Number.isFinite(usage.cap) || usage.cap <= 0) return false;
  if (!Number.isFinite(usage.used)) return false;
  return usage.used >= usage.cap;
}
