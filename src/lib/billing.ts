import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import { ensureSchema } from "~/lib/accounts/schema";
import { resolveSessionUser } from "~/lib/accounts/server";
import type { IssueOutcome } from "~/lib/accounts/purchases";
import type { Sql } from "~/lib/accounts/types";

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
 * non-clickable controls and `startCheckout` refuses to issue purchase
 * references — no matter what STRIPE_PAYMENT_LINK_URL /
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
export const CHECKOUT_PAUSED = false;

let checkoutPausedForTests: boolean | null = null;

/**
 * Test hook, same pattern as `setCopyShelfPricesForTests`: the D3 sign-in
 * acceptance tests exercise the REAL gate and reference issuance, which the
 * pause does not change — it only stops the production flow while it holds.
 * Setting `false` here lifts the pause for that test file alone; production
 * always reads `CHECKOUT_PAUSED`.
 */
export function setCheckoutPausedForTests(value: boolean | null): void {
  checkoutPausedForTests = value;
}

function checkoutIsPaused(): boolean {
  return checkoutPausedForTests ?? CHECKOUT_PAUSED;
}

/**
 * Server-only read of the checkout configuration. Mirrors `getGeneratorStatus`
 * in generator.ts: `process.env` is read at call time inside a server handler,
 * never in client code and never from a .env file (those aren't published).
 */
export const getBillingStatus = createServerFn({ method: "GET" }).handler(
  async (): Promise<BillingStatus> => {
    // The pause wins over the environment: while the checkout pause holds, no
    // link URL is served, whatever the env vars hold.
    const paymentLinkUrl = checkoutIsPaused() ? null : process.env.STRIPE_PAYMENT_LINK_URL?.trim() || null;
    const yearlyLinkUrl = checkoutIsPaused() ? null : process.env.STRIPE_PAYMENT_LINK_URL_YEARLY?.trim() || null;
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

// --- startCheckout (D3): the reference-issuing upgrade flow -------------------

export type CheckoutPlan = "monthly" | "yearly";

export type StartCheckoutResult =
  | { ok: true; url: string }
  | { ok: false; code: "signin_required" | "already_pro" | "unavailable" };

function paymentLinkFor(plan: CheckoutPlan): string | null {
  // Same pause as getBillingStatus: while the checkout pause holds, no
  // checkout URL is issued and no purchase reference is minted for one.
  if (checkoutIsPaused()) return null;
  const raw =
    plan === "yearly" ? process.env.STRIPE_PAYMENT_LINK_URL_YEARLY : process.env.STRIPE_PAYMENT_LINK_URL;
  return raw?.trim() || null;
}

/** The Payment Link carries the reference as a URL parameter (up to 200 chars
 * of [A-Za-z0-9_-], which the base64url token is — no encoding needed). */
export function linkWithClientReferenceId(link: string, token: string): string {
  const separator = link.includes("?") ? "&" : "?";
  return `${link}${separator}client_reference_id=${token}`;
}

/**
 * The upgrade action's core (D3, design §4 steps 1–4): a signed-in account
 * requests checkout, the server issues a single-use purchase reference bound
 * to THAT account (hash-only, 24h expiry), and the buyer is sent to the
 * Stripe-hosted Payment Link carrying the reference as `client_reference_id`.
 *
 * Decision A (recommended default, one revert if the owner disagrees): a buyer
 * must be signed in BEFORE paying. No session → `signin_required` (the button
 * sends them to sign in); an already-Pro account is refused (one active paid
 * subscription per customer — the duplicate-checkout PREVENTION point). No
 * email is read and no email fallback exists: without a session nobody can
 * obtain a reference.
 *
 * The session user and the reference issuer arrive as parameters instead of
 * being resolved from the request, so the sign-in acceptance tests run this
 * real gate and the real issuance against a fake database with no module
 * mocks (bun's test-file load order cannot guarantee mocks register before
 * `billing.ts` is imported). The only production caller is `startCheckout`
 * below, which passes exactly what the handler resolved plus the production
 * issuer — the gate, its ordering and the issuance are unchanged.
 */
export type ReferenceIssuer = (db: Sql, accountId: string) => Promise<IssueOutcome>;
export async function startCheckoutForUser(
  db: Sql,
  user: { id: string; email: string } | null,
  plan: CheckoutPlan,
  issue: ReferenceIssuer,
): Promise<StartCheckoutResult> {
  const link = paymentLinkFor(plan);
  if (!link) return { ok: false, code: "unavailable" };
  if (!user) return { ok: false, code: "signin_required" };

  try {
    await ensureSchema(db);
    const issued = await issue(db, user.id);
    if (!issued.ok) {
      return {
        ok: false,
        code: issued.code === "already_pro" ? "already_pro" : "unavailable",
      };
    }
    console.log(
      `[copyshelf] issued a purchase reference for ${user.email} (${plan}, 24h expiry) — the token is bound to this account and never stored.`,
    );
    return { ok: true, url: linkWithClientReferenceId(link, issued.token) };
  } catch (error) {
    console.error("[copyshelf] checkout could not issue a purchase reference", error);
    return { ok: false, code: "unavailable" };
  }
}

/**
 * The production issuer. Its body exists only inside the stripped
 * `createServerFn` handler body in the client build (the function itself is
 * only referenced from there), which is what keeps purchases.ts — and its
 * `node:crypto` import — out of the browser bundle.
 */
async function issueReference(db: Sql, accountId: string): Promise<IssueOutcome> {
  // Dynamically imported: this module is in the client-bundle graph through
  // its `createServerFn` stubs, and purchases.ts is server-only
  // (`node:crypto`). The same discipline `~/lib/accounts/db` applies.
  const { issuePurchaseReference } = await import("~/lib/accounts/purchases");
  return issuePurchaseReference(db, accountId);
}

export const startCheckout = createServerFn({ method: "POST" })
  .inputValidator((data: unknown): { plan: CheckoutPlan } => {
    const plan = (data as { plan?: unknown } | null | undefined)?.plan;
    return { plan: plan === "yearly" ? "yearly" : "monthly" };
  })
  .handler(async ({ data }): Promise<StartCheckoutResult> => {
    if (!isDatabaseConfigured()) return { ok: false, code: "unavailable" };
    return startCheckoutForUser(db, await resolveSessionUser(), data.plan, issueReference);
  });
