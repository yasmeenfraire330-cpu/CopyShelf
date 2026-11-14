import { describe, expect, test } from "bun:test";

import { proPlanActionState } from "../billing";

/**
 * The pricing-card action decision (2026-11-13 billing-safety fix, finding 2):
 * a signed-in customer holding an active Pro subscription must never be shown
 * a second buy affordance — not even while the session check is in flight.
 */
describe("proPlanActionState (one active subscription per customer)", () => {
  test("signed-in Pro → active: no buy affordance", () => {
    expect(proPlanActionState({ sessionLoading: false, signedIn: true, isPro: true })).toBe("active");
  });

  test("while the session is still loading → loading: no buy affordance renders at all", () => {
    expect(proPlanActionState({ sessionLoading: true, signedIn: false, isPro: false })).toBe("loading");
  });

  test("signed-out visitor → buy", () => {
    expect(proPlanActionState({ sessionLoading: false, signedIn: false, isPro: false })).toBe("buy");
  });

  test("signed in without Pro (free account) → buy (an upgrade is a first subscription, not a duplicate)", () => {
    expect(proPlanActionState({ sessionLoading: false, signedIn: true, isPro: false })).toBe("buy");
  });
});
