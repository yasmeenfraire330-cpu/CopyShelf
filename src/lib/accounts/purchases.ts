import { createHash, randomBytes } from "node:crypto";

import type { Row, Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";

/**
 * Verified purchase references and the durable purchase record (D3, design
 * 2026-11-19 §3.1–3.2).
 *
 * A purchase reference is the ONLY account-binding a Pro grant may travel on.
 * The signed-in account requests one ("Upgrade"), the server issues a random
 * token, stores only its SHA-256 hash bound to `account_id`, and the buyer
 * carries the token to Stripe's hosted Payment Link as `client_reference_id`.
 * When `checkout.session.completed` arrives, the reference — not the payer's
 * email — decides which account is granted:
 *
 *   - the token is 32 random bytes, url-safe base64 (43 chars). Stripe's
 *     `client_reference_id` accepts up to 200 chars of [A-Za-z0-9_-], so the
 *     raw token rides the URL unencoded; the token itself is never stored;
 *   - single-use: the claim is one conditional UPDATE (`issued → paid`), so two
 *     racing deliveries cannot both spend one reference;
 *   - 24-hour expiry: a link sat on for a week is not a purchase in progress;
 *   - binding to `account_id` at issue time means a tampered token grants to
 *     the account that requested it, never to whoever pays with it — and a
 *     tampered token that matches nothing fails closed.
 *
 * The `purchases` table is the "what was bought" record: one row per accepted
 * payment, keyed by the Stripe event id (replay-safe) AND by the Stripe invoice
 * id — Stripe emits both invoice.paid and invoice.payment_succeeded for one
 * payment, and those carry different event ids but the same invoice id, so the
 * invoice key is what caps one payment at one row — carrying the durable
 * Stripe anchors and the allowlisted price/amount the payment named.
 */

/** A link issued and paid a week later is not a purchase in progress. */
export const REFERENCE_TTL_MS = 24 * 60 * 60 * 1000;

/** 32 random bytes, url-safe base64 — 43 chars of [A-Za-z0-9_-]. */
export function newReferenceToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Only the SHA-256 hash of a token is ever stored. */
export function hashReference(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Stripe drops an invalid `client_reference_id` silently — check the shape first. */
export function isReferenceTokenShape(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token);
}

// --- issuing -----------------------------------------------------------------

export type IssueOutcome =
  | { ok: true; token: string; expiresAt: string }
  | { ok: false; code: "no_account" | "already_pro" };

/**
 * Issue one purchase reference for a signed-in account.
 *
 * Refuses (fail closed) when the account does not exist, and when the account
 * already holds a live paid subscription — `is_pro` is the app's one active
 * paid subscription flag, and refusing here is where a duplicate checkout is
 * PREVENTED rather than merely detected (design §4, step 2). The raw token is
 * returned to the caller once; only its hash is stored.
 */
export async function issuePurchaseReference(
  db: Sql,
  accountId: string,
  now: number = Date.now(),
): Promise<IssueOutcome> {
  const account = await db<Row>`
    select id, is_pro from users where id = ${accountId}
  `;
  const row = account[0];
  if (!row) return { ok: false, code: "no_account" };
  if (row.is_pro === true) return { ok: false, code: "already_pro" };

  const token = newReferenceToken();
  const issuedAt = new Date(now);
  const expiresAt = new Date(now + REFERENCE_TTL_MS);
  await db<Row>`
    insert into purchase_references (reference_hash, account_id, issued_at, expires_at)
    values (${hashReference(token)}, ${accountId}, ${issuedAt.toISOString()}, ${expiresAt.toISOString()})
    returning id
  `;
  return { ok: true, token, expiresAt: expiresAt.toISOString() };
}

// --- lookup and spend --------------------------------------------------------

export type ReferenceLookup =
  | { state: "ok"; id: string; accountId: string }
  | { state: "unknown" }
  | { state: "expired" }
  | { state: "used" }
  | { state: "refused" };

/**
 * Look up a token handed back by Stripe and decide whether it can still grant.
 * Everything that is not a live, issued, unexpired, unused reference fails
 * closed. An expired-but-untouched reference is marked `expired` on first sight
 * so the state is durable.
 */
export async function findSpendableReference(
  db: Sql,
  token: string,
  now: number = Date.now(),
): Promise<ReferenceLookup> {
  if (!isReferenceTokenShape(token)) return { state: "unknown" };
  const rows = await db<Row>`
    select id, account_id, status, used_at, expires_at
      from purchase_references
     where reference_hash = ${hashReference(token)}
  `;
  const row = rows[0];
  if (!row) return { state: "unknown" };

  const id = String(row.id);
  const status = typeof row.status === "string" ? row.status : "";
  const usedAt = row.used_at == null ? null : new Date(String(row.used_at)).getTime();

  if (status === "refused") return { state: "refused" };
  if (status === "expired") return { state: "expired" };
  if (status === "paid" || usedAt !== null) return { state: "used" };

  const expiresAt = row.expires_at == null ? null : new Date(String(row.expires_at)).getTime();
  if (expiresAt !== null && expiresAt <= now) {
    await markReferenceExpired(db, id);
    return { state: "expired" };
  }
  if (status !== "issued") return { state: "refused" };
  const accountId = typeof row.account_id === "string" ? row.account_id : "";
  if (!accountId) return { state: "refused" };
  return { state: "ok", id, accountId };
}

/** Spend an expired-but-untouched reference so the state is durable. */
export async function markReferenceExpired(db: Sql, id: string): Promise<void> {
  await db<Row>`
    update purchase_references set status = 'expired' where id = ${id} and status = 'issued'
  `;
}

/**
 * Burn a reference when the account it is bound to vanished mid-grant. A price
 * refusal does NOT burn any more: a payment naming a price outside the
 * allowlist is not the buyer's fault, so the reference stays spendable and the
 * buyer it was issued to can still complete the purchase they asked for (the
 * single-use claim and the expiry still bound misuse). Only an `issued` row can
 * burn — a reference another delivery already granted stays `paid`.
 */
export async function markReferenceRefused(db: Sql, id: string): Promise<void> {
  await db<Row>`
    update purchase_references set status = 'refused' where id = ${id} and status = 'issued'
  `;
}

/**
 * The single-use gate: one conditional UPDATE from `issued` to `paid`. The
 * caller claims AFTER granting but BEFORE recording the event, so a lost race
 * (0 rows) means another delivery of a different event spent this reference
 * first — the buyer paid twice through one link, which is logged loudly for a
 * dashboard refund, exactly like the hosted-link duplicate case.
 */
export async function claimReference(
  db: Sql,
  id: string,
  checkoutSessionId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const rows = await db<Row>`
    update purchase_references
       set status = 'paid', used_at = ${new Date(now).toISOString()}, checkout_session_id = ${checkoutSessionId}
     where id = ${id} and status = 'issued'
    returning account_id
  `;
  return rows.length > 0;
}

// --- the checkout-time binding (finding 3(a), 2026-11-25) --------------------

/**
 * Record, on a still-spendable reference, WHICH subscription the paid checkout
 * session created.
 *
 * A real `checkout.session.completed` payload carries no `line_items` (the
 * endpoint cannot expand them; the app holds no Stripe API key), so the
 * checkout grant cannot verify a price at the session — and must not grant
 * without one. What the session does prove is the verified reference, so the
 * grant path binds it to the session's subscription instead and lets the
 * subscription's first invoice (whose line items carry the price ids) do the
 * allowlisted grant. The bind changes no status: the reference stays `issued`
 * and is claimed only when the invoice actually grants, so a foreign payment
 * bound in between cannot burn the buyer's reference (its invoice is refused
 * on the price, and the next checkout re-binds over the stale pointer).
 * Conditional on `issued` like every other reference transition; a lost bind
 * (0 rows) means another delivery spent or expired the reference mid-flight.
 */
export async function bindReferenceToSubscription(
  db: Sql,
  id: string,
  subscriptionId: string,
  checkoutSessionId: string,
): Promise<boolean> {
  const rows = await db<Row>`
    update purchase_references
       set stripe_subscription_id = ${subscriptionId}, checkout_session_id = ${checkoutSessionId}
     where id = ${id} and status = 'issued'
    returning id
  `;
  return rows.length > 0;
}

/**
 * The still-spendable reference bound to a subscription at checkout time, or
 * null. This is the invoice grant's FIRST account tier: the invoice is the
 * payload that carries the price, and the binding is the D3 account-binding
 * for the subscription the verified reference was spent on. Only `issued`
 * references answer — once claimed (granted), renewals match through the
 * stored subscription id and the purchases record like before. Expiry is
 * deliberately not re-checked here: the bind happened while the reference was
 * live, and the invoice is Stripe's proof the money moved, so a late-delivered
 * first invoice still grants the buyer who paid.
 */
export async function findReferenceBoundToSubscription(
  db: Sql,
  subscriptionId: string,
): Promise<{ id: string; accountId: string } | null> {
  if (!subscriptionId) return null;
  const rows = await db<Row>`
    select id, account_id from purchase_references
     where stripe_subscription_id = ${subscriptionId} and status = 'issued'
     order by issued_at desc
     limit 1
  `;
  const row = rows[0];
  if (!row) return null;
  const id = String(row.id);
  const accountId = typeof row.account_id === "string" ? row.account_id : "";
  if (!id || !accountId) return null;
  return { id, accountId };
}

/**
 * The single-use claim for a bound reference — the same conditional
 * `issued → paid` gate as `claimReference`, run by the invoice grant when the
 * allowlisted price is proven. It deliberately does NOT touch
 * `checkout_session_id`: the bind already recorded the session the buyer paid
 * through, and an invoice event has no session id to put there.
 */
export async function claimBoundReference(
  db: Sql,
  id: string,
  now: number = Date.now(),
): Promise<boolean> {
  const rows = await db<Row>`
    update purchase_references
       set status = 'paid', used_at = ${new Date(now).toISOString()}
     where id = ${id} and status = 'issued'
    returning account_id
  `;
  return rows.length > 0;
}

// --- the durable purchase record ---------------------------------------------

export type PurchaseRecord = {
  accountId: string;
  /** Stripe's event envelope id — unique, so one purchase per event. */
  eventId: string;
  customerId: string;
  subscriptionId: string;
  invoiceId: string;
  productId: string;
  priceId: string;
  /** Minor units, from the event. */
  amountPaid: number;
  currency: string;
  kind: "first_payment" | "renewal";
  /** Stripe's own `created` seconds — the record keeps Stripe's clock, not ours. */
  createdSeconds: number | null;
};

/**
 * Insert one accepted payment. `on conflict do nothing` with NO named target
 * makes any unique violation a no-op rather than a second row, on both keys:
 *   - `stripe_event_id` — a redelivered (or racing duplicate) event;
 *   - `stripe_invoice_id` (partial unique, where not null) — the sibling event
 *     Stripe sends for the SAME payment (invoice.paid AND
 *     invoice.payment_succeeded carry different event ids but the same invoice
 *     id), so one invoice can never be recorded as two purchases while a
 *     renewal invoice keeps its own row.
 * The stripe_events log dedups first; this is the belt-and-braces.
 */
export async function insertPurchase(db: Sql, purchase: PurchaseRecord): Promise<void> {
  const createdAt = toIso(
    purchase.createdSeconds !== null ? purchase.createdSeconds * 1000 : new Date(),
  );
  await db<Row>`
    insert into purchases (
      account_id, stripe_event_id, stripe_customer_id, stripe_subscription_id,
      stripe_invoice_id, product_id, price_id, amount_paid, currency, kind, created_at
    )
    values (
      ${purchase.accountId}, ${purchase.eventId}, ${purchase.customerId || null},
      ${purchase.subscriptionId || null}, ${purchase.invoiceId || null},
      ${purchase.productId || null}, ${purchase.priceId || null},
      ${purchase.amountPaid}, ${purchase.currency}, ${purchase.kind}, ${createdAt}
    )
    on conflict do nothing
    returning id
  `;
}
