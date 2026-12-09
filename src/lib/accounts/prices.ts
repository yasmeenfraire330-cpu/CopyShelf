/**
 * The CopyShelf Pro price allowlist (D3, 2026-11-19 design §3.3).
 *
 * This constant — not a database row, not an event field — is what makes
 * another business's Stripe events inert: a grant may only name a price on
 * this list, and a price outside it is recorded and refused with no grant and
 * no revocation.
 *
 * THE RULE THAT MUST NOT BE BROKEN: an empty, missing or PLACEHOLDER allowlist
 * refuses EVERY grant. The two entries below carry the owner's real price ids,
 * which only the owner can read off the live Payment Link (the app holds no
 * Stripe API key, so this team cannot look them up). Until real ids are set
 * here, every grant is refused — a misconfiguration must fail closed, never
 * fall open, and never fall back to email matching.
 */

export type AllowlistedPrice = {
  product: string;
  /** Minor units — $12.00 monthly is 1200, $120.00 yearly is 12000. */
  amount: number;
  currency: "usd";
};

export const COPY_SHELF_PRICES: Record<string, AllowlistedPrice> = {
  // The two live CopyShelf Pro prices. Verified 2026-11-23 against the Payment
  // Links' own line items: the monthly link sells price_1UTROkRjuVQmoRtwbV74dppO
  // at 1200 usd and the yearly link price_1UTROkRjuVQmoRtwcTMfvFr4 at 12000 usd,
  // both on prod_VUQCFB6rHvr93u. Any other price — including every BrandBoost
  // price on the same Stripe account — is not here and is therefore refused.
  price_1UTROkRjuVQmoRtwbV74dppO: {
    product: "prod_VUQCFB6rHvr93u",
    amount: 1200,
    currency: "usd",
  },
  price_1UTROkRjuVQmoRtwcTMfvFr4: {
    product: "prod_VUQCFB6rHvr93u",
    amount: 12000,
    currency: "usd",
  },
  // Live CopyShelf Pro monthly price on Stripe account acct_1UhGC3LthLGuGXfz,
  // verified from a paid invoice payload.
  price_1UhIQpLthLGuGXfz4Hryk2F9: {
    product: "prod_VijuQO63388iyC",
    amount: 1200,
    currency: "usd",
  },
  // Live CopyShelf Pro yearly price on Stripe account acct_1UhGC3LthLGuGXfz,
  // $120.00/year confirmed from the live yearly payment link. The product id is
  // assumed to be the same CopyShelf Pro product as the monthly until the
  // account is readable.
  price_1UhITaLthLGuGXfzePVj7WJ9: {
    product: "prod_VijuQO63388iyC",
    amount: 12000,
    currency: "usd",
  },
};

/**
 * Whether the allowlist names only real prices. A placeholder key, a
 * placeholder product id, a non-positive or non-finite amount, a non-`usd`
 * currency, or an empty map all count as UNCONFIGURED — the grant path treats
 * an unconfigured allowlist as "refuse every grant".
 */
export function allowlistIsConfigured(map?: Record<string, AllowlistedPrice>): boolean {
  const entries = Object.entries(map ?? activeAllowlist());
  if (entries.length === 0) return false;
  return entries.every(([priceId, price]) => {
    if (!priceId.startsWith("price_") || priceId.includes("PLACEHOLDER")) return false;
    if (!price.product.startsWith("prod_") || price.product.includes("PLACEHOLDER")) return false;
    if (!Number.isFinite(price.amount) || price.amount <= 0) return false;
    return price.currency === "usd";
  });
}

/**
 * The allowlist entry for one price id, or null when the price is not
 * allowlisted — including when the allowlist is unconfigured (then EVERY id
 * resolves to null and every grant is refused).
 */
export function allowlistedPrice(priceId: string): AllowlistedPrice | null {
  if (!priceId || !allowlistIsConfigured()) return null;
  return activeAllowlist()[priceId] ?? null;
}

/**
 * Every price id named on a payment must pass this gate: at least one price id,
 * every id on the allowlist, an explicit amount that matches the allowlisted
 * price's amount, and the allowlisted currency. Anything else fails closed.
 */
export type AllowlistVerdict =
  | { ok: true; entry: AllowlistedPrice; priceId: string }
  | { ok: false; reason: string };

export function verifyAllowlistedPurchase(args: {
  priceIds: string[];
  /** Minor units from the event, or null when the event carries no amount. */
  amount: number | null;
  /** Lower-cased currency from the event, or "" when absent. */
  currency: string;
}): AllowlistVerdict {
  if (args.priceIds.length === 0) return { ok: false, reason: "no price id on the payment" };
  let entry: AllowlistedPrice | null = null;
  let priceId = "";
  for (const id of args.priceIds) {
    const found = allowlistedPrice(id);
    if (!found) return { ok: false, reason: `price ${id} is not on the allowlist` };
    if (entry && (entry.amount !== found.amount || entry.product !== found.product)) {
      return { ok: false, reason: "the payment names prices the allowlist never sells together" };
    }
    entry = found;
    priceId = id;
  }
  if (!entry) return { ok: false, reason: "no price id on the payment" };
  if (args.amount === null) return { ok: false, reason: "the payment carries no amount" };
  if (!Number.isFinite(args.amount) || args.amount <= 0) {
    return { ok: false, reason: "the payment amount is not a positive number" };
  }
  if (args.amount !== entry.amount) {
    return { ok: false, reason: `amount ${String(args.amount)} does not match the allowlisted price` };
  }
  if (args.currency !== entry.currency) {
    return { ok: false, reason: `currency ${args.currency || "(absent)"} is not ${entry.currency}` };
  }
  return { ok: true, entry, priceId };
}

// --- test seam ---------------------------------------------------------------

/**
 * Test override for the allowlist. The production module always reads the
 * constant above; only tests may swap it, and `null` restores the constant.
 * Never call this from application code — the placeholder rule above is what
 * keeps a half-configured build safe, and tests prove that rule by running
 * with the placeholder map intact.
 */
let testOverride: Record<string, AllowlistedPrice> | null = null;

/** Swap the allowlist for a test fixture, or `null` to restore the constant. */
export function setCopyShelfPricesForTests(map: Record<string, AllowlistedPrice> | null): void {
  testOverride = map;
}

function activeAllowlist(): Record<string, AllowlistedPrice> {
  return testOverride ?? COPY_SHELF_PRICES;
}
