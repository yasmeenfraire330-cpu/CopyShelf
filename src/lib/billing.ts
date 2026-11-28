import { createServerFn } from "@tanstack/react-start";

export type BillingStatus = {
  /**
   * Stripe-hosted payment link for CopyShelf Pro billed monthly ($12/mo), or
   * null while checkout isn't connected yet. This is a URL the buyer is sent
   * to, not a Stripe API key — the site never holds a Stripe key; checkout
   * happens on Stripe's own hosted page.
   */
  paymentLinkUrl: string | null;
  /**
   * Stripe-hosted payment link for CopyShelf Pro billed yearly ($120/yr,
   * 2 months free). Optional: the primary Buy button works on the monthly
   * link alone; this only adds the yearly choice on the card.
   */
  yearlyLinkUrl: string | null;
};

/**
 * CHECKOUT PAUSE (owner instruction, 2026-11-23). While `true`, BOTH payment
 * links read as `null` everywhere — the pricing card renders disabled,
 * non-clickable controls — no matter what STRIPE_PAYMENT_LINK_URL /
 * STRIPE_PAYMENT_LINK_URL_YEARLY hold in the environment. The pause is a code
 * flag on purpose: it must not depend on a production secret edit, and
 * reopening checkout is exactly this one line.
 *
 * Flip this back to `false` ONLY after LB-15 is closed: a live-mode Stripe
 * webhook endpoint subscribed to all five events the handler implements
 * (`checkout.session.completed`, `invoice.paid`, `invoice.payment_succeeded`,
 * `charge.refunded`, `customer.subscription.deleted`). Until then an activated
 * link would sell something the app cannot see — a real buyer could pay and
 * receive nothing.
 */
export const CHECKOUT_PAUSED = true;

/**
 * Server-only read of the checkout configuration. Mirrors `getGeneratorStatus`
 * in generator.ts: `process.env` is read at call time inside a server handler,
 * never in client code and never from a .env file (those aren't published).
 */
export const getBillingStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<BillingStatus> => {
    // The pause wins over the environment: while the checkout pause holds, no
    // link URL is served, whatever the env vars hold.
    const paymentLinkUrl = CHECKOUT_PAUSED ? null : process.env.STRIPE_PAYMENT_LINK_URL?.trim() || null;
    const yearlyLinkUrl = CHECKOUT_PAUSED ? null : process.env.STRIPE_PAYMENT_LINK_URL_YEARLY?.trim() || null;
    return { paymentLinkUrl, yearlyLinkUrl };
  },
);

/**
 * What the pricing card's action area shows for the current visitor
 * (2026-11-13 billing-safety fix, finding 2): a signed-in customer holding an
 * active Pro subscription is NEVER shown a second buy affordance — the
 * entitlement rule is one active paid subscription per customer, and Stripe's
 * hosted payment links cannot refuse a second purchase. The card therefore
 * shows their plan instead of the checkout buttons.
 *
 *   - "loading" — the session has not resolved yet. No buy affordance is
 *     rendered: a Pro holder must not briefly see a buy button during the
 *     session round-trip.
 *   - "active" — signed in with an active Pro subscription. The card shows
 *     their plan; switching is not offered self-serve (see the billing-fixes
 *     report) — plan changes go through the documented support process, which
 *     keeps exactly one subscription in existence.
 *   - "buy" — everyone else: the normal checkout buttons.
 *
 * Pure so the decision is unit-testable; the route renders from this state.
 */
export type ProPlanActionState = "loading" | "active" | "buy";

export function proPlanActionState(args: {
  sessionLoading: boolean;
  signedIn: boolean;
  isPro: boolean;
}): ProPlanActionState {
  if (args.sessionLoading) return "loading";
  if (args.signedIn && args.isPro) return "active";
  return "buy";
}
