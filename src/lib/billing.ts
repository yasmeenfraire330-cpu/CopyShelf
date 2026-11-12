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
 * Server-only read of the checkout configuration. Mirrors `getGeneratorStatus`
 * in generator.ts: `process.env` is read at call time inside a server handler,
 * never in client code and never from a .env file (those aren't published).
 */
export const getBillingStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<BillingStatus> => {
    const paymentLinkUrl = process.env.STRIPE_PAYMENT_LINK_URL?.trim() || null;
    const yearlyLinkUrl = process.env.STRIPE_PAYMENT_LINK_URL_YEARLY?.trim() || null;
    return { paymentLinkUrl, yearlyLinkUrl };
  },
);
