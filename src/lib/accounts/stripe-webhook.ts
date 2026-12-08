import { createHmac, timingSafeEqual } from "node:crypto";

import type { Row, Sql } from "./types";
import { normalizeEmail } from "./users";
import { ensureSchema } from "./schema";
import { claimReference, claimBoundReference, bindReferenceToSubscription, findReferenceBoundToSubscription, findSpendableReference, insertPurchase, markReferenceRefused } from "./purchases";
import { verifyAllowlistedPurchase } from "./prices";

/**
 * Stripe webhook for CopyShelf Pro: turns Stripe's word into the `is_pro` flag.
 *
 * The endpoint lives at POST /api/stripe/webhook and is wired in `serve.ts`
 * (this TanStack Start build has no file-based API routes). Three invariants:
 *
 * 1. Nothing unsigned is ever accepted. The signature is verified with
 *    HMAC-SHA256 over `<timestamp>.<raw body>` using STRIPE_WEBHOOK_SECRET,
 *    exactly as Stripe signs it. When STRIPE_TEST_WEBHOOK_SECRET is also
 *    configured, a delivery that fails the live-secret check is verified once
 *    more against it (try-then-fallback) — the test-mode round needs that, and
 *    production behavior is byte-identical while it is absent. When the secret
 *    is not configured the endpoint refuses every request and says so loudly
 *    in the server log — it never falls open.
 * 2. Nothing stale is ever applied. Every processed event is recorded in the
 *    `stripe_events` table (schema.ts) with Stripe's own `created` timestamp,
 *    which gives two durable guards:
 *      - Idempotency: `event_id` is unique, so a redelivered event is a no-op.
 *      - Ordering: a grant (checkout.session.completed / a subscription-scoped
 *        invoice.paid) whose `created` is not strictly newer than the recorded
 *        deletion for the same subscription, customer or email is ignored — a
 *        replayed or late checkout/invoice event can never re-grant Pro after
 *        a cancellation. Symmetrically, a deletion whose `created` is older
 *        than a recorded grant (a late delivery of an ended subscription's
 *        deletion after a resubscription) never clears the newer grant.
 *    On a deletion the account's stored `stripe_subscription_id` is cleared,
 *    so dead subscription ids cannot anchor later events; the customer id is
 *    kept, because a resubscription reuses it and the ordering guard above
 *    decides whether its grant is fresh.
 * 3. The response body never carries event details, stack traces or
 *    configuration. Stripe only needs a status code; humans get a plain line.
 * 4. Nothing cross-mode is ever applied (2026-11-16 audit, A3): the serving
 *    layer knows which secret verified a delivery and rejects one whose
 *    `livemode` flag contradicts that secret (live secret ↔ livemode:true,
 *    test secret ↔ livemode:false) with a 400 — nothing applied, nothing
 *    recorded.
 * 5. FAIL CLOSED (2026-11-19): this endpoint applies LIVE events only. A
 *    delivery whose `livemode` is not exactly `true` — test-mode, or the flag
 *    missing altogether — is refused with a 400 before the event log or the
 *    users table is touched, whichever webhook secrets happen to be
 *    configured. A test-mode subscription must never buy real entitlement, so
 *    STRIPE_TEST_WEBHOOK_SECRET being present in production is treated as the
 *    configuration mistake it is, not as a licence to grant. Local test-mode
 *    runs opt in explicitly with STRIPE_ALLOW_TEST_EVENTS=1, which is never
 *    set in production.
 *
 * Events handled:
 *   - checkout.session.completed        → is_pro = true, granted THROUGH A
 *     VERIFIED PURCHASE REFERENCE (D3, 2026-11-19): the session's
 *     `client_reference_id` must resolve to a live, unexpired, unspent
 *     reference bound to an account, the session must say `payment_status:
 *     "paid"` (never `no_payment_required` — a $0 session is not a purchase)
 *     and be a subscription checkout, and every price the session names must
 *     be on the price allowlist (prices.ts) with the allowlisted amount and
 *     currency. A session that names NO price cannot grant — but that is the
 *     REAL payload shape (a genuine `checkout.session.completed` carries no
 *     `line_items`, and the app holds no Stripe API key to fetch them), so a
 *     price-less paid session BINDS its verified reference to the session's
 *     subscription instead (finding 3(a), 2026-11-25) and the grant moves to
 *     the subscription's first invoice whose line-item prices pass the
 *     allowlist; the reference is claimed only when that invoice grants. And
 *     because Stripe does not order the invoice against the checkout, a bind
 *     also RE-APPLIES any invoice for the same subscription that was already
 *     delivered and recorded un-granted — through the same invoice grant path,
 *     same allowlist, same single-use claim — so the buyer has Pro the moment
 *     the bind lands instead of waiting for the next renewal (option A of the
 *     invoice-before-checkout proposal, 2026-11-25; the note
 *     `first_payment_at_bind` marks a bind that granted this way). The
 *     grant lands on the REFERENCE'S account — the payer's
 *     email plays no part anywhere in this path, and no account is ever
 *     provisioned from an email (a buyer who never signed in gets no
 *     automatic Pro; the upgrade flow requires sign-in first). The event's
 *     customer/subscription ids are recorded on the granted row, so later
 *     lifecycle events can find the account without an email. A grant on an
 *     account that already holds a DIFFERENT active subscription is flagged
 *     (2026-11-13 finding-2 fix: hosted payment links cannot prevent a second
 *     charging subscription; the boolean entitlement is unchanged, the
 *     duplicate is logged for a dashboard refund).
 *   - invoice.paid / invoice.payment_succeeded → is_pro = true, matched by the
 *     account's STORED `stripe_subscription_id` — never by email — or, for the
 *     subscription a bound reference is still waiting on, by that binding
 *     (finding 3(a): the real checkout payload named no price, so the invoice
 *     — whose lines carry the price ids — is the grant), and only
 *     for invoices with `amount_paid > 0`, a `paid` status, a `usd` currency
 *     and a line-item price on the allowlist. An invoice whose subscription
 *     matches no account is recorded and refused: no grant, no provisioning.
 *     (The renewal cycle emits these; this is the belt-and-suspenders path
 *     when checkout.session.completed was missed — under D3 the missed-checkout
 *     recovery only works for subscriptions our records already anchor to an
 *     account, which is the fail-closed direction.)
 *   - customer.subscription.deleted     → ends THAT subscription's claim
 *     (matched by the stored Stripe customer/subscription id first — a real
 *     deletion event carries no email — falling back to the email when the
 *     event has one). 2026-11-13 findings-1+3 fix: the deletion is judged per
 *     subscription by its recorded cancellation time (a late delivery can no
 *     longer be dropped as stale because a DIFFERENT subscription was bought
 *     later), and Pro is never revoked while another active subscription
 *     grant exists for the account — the refund path's preservation rule now
 *     covers deletions too.
 *   - charge.refunded → a FULL refund (`amount_refunded >= amount`) clears
 *     is_pro, matched by the stored Stripe customer id first, then the stored
 *     subscription id, then the billing email — the same discipline as the
 *     deletion path. A partial refund (or one whose amounts cannot be read) is
 *     recorded and never revokes. Ordering, both ways:
 *       · a recorded grant strictly newer than the refund (the customer paid
 *         again after the money went back) makes the refund stale, exactly as
 *         for deletions;
 *       · a LATER invoice.paid legitimately re-grants Pro after a full refund —
 *         the next renewal is a real payment, not a replay — so refunds are not
 *         recorded in a way that blocks newer grants (only older ones).
 *     Pro is preserved when the same customer holds another active entitlement
 *     per our records (see `hasOtherActiveGrant`). The stored Stripe ids are
 *     NOT cleared by a refund: the subscription itself survives the refund, and
 *     a renewal invoice re-grants against the same ids.
 *   - AMBIGUITY GATE: a full refund whose payload names NO subscription id (the
 *     norm for real `charge.refunded` charges) cannot be attributed to one
 *     subscription. When the event log shows the customer holds MORE THAN ONE
 *     distinct subscription grant with no recorded revocation (monthly +
 *     yearly on one account is possible today), the refund is ambiguous — it
 *     could be either subscription or the account's whole spend. Failing the
 *     wrong read strands a paying customer (the surviving subscription only
 *     re-grants at its next renewal, up to ~12 months for a yearly), so the
 *     refund is recorded and logged loudly but Pro is NOT revoked — fail-safe
 *     toward the paying customer. A refund that DOES name a subscription id is
 *     never ambiguous: it matches that subscription directly.
 *   - customer.subscription.updated with cancel_at_period_end is deliberately
 *     NOT handled: Pro stays through the paid-through period and is removed
 *     only when the subscription actually ends (the deleted event).
 * Any other type is acknowledged with 200 so Stripe does not retry it — and
 * since the 2026-11-16 audit (A2) it is also recorded once in the event log
 * (customer/email anchors only), so every signature-accepted delivery is on
 * the durable record and its redelivery dedups.
 */

/** Stripe's own recommendation: reject replays older than five minutes. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** The one public path the webhook answers on. */
export const STRIPE_WEBHOOK_PATH = "/api/stripe/webhook";

export type SignatureVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Verify a Stripe webhook signature header against a raw payload.
 *
 * Pure so the test suite can exercise it without a request or a real secret.
 * Accepts multiple `v1=` signatures (Stripe sends several during key rollover)
 * and compares with a timing-safe equality.
 */
export function verifyStripeSignature(args: {
  payload: string;
  header: string | null | undefined;
  secret: string;
  nowSeconds?: number;
}): SignatureVerdict {
  const header = args.header?.trim() ?? "";
  if (!header) return { ok: false, reason: "missing stripe-signature header" };

  const timestamps: string[] = [];
  const candidates: string[] = [];
  for (const chunk of header.split(",")) {
    const equals = chunk.indexOf("=");
    if (equals <= 0) return { ok: false, reason: "malformed stripe-signature header" };
    const key = chunk.slice(0, equals).trim();
    const value = chunk.slice(equals + 1).trim();
    if (key === "t") timestamps.push(value);
    if (key === "v1") candidates.push(value);
  }

  if (timestamps.length !== 1 || !/^\d+$/.test(timestamps[0] ?? "")) {
    return { ok: false, reason: "missing or malformed timestamp" };
  }
  if (candidates.length === 0) return { ok: false, reason: "no v1 signature present" };

  const timestamp = Number(timestamps[0]);
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, reason: "timestamp outside tolerance" };
  }

  const expected = createHmac("sha256", args.secret)
    .update(`${timestamps[0]}.${args.payload}`)
    .digest("hex");
  const expectedBytes = Buffer.from(expected, "utf8");
  for (const candidate of candidates) {
    const candidateBytes = Buffer.from(candidate, "utf8");
    if (candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: "signature did not match" };
}

type StripeEventShape = {
  id?: unknown;
  created?: unknown;
  type?: unknown;
  data?: { object?: unknown } | unknown;
};

/**
 * Duplicate deliveries and out-of-order events are reported through `note` so
 * the endpoint can log WHY nothing was applied — a plain no-op would be
 * indistinguishable from "no account matched" in the logs.
 */
export type StripeEventNote =
  | "duplicate"
  | "stale_grant"
  | "stale_deletion"
  | "stale_refund"
  | "partial_refund"
  | "unreadable_refund"
  | "preserved_other_entitlement"
  | "ambiguous_multi_subscription"
  | "one_off_payment"
  | "duplicate_subscription_grant"
  | "unpaid_session"
  | "missing_purchase_reference"
  | "unknown_purchase_reference"
  | "expired_purchase_reference"
  | "used_purchase_reference"
  | "refused_purchase_reference"
  | "reference_bound_awaiting_price"
  | "first_payment_at_bind"
  | "price_not_allowlisted"
  | "unpaid_invoice"
  | "non_usd_invoice"
  | "unmatched_invoice"
  | "unverifiable_ownership"
  | "customer_account_conflict";

export type StripeEventResult =
  | {
      ok: true;
      applied: boolean;
      matched: number;
      note?: StripeEventNote;
      /** Present only on `ambiguous_multi_subscription`: the customer and the
       * distinct active subscription ids the ambiguity is between, for the log. */
      ambiguous?: { customerId: string; subscriptionIds: string[] };
    }
  | { ok: false; reason: string };

/** The event type that ends a subscription. No grant survives it. */
const DELETION_EVENT_TYPE = "customer.subscription.deleted";

/** The event type Stripe sends when money on a charge goes back to the buyer. */
const REFUND_EVENT_TYPE = "charge.refunded";

function eventEmail(object: Record<string, unknown>): string {
  const details = object.customer_details as { email?: unknown } | undefined;
  const fromDetails = typeof details?.email === "string" ? details.email : "";
  const direct = typeof object.customer_email === "string" ? object.customer_email : "";
  return normalizeEmail(fromDetails || direct);
}

/** The `cus_…` id Stripe attached to the event's object, or "" when absent. */
function eventCustomerId(object: Record<string, unknown>): string {
  const value = object.customer;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The subscription id on the event's object, or "" when absent.
 *
 * The field depends on the event type: a completed checkout session points at
 * the subscription it created via `subscription`, while a subscription
 * lifecycle event's object IS the subscription, so its id is the plain `id`
 * field (`subscription` does not exist on it).
 */
function eventSubscriptionId(type: string, object: Record<string, unknown>): string {
  if (type === "checkout.session.completed") {
    const value = object.subscription;
    return typeof value === "string" ? value.trim() : "";
  }
  const value = object.id;
  return typeof value === "string" ? value.trim() : "";
}

/** Event types that carry a paid invoice object. Treated identically. */
const PAID_INVOICE_TYPES = new Set(["invoice.paid", "invoice.payment_succeeded"]);

/**
 * The subscription id on a paid invoice, or "" when the invoice is not part of
 * a subscription (a one-off charge — no Pro action for those).
 *
 * Where the id lives depends on the Stripe API version: on the invoice's own
 * `subscription` field in older payloads, under `parent.subscription_details`
 * in newer ones, or on the individual invoice line items.
 */
function invoiceSubscriptionId(object: Record<string, unknown>): string {
  const top = typeof object.subscription === "string" ? object.subscription.trim() : "";
  if (top) return top;
  const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
  const viaParent =
    typeof parent?.subscription_details?.subscription === "string"
      ? parent.subscription_details.subscription.trim()
      : "";
  if (viaParent) return viaParent;
  for (const line of invoiceLineItems(object)) {
    const subscription = (line as { subscription?: unknown }).subscription;
    if (typeof subscription === "string" && subscription.trim()) return subscription.trim();
  }
  return "";
}

/** The `data` array of an invoice's `lines`, typed loosely and never throwing. */
function invoiceLineItems(object: Record<string, unknown>): Record<string, unknown>[] {
  const lines = object.lines as { data?: unknown } | undefined;
  const data = lines && typeof lines === "object" ? lines.data : undefined;
  if (!Array.isArray(data)) return [];
  return data.filter(
    (line): line is Record<string, unknown> => !!line && typeof line === "object",
  );
}

function metadataEmail(metadata: unknown): string {
  if (!metadata || typeof metadata !== "object") return "";
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (key.toLowerCase() === "email" && typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/**
 * The billing email on a paid invoice: `customer_email` first, then
 * `customer_details.email`, then an `email` entry in a line item's metadata.
 * Lowercased through the shared normaliser so the match is case-insensitive.
 */
function invoiceBillingEmail(object: Record<string, unknown>): string {
  const direct = typeof object.customer_email === "string" ? object.customer_email.trim() : "";
  if (direct) return normalizeEmail(direct);
  const details = object.customer_details as { email?: unknown } | undefined;
  const fromDetails = typeof details?.email === "string" ? details.email.trim() : "";
  if (fromDetails) return normalizeEmail(fromDetails);
  for (const line of invoiceLineItems(object)) {
    const email = metadataEmail(line.metadata);
    if (email.trim()) return normalizeEmail(email);
  }
  return "";
}

/**
 * The subscription/customer/email an event anchors to. Guard queries match a
 * recorded event when ANY anchor overlaps; an empty anchor is passed as SQL
 * NULL, which never matches (so an event without ids is guarded by the email
 * alone, and one without either is not guarded at all).
 */
type EventAnchors = { customerId: string; subscriptionId: string; email: string };

/** Stripe's unix-seconds `created` on the event envelope, or null when absent. */
function eventCreatedSeconds(shape: StripeEventShape): number | null {
  return typeof shape.created === "number" && Number.isFinite(shape.created) ? shape.created : null;
}

/** The event envelope's own id (what Stripe redelivers unchanged), or "". */
function eventIdOf(shape: StripeEventShape): string {
  return typeof shape.id === "string" ? shape.id.trim() : "";
}

/** A pg bigint (`event_created`) as unix-seconds, or null when absent/garbage. */
function toSeconds(value: unknown): number | null {
  const seconds = typeof value === "number" ? value : Number(value);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Whether a GRANT event is stale: a revocation was already recorded for the
 * same subscription, customer or email at or after this event's `created`.
 * Revocations are deletions and refunds alike: money cancelled or returned
 * before this grant's `created` means the grant cannot bring Pro back. Fails
 * closed — when the ordering cannot be established the grant is not applied.
 * A grant strictly NEWER than a recorded refund is legitimate (the renewal
 * after a refunded payment), and the guard only ever blocks older grants.
 *
 * Per-subscription attribution (2026-11-13 billing-safety fix): a grant that
 * NAMES its subscription is judged against revocations of that subscription —
 * and against revocations that name none (an id-less refund or deletion cannot
 * be pinned to a subscription, so it stays fail-closed against every grant it
 * anchors to). A revocation that names a DIFFERENT subscription says nothing
 * about this grant: cancelling the monthly must not block the yearly's renewal
 * invoice, in either delivery order.
 */
async function grantIsStale(
  db: Sql,
  anchors: EventAnchors,
  created: number | null,
): Promise<boolean> {
  const rows = await db<Row>`
    select subscription_id, customer_id, email, event_created
      from stripe_events
     where type in ('customer.subscription.deleted', 'charge.refunded')
       and (subscription_id = ${anchors.subscriptionId || null}
            or customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null})
  `;
  if (rows.length === 0) return false;
  if (created === null) return true;
  for (const row of rows) {
    const rowSubscription = typeof row.subscription_id === "string" ? row.subscription_id : "";
    if (anchors.subscriptionId && rowSubscription && rowSubscription !== anchors.subscriptionId) {
      continue;
    }
    const deletedAt = toSeconds(row.event_created);
    if (deletedAt === null || created <= deletedAt) return true;
  }
  return false;
}

/**
 * Whether a REVOCATION event (a deletion or a full refund) is stale: a grant
 * was already recorded for the same subscription, customer or email strictly
 * AFTER this revocation's `created` (the customer resubscribed before this
 * late delivery arrived). A revocation without a `created` timestamp is never
 * treated as stale — the removal signal always applies, as it did before the
 * guard existed. Shared by the deletion and refund paths so their ordering
 * rules cannot drift apart.
 *
 * This is the UN-ATTRIBUTED guard: it judges by the anchors alone, so it is
 * the right rule for a revocation that names no subscription (real charge
 * payloads, degenerate deletions). A revocation that names its subscription
 * is judged per subscription by `namedRevocationIsStale` below.
 */
async function revocationIsStale(
  db: Sql,
  anchors: EventAnchors,
  created: number | null,
): Promise<boolean> {
  if (created === null) return false;
  const rows = await db<Row>`
    select subscription_id, customer_id, email, event_created
      from stripe_events
     where type in ('checkout.session.completed', 'invoice.paid', 'invoice.payment_succeeded')
       and (subscription_id = ${anchors.subscriptionId || null}
            or customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null})
  `;
  for (const row of rows) {
    const grantedAt = toSeconds(row.event_created);
    if (grantedAt !== null && grantedAt > created) return true;
  }
  return false;
}

/**
 * Whether a revocation that NAMES its subscription is stale — judged by the
 * recorded cancellation time against the grants OF THAT SUBSCRIPTION, never by
 * delivery timing (2026-11-13 billing-safety fix for finding 3).
 *
 * Under the previous customer-level guard, a monthly cancellation created
 * between the monthly and yearly grants but delivered after both was dropped
 * as "stale" merely because the yearly grant is newer — the monthly stayed
 * recorded as active and later ordering decisions depended on delivery luck.
 * The fix: the deletion of subscription S can only be superseded by a grant
 * FOR S strictly after it (or by an un-attributable, id-less grant — fail
 * closed). A grant for a DIFFERENT subscription G ≠ S says nothing about S:
 * buying the yearly does not un-cancel the monthly, and the monthly's own
 * cancellation must apply whichever delivery order Stripe's retries produce.
 *
 * Shared by the deletion path (its events always name the subscription — the
 * object IS the subscription) and by refunds whose payload names one.
 */
async function namedRevocationIsStale(
  db: Sql,
  anchors: EventAnchors,
  created: number | null,
): Promise<boolean> {
  if (created === null) return false;
  const rows = await db<Row>`
    select subscription_id, customer_id, email, event_created
      from stripe_events
     where type in ('checkout.session.completed', 'invoice.paid', 'invoice.payment_succeeded')
       and (subscription_id = ${anchors.subscriptionId || null}
            or customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null})
  `;
  for (const row of rows) {
    const rowSubscription = typeof row.subscription_id === "string" ? row.subscription_id : "";
    if (rowSubscription && rowSubscription !== anchors.subscriptionId) continue;
    const grantedAt = toSeconds(row.event_created);
    if (grantedAt !== null && grantedAt > created) return true;
  }
  return false;
}

/**
 * Append one processed event to the durable log. The unique `event_id` makes
 * this both the idempotency record and the ordering state: the guard queries
 * above read the same rows. `on conflict do nothing` keeps a concurrent
 * redelivery from failing the insert.
 *
 * `payload` is optional and used ONLY by the paid-invoice grant path (option A,
 * invoice-before-checkout): the stored object is what lets a later bind
 * re-apply an invoice that was delivered before it — the app holds no Stripe
 * API key, so the record IS the invoice's price evidence. Every other path
 * records without a payload, and those rows stay invisible to the catch-up.
 */
async function recordStripeEvent(
  db: Sql,
  eventId: string,
  type: string,
  anchors: EventAnchors,
  created: number | null,
  payload?: Record<string, unknown> | null,
): Promise<void> {
  if (!eventId) return;
  await db<Row>`
    insert into stripe_events (event_id, type, customer_id, subscription_id, email, event_created, payload)
    values (${eventId}, ${type}, ${anchors.customerId || null}, ${anchors.subscriptionId || null}, ${anchors.email || null}, ${created}, ${payload ? JSON.stringify(payload) : null})
    on conflict (event_id) do nothing
  `;
}

/**
 * Apply one verified Stripe event to the accounts table.
 *
 * Injected with the database handle so tests run against the fake. Matching:
 *
 * - `checkout.session.completed` matches by the lowercased email Stripe
 *   attached to the payment (as before) and also records the event's customer
 *   and subscription ids on the matched row, so later lifecycle events can find
 *   the account without an email. An event without a usable email is
 *   acknowledged but matches nothing — unchanged fail-closed behaviour. The
 *   grant also requires the session payload to say it completed and was paid.
 * - `invoice.paid` / `invoice.payment_succeeded` are treated the same way, but
 *   only for invoices that belong to a subscription and are marked `paid`.
 *   An invoice without subscription context — a one-off charge — or without a
 *   usable billing email is acknowledged and matches nothing. Accounts are
 *   never created here.
 * - `customer.subscription.deleted` matches by the stored ids first, because a
 *   real deletion event carries only `customer` (and the subscription id) and
 *   no email at all; the email match remains the fallback for events that do
 *   carry one. An event with neither matches nothing. A matched account also
 *   loses its stored subscription id (the subscription no longer exists).
 * - `charge.refunded` matches by the stored customer id first, then the stored
 *   subscription id, then the billing email (`billing_details.email`, then
 *   `receipt_email`) — the deletion discipline. A full refund clears is_pro;
 *   a partial or unreadable refund matches nothing (recorded only). The stored
 *   ids are kept: the subscription survives a refund, and a later renewal
 *   invoice re-grants against them.
 *
 * Before anything is applied, the event passes the durable guards: duplicate
 * event ids are no-ops, and stale events (see `grantIsStale` /
 * `revocationIsStale`) are recorded but ignored, so a replayed or out-of-order
 * delivery can never re-grant Pro after a cancellation or a full refund — or
 * clear a newer grant after a resubscription.
 *
 * A grant that matches no account provisions one on the spot (see
 * provisioning.ts): the paying email becomes a Pro account immediately, with
 * the event's Stripe ids stored, and a single-use claim email goes out so the
 * buyer can set their password. The send is contained — a mail failure logs
 * loudly but the webhook still succeeds, because the account exists and is Pro
 * regardless. The event is recorded after provisioning, so a redelivery is a
 * plain duplicate: one account, one email.
 *
 * A gap that still matches nothing is reported to the server log by the caller.
 */
export async function applyStripeEvent(
  db: Sql,
  event: unknown,
): Promise<StripeEventResult> {
  const shape = (event && typeof event === "object" ? event : {}) as StripeEventShape;
  const type = typeof shape.type === "string" ? shape.type : "";
  const data = shape.data as { object?: unknown } | undefined;
  const object = (data && typeof data === "object" ? data.object : null) as Record<string, unknown> | null;

  if (!object) return { ok: false, reason: "event carried no data object" };

  const eventId = eventIdOf(shape);
  const created = eventCreatedSeconds(shape);

  if (
    type !== "checkout.session.completed" &&
    type !== DELETION_EVENT_TYPE &&
    type !== REFUND_EVENT_TYPE &&
    !PAID_INVOICE_TYPES.has(type)
  ) {
    // 2026-11-16 audit (A2): every signature-accepted delivery leaves a durable
    // record, handled or not — the event log is the audit trail, and a
    // redelivery of ANY accepted event dedups on it. The anchors are only the
    // universally-defined customer/email fields: `object.id` means a different
    // thing per type (an invoice id, a charge id, a subscription id), so it is
    // never guessed into the subscription column, and rows of unhandled types
    // stay inert to the ordering guards (every guard query filters by type).
    if (eventId) {
      const seen = await db<Row>`select id from stripe_events where event_id = ${eventId}`;
      if (seen.length > 0) return { ok: true, applied: false, matched: 0, note: "duplicate" };
      await recordStripeEvent(
        db,
        eventId,
        type,
        { customerId: eventCustomerId(object), subscriptionId: "", email: eventEmail(object) },
        created,
      );
    }
    return { ok: true, applied: false, matched: 0 };
  }

  if (eventId) {
    const seen = await db<Row>`select id from stripe_events where event_id = ${eventId}`;
    if (seen.length > 0) return { ok: true, applied: false, matched: 0, note: "duplicate" };
  }

  if (type === REFUND_EVENT_TYPE) {
    return applyRefundEvent(db, object, eventId, created);
  }
  if (type === DELETION_EVENT_TYPE) {
    return applyDeletionEvent(db, object, eventId, created);
  }
  return applyGrantEvent(db, type, object, eventId, created);
}

/**
 * The grant-side Pro update, keyed by the reference's account id — never by an
 * email (D3). Records the event's ids with `coalesce` so a partial event never
 * wipes what is already stored.
 */
async function grantProByAccount(
  db: Sql,
  accountId: string,
  customerId: string,
  subscriptionId: string,
): Promise<Row[]> {
  return db<Row>`
    update users
    set is_pro = true,
        stripe_customer_id = coalesce(${customerId || null}, stripe_customer_id),
        stripe_subscription_id = coalesce(${subscriptionId || null}, stripe_subscription_id)
    where id = ${accountId}
    returning id
  `;
}

/**
 * The accounts (by id) that hold a `purchases` row for the given subscription
 * id — the durable record of what THIS business sold (owner decision
 * 2026-11-19: a revocation may only clear a grant we issued, and the
 * `purchases` table is that record). A subscription id that matches no row is
 * an event about something we never sold.
 */
async function purchasesAccountIds(db: Sql, subscriptionId: string): Promise<Set<string>> {
  const rows = await db<Row>`
    select distinct account_id from purchases where stripe_subscription_id = ${subscriptionId}
  `;
  return new Set(rows.map((row) => String(row.account_id)));
}

/**
 * Record a refused grant: the delivery is acknowledged (200, so Stripe does
 * not retry forever), the event is on the durable record with its anchors, and
 * nothing was applied. Every refusal in the grant paths answers through here.
 */
async function refuseGrant(
  db: Sql,
  eventId: string,
  type: string,
  anchors: EventAnchors,
  created: number | null,
  note: StripeEventNote,
  payload?: Record<string, unknown> | null,
): Promise<StripeEventResult> {
  await recordStripeEvent(db, eventId, type, anchors, created, payload);
  return { ok: true, applied: false, matched: 0, note };
}

/**
 * Every price id named on a checkout session payload, from anywhere a price
 * can appear: `line_items.data[].price` (string id or {id} object) and the
 * legacy `display_items` array. An EMPTY list means the payload names no price
 * at all — with no price named, the allowlist cannot verify the purchase and
 * the grant is refused (fail closed).
 */
function checkoutPriceIds(object: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const key of ["line_items", "display_items"]) {
    const container = object[key] as { data?: unknown } | undefined;
    const data = container && typeof container === "object" ? container.data : undefined;
    if (!Array.isArray(data)) continue;
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      collectPriceId(item as Record<string, unknown>, ids);
    }
  }
  return ids;
}

/** Every price id named on an invoice's line items, or [] when none. */
function invoicePriceIds(object: Record<string, unknown>): string[] {
  const ids: string[] = [];
  for (const line of invoiceLineItems(object)) collectPriceId(line, ids);
  return ids;
}

function collectPriceId(item: Record<string, unknown>, ids: string[]): void {
  const price = item.price;
  if (typeof price === "string" && price.trim()) {
    ids.push(price.trim());
    return;
  }
  if (price && typeof price === "object") {
    const id = (price as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) ids.push(id.trim());
  }
  const priceId = item.price_id;
  if (typeof priceId === "string" && priceId.trim()) ids.push(priceId.trim());
  const pricing = item.pricing;
  if (pricing && typeof pricing === "object") {
    const priceDetails = (pricing as { price_details?: unknown }).price_details;
    if (priceDetails && typeof priceDetails === "object") {
      const nestedPrice = (priceDetails as { price?: unknown }).price;
      if (typeof nestedPrice === "string" && nestedPrice.trim()) ids.push(nestedPrice.trim());
    }
  }
}

/** The session's `amount_total` in minor units, or null when absent/unreadable. */
function sessionAmountTotal(object: Record<string, unknown>): number | null {
  const amount = object.amount_total;
  return typeof amount === "number" && Number.isFinite(amount) ? amount : null;
}

/** The event's `usd`-style currency string (lower-cased), or "" when absent. */
function eventCurrency(object: Record<string, unknown>): string {
  const currency = object.currency;
  return typeof currency === "string" ? currency.trim().toLowerCase() : "";
}

/**
 * The checkout grant path (D3): the account comes from the session's verified
 * purchase reference, never from the payer's email, and no account is ever
 * created here — the upgrade flow requires sign-in first, so a confirmed
 * payment without a reference is refused and logged, not provisioned.
 *
 * Order of the gates, all fail-closed:
 *   1. the session says `complete` and `payment_status: "paid"` — never
 *      `no_payment_required` (a $0 session is not a purchase; D2's rule lives
 *      here too), and an absent payment status cannot prove money moved;
 *   2. it is a subscription checkout with a subscription id to anchor renewals
 *      and revocations (finding 4's rule, now strict — an unanchorable grant
 *      is worse than none);
 *   3. `client_reference_id` resolves to a live, unexpired, unspent reference
 *      bound to an account (absent/unknown/expired/used → record, refuse);
 *   4. every price the session names is on the allowlist, with the allowlisted
 *      amount and currency (an unconfigured/placeholder allowlist refuses
 *      EVERY grant — the brief's rule that must not be broken). A session that
 *      names NO price is the REAL payload shape (a genuine
 *      checkout.session.completed carries no line_items and the app holds no
 *      Stripe API key to fetch them), so it cannot grant here either — instead
 *      its verified reference is BOUND to the session's subscription
 *      (finding 3(a)) and the grant moves to the subscription's first
 *      allowlisted invoice, whose line items carry the price ids;
 *   5. the ordering guard (a recorded revocation not older than this event
 *      blocks it), the duplicate-subscription detection (finding 2), then the
 *      grant on the reference's account, the single-use claim of the
 *      reference, the `purchases` row and the event record.
 */
async function applyCheckoutGrant(
  db: Sql,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
): Promise<StripeEventResult> {
  const type = "checkout.session.completed";
  const sessionStatus = typeof object.status === "string" ? object.status : "";
  const paymentStatus = typeof object.payment_status === "string" ? object.payment_status : "";
  if (sessionStatus && sessionStatus !== "complete") {
    return { ok: true, applied: false, matched: 0 };
  }
  if (paymentStatus !== "paid") {
    // Refused on `no_payment_required` (100%-off coupon / trial — nothing was
    // owed, so nothing was bought) and on any absent or unreadable status.
    return refuseGrant(db, eventId, type, checkoutAnchors(object, ""), created, "unpaid_session");
  }
  const sessionMode = typeof object.mode === "string" ? object.mode : "";
  const checkoutSubscriptionId = eventSubscriptionId(type, object);
  if ((sessionMode && sessionMode !== "subscription") || !checkoutSubscriptionId) {
    return refuseGrant(db, eventId, type, checkoutAnchors(object, ""), created, "one_off_payment");
  }

  const anchors = checkoutAnchors(object, checkoutSubscriptionId);

  // The reference: the only account this grant can touch.
  const rawReference = typeof object.client_reference_id === "string" ? object.client_reference_id.trim() : "";
  if (!rawReference) {
    return refuseGrant(db, eventId, type, anchors, created, "missing_purchase_reference");
  }
  const reference = await findSpendableReference(db, rawReference);
  if (reference.state !== "ok") {
    const note =
      reference.state === "expired"
        ? "expired_purchase_reference"
        : reference.state === "used"
          ? "used_purchase_reference"
          : reference.state === "refused"
            ? "refused_purchase_reference"
            : "unknown_purchase_reference";
    return refuseGrant(db, eventId, type, anchors, created, note);
  }
  const { id: referenceId, accountId } = reference;

  // The payment's own identity must agree with the reference. When the
  // session's Stripe customer id is already stored on a DIFFERENT account,
  // the payment cannot be attributed to one account with confidence — grant
  // nobody (owner decision 2026-11-19: a Pro entitlement may not ride on an
  // identity two accounts both claim). Recorded for investigation; the
  // reference stays spendable, because the account that requested it did
  // nothing wrong — only this payment is unattributable.
  if (anchors.customerId) {
    const holder = await db<Row>`
      select id, email, stripe_subscription_id from users where stripe_customer_id = ${anchors.customerId}
    `;
    if (holder.some((row) => String(row.id) !== accountId)) {
      return refuseGrant(db, eventId, type, anchors, created, "customer_account_conflict");
    }
  }

  if (await grantIsStale(db, anchors, created)) {
    // A recorded revocation ends this payment's claim; the reference stays
    // spendable for a genuinely later purchase (its own event is on record).
    return refuseGrant(db, eventId, type, anchors, created, "stale_grant");
  }

  // The allowlist: the business-isolation fix. Unknown price, missing amount,
  // wrong currency or an unconfigured allowlist refuses the grant and records
  // the refusal — the reference STAYS spendable, because a payment that is not
  // ours is not the buyer's fault: a foreign event that happens to carry a
  // genuine CopyShelf buyer's reference must leave that buyer free to complete
  // the purchase they asked for. Misuse stays bounded by the single-use claim
  // (claimReference) and the reference expiry — one live purchase is still one
  // reference.
  //
  // An EMPTY price list is not a refusal (finding 3(a), 2026-11-25): a real
  // checkout.session.completed payload carries no `line_items` and no
  // `display_items` — the endpoint cannot expand them and the app holds no
  // Stripe API key to fetch them — so the previous "no price id on the
  // payment" refusal fired on every genuine paid checkout and the buyer got
  // nothing (LB-12). Neither is it a licence to grant: no price, no grant.
  // What the session does prove is the verified reference, so the reference is
  // BOUND to the subscription this session created, and the grant happens on
  // the subscription's first invoice — the payload that actually carries the
  // price ids on its line items — through the same allowlist below. The bind
  // claims nothing: the reference stays spendable until an invoice grants, so
  // a foreign payment bound in between costs the buyer nothing (its invoice is
  // refused on the price, and the next real checkout re-binds over the stale
  // pointer). Fail-closed is intact: with no invoice, there is no grant.
  const priceIds = checkoutPriceIds(object);
  if (priceIds.length === 0) {
    const bound = await bindReferenceToSubscription(
      db,
      referenceId,
      checkoutSubscriptionId,
      typeof object.id === "string" ? object.id : "",
    );
    if (!bound) {
      // The reference stopped being spendable between the lookup and the bind
      // (a concurrent delivery spent or expired it) — nothing left to bind.
      return refuseGrant(db, eventId, type, anchors, created, "used_purchase_reference");
    }
    // Option A catch-up (invoice-before-checkout proposal 2026-11-25): the
    // subscription's first invoice may already have been delivered — Stripe
    // does not order `invoice.paid` against `checkout.session.completed` — and
    // until now it granted nothing and the buyer waited for the next renewal.
    // Re-apply any recorded-but-ungranted invoice for THIS subscription through
    // the ordinary invoice grant path (same allowlist, same single-use claim),
    // then record the bind. The checkout event is recorded LAST on purpose: a
    // crash after the bind but before the record leaves the delivery
    // unrecorded, so Stripe's retry re-binds (the reference is still `issued`)
    // and re-runs the catch-up, which skips already-granted invoices.
    const caughtUp = await catchUpInvoicesDeliveredEarly(db, checkoutSubscriptionId);
    await recordStripeEvent(db, eventId, type, anchors, created);
    if (caughtUp.applied) {
      return { ok: true, applied: true, matched: caughtUp.matched, note: "first_payment_at_bind" };
    }
    return { ok: true, applied: false, matched: 0, note: "reference_bound_awaiting_price" };
  }
  const priceCheck = verifyAllowlistedPurchase({
    priceIds,
    amount: sessionAmountTotal(object),
    currency: eventCurrency(object),
  });
  if (!priceCheck.ok) {
    // Deliberately NOT markReferenceRefused here: the refused payment names a
    // price this business never sells, so no CopyShelf money moved on it, and
    // burning the reference could strand the buyer it was issued to. The
    // refusal is still logged and recorded below. The second burn (account
    // vanished mid-grant) is a different situation — see the comment there.
    console.error(
      `[copyshelf] Stripe webhook REFUSED a checkout grant: ${priceCheck.reason}. ` +
        `Only the allowlisted CopyShelf Pro prices grant Pro — nothing was applied.`,
    );
    return refuseGrant(db, eventId, type, anchors, created, "price_not_allowlisted");
  }

  const duplicateSubscription = await hasOtherActiveGrant(db, anchors, checkoutSubscriptionId);
  const granted = await grantProByAccount(db, accountId, anchors.customerId, checkoutSubscriptionId);
  if (granted.length === 0) {
    // The account vanished between the lookup and the grant (deleted
    // mid-flight). Fail closed: no grant, the reference is burned, recorded.
    // This burn stays, unlike the price refusal above, because no buyer is
    // waiting behind it: the reference is bound to an account that no longer
    // exists, so no later delivery through it could ever grant anyone — there
    // is nothing spendable left to protect, and the durable `refused` state is
    // honest about that.
    await markReferenceRefused(db, referenceId);
    return refuseGrant(db, eventId, type, anchors, created, "unknown_purchase_reference");
  }

  // The single-use claim. A lost race means a DIFFERENT event already spent
  // this reference: the buyer paid twice through one link — both grants land
  // on the same account (the boolean is idempotent), each payment keeps its
  // own purchases row, and the caller logs the duplicate loudly for a refund.
  const claimed = await claimReference(db, referenceId, String(object.id ?? ""), created !== null ? created * 1000 : Date.now());
  if (!claimed) {
    console.error(
      `[copyshelf] Stripe webhook granted Pro through a purchase reference that a SECOND payment also charged — refund the duplicate subscription in the Stripe dashboard (the refund handling preserves the surviving subscription).`,
    );
  }

  await insertPurchase(db, {
    accountId,
    eventId,
    customerId: anchors.customerId,
    subscriptionId: checkoutSubscriptionId,
    invoiceId: "",
    productId: priceCheck.entry.product,
    priceId: priceCheck.priceId,
    amountPaid: priceCheck.entry.amount,
    currency: priceCheck.entry.currency,
    kind: "first_payment",
    createdSeconds: created,
  });
  await recordStripeEvent(db, eventId, type, anchors, created);
  return duplicateSubscription
    ? { ok: true, applied: true, matched: granted.length, note: "duplicate_subscription_grant" }
    : { ok: true, applied: true, matched: granted.length };
}

/** The checkout event's anchors — Stripe's own ids and, as log metadata only,
 * the session's email. No grant ever matches on the email. */
function checkoutAnchors(object: Record<string, unknown>, subscriptionId: string): EventAnchors {
  return {
    customerId: eventCustomerId(object),
    subscriptionId,
    email: eventEmail(object),
  };
}

/**
 * The invoice grant path (D3): the account comes from the STORED
 * `stripe_subscription_id` (or the checkout-time reference binding, below),
 * never from an email, and every invoice must prove
 * money moved (`amount_paid > 0`, status `paid`, `usd`) and name only
 * allowlisted prices. No account is provisioned here: an invoice whose
 * subscription anchors to no account is recorded and refused.
 */
export async function applyInvoiceGrant(
  db: Sql,
  type: string,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
): Promise<StripeEventResult> {
  const invoiceSubscription = invoiceSubscriptionId(object);
  if (!invoiceSubscription) {
    // One-off invoices are not purchases of CopyShelf Pro.
    return { ok: true, applied: false, matched: 0 };
  }
  const anchors: EventAnchors = {
    customerId: eventCustomerId(object),
    subscriptionId: invoiceSubscription,
    email: invoiceBillingEmail(object),
  };
  const invoiceStatus = typeof object.status === "string" ? object.status : "";
  if (invoiceStatus !== "paid") {
    // Strict (design step 9): an absent status cannot prove the invoice was
    // paid, and anything other than `paid` is not money in the door.
    return refuseGrant(db, eventId, type, anchors, created, "unpaid_invoice", object);
  }
  const amountPaid =
    typeof object.amount_paid === "number" && Number.isFinite(object.amount_paid)
      ? object.amount_paid
      : null;
  if (amountPaid === null || amountPaid <= 0) {
    return refuseGrant(db, eventId, type, anchors, created, "unpaid_invoice", object);
  }
  if (eventCurrency(object) !== "usd") {
    return refuseGrant(db, eventId, type, anchors, created, "non_usd_invoice", object);
  }
  const priceCheck = verifyAllowlistedPurchase({
    priceIds: invoicePriceIds(object),
    amount: amountPaid,
    currency: eventCurrency(object),
  });
  if (!priceCheck.ok) {
    console.error(
      `[copyshelf] Stripe webhook REFUSED an invoice grant: ${priceCheck.reason}. ` +
        `Only the allowlisted CopyShelf Pro prices grant Pro — nothing was applied.`,
    );
    return refuseGrant(db, eventId, type, anchors, created, "price_not_allowlisted", object);
  }

  if (await grantIsStale(db, anchors, created)) {
    return refuseGrant(db, eventId, type, anchors, created, "stale_grant", object);
  }

  // Match the account. FIRST tier (finding 3(a), 2026-11-25): the checkout
  // that bought THIS subscription carried a verified reference and — the real
  // Checkout payload naming no price — could only BIND it; the invoice is the
  // payload that carries the price ids, so its grant lands on the bound
  // reference's account and claims that reference. A subscription bound to
  // nothing falls through to the older tiers — the stored subscription id
  // (a grant already recorded) and the purchases ownership record — which is
  // the whole renewal path. Never by email.
  const bound = await findReferenceBoundToSubscription(db, invoiceSubscription);
  const boundReferenceId = bound ? bound.id : null;
  let accountId = bound ? bound.accountId : null;
  if (!accountId) {
    const candidates = await db<Row>`
      select id from users where stripe_subscription_id = ${invoiceSubscription}
    `;
    accountId = candidates[0] ? String(candidates[0].id) : null;
  }
  if (!accountId) {
    // The stored id was retired (a later subscription replaced it, or deleting
    // the stored subscription retired it) — but the subscription itself may
    // still be live and paying. D3's own purchases record is the ownership
    // proof: the subscription was bought through this account's verified
    // reference, so its renewal re-grants the SAME account. Still never an
    // email; a subscription the account never bought matches nothing.
    const owned = await db<Row>`
      select account_id from purchases
        where stripe_subscription_id = ${invoiceSubscription}
        order by created_at desc
        limit 1
    `;
    accountId = owned[0] ? String(owned[0].account_id) : null;
  }
  if (!accountId) {
    // A subscription our records do not anchor to an account: refused, loudly.
    console.error(
      `[copyshelf] Stripe webhook recorded a PAID invoice for subscription ${invoiceSubscription} but NO account holds that subscription id — nothing was granted. If this is a real CopyShelf customer, their account is missing its Stripe subscription id.`,
    );
    return refuseGrant(db, eventId, type, anchors, created, "unmatched_invoice", object);
  }

  // Same duplicate-subscription detection as the checkout path (finding 2):
  // a renewal invoice never triggers it (it names the subscription it renews),
  // but a missed-checkout invoice for a SECOND subscription does.
  const duplicateInvoiceSubscription = await hasOtherActiveGrant(db, anchors, invoiceSubscription);
  const granted = await grantProByAccount(db, accountId, anchors.customerId, invoiceSubscription);

  // The single-use claim of the reference the checkout bound to this
  // subscription (finding 3(a)): the FIRST invoice event to arrive and pass
  // the allowlist claims it and records the payment as the subscription's
  // first payment. Stripe sends both invoice.paid and invoice.payment_succeeded
  // for the same first payment, so a sibling delivery finds nothing left to
  // claim and re-grants the same account as a plain renewal — the boolean is
  // idempotent, and the sibling's purchases insert no-ops on the
  // stripe_invoice_id key (the partial unique index in schema.ts): one
  // payment, one purchases row, while each DIFFERENT invoice still gets
  // its own row.
  let kind: "first_payment" | "renewal" = "renewal";
  if (boundReferenceId) {
    const claimed = await claimBoundReference(db, boundReferenceId);
    if (claimed) kind = "first_payment";
    else {
      console.error(
        `[copyshelf] Stripe webhook granted an invoice through a purchase reference that a SECOND delivery also spent on subscription ${invoiceSubscription} — the entitlement is one boolean, but refund whichever payment is the duplicate in the Stripe dashboard.`,
      );
    }
  }

  await insertPurchase(db, {
    accountId,
    eventId,
    customerId: anchors.customerId,
    subscriptionId: invoiceSubscription,
    invoiceId: typeof object.id === "string" ? object.id : "",
    productId: priceCheck.entry.product,
    priceId: priceCheck.priceId,
    amountPaid,
    currency: eventCurrency(object),
    kind,
    createdSeconds: created,
  });
  await recordStripeEvent(db, eventId, type, anchors, created, object);
  return duplicateInvoiceSubscription
    ? { ok: true, applied: true, matched: granted.length, note: "duplicate_subscription_grant" }
    : { ok: true, applied: true, matched: granted.length };
}

/**
 * The bind-time catch-up (option A, invoice-before-checkout proposal
 * 2026-11-25): a subscription's first invoice can be delivered BEFORE the
 * `checkout.session.completed` that binds its reference — Stripe does not
 * order the two — and until this change such an invoice granted nothing
 * (`unmatched_invoice`), so the buyer waited for the NEXT invoice, up to a
 * month away.
 *
 * When the bind path has just bound a spendable reference to subscription S,
 * this re-applies every invoice for S that was already recorded but never
 * granted, OLDEST first, through `applyInvoiceGrant` itself — the SAME grant,
 * allowlist, single-use claim and purchases record the normal order uses. No
 * new grant path exists: the catch-up is the ordinary invoice grant running a
 * second time over a stored payload.
 *
 * Why this is safe:
 *   - The payload comes from the event log (`stripe_events.payload`, stored by
 *     the invoice path only), because the app holds no Stripe API key to fetch
 *     the invoice from Stripe. Rows recorded before this change (no payload)
 *     and rows of other types are invisible here — the manual-reconcile path
 *     remains their backstop.
 *   - An event that already granted is skipped (its purchases row exists), so
 *     a re-bind or redelivery re-applies nothing.
 *   - Everything re-verifies per row: the invoice must still say `paid`, carry
 *     a positive `amount_paid`, be `usd`, and pass the SAME allowlist — a
 *     foreign-price invoice refuses again and leaves the just-bound reference
 *     untouched (the buyer keeps a spendable reference for the purchase they
 *     actually asked for). The ordering guard still applies: a recorded
 *     revocation at or after the invoice's `created` blocks the grant.
 *   - Idempotent with the normal order: whichever side runs first claims the
 *     reference (`issued → paid`, one conditional update) and inserts the
 *     purchase row (unique per event); the other side becomes a no-op.
 *   - The bind event is recorded AFTER the catch-up, so a crash between bind
 *     and record leaves the delivery unrecorded: Stripe's retry re-binds (the
 *     reference is still `issued`) and re-runs the catch-up, which skips
 *     already-granted invoices and converges.
 */
async function catchUpInvoicesDeliveredEarly(
  db: Sql,
  subscriptionId: string,
): Promise<{ applied: boolean; matched: number }> {
  if (!subscriptionId) return { applied: false, matched: 0 };
  const stored = await db<Row>`
    select event_id, type, event_created, payload
      from stripe_events
     where type in ('invoice.paid', 'invoice.payment_succeeded')
       and subscription_id = ${subscriptionId}
       and payload is not null
     order by event_created asc nulls last, id asc
  `;
  let applied = false;
  let matched = 0;
  for (const row of stored) {
    const eventId = typeof row.event_id === "string" ? row.event_id : "";
    const type = typeof row.type === "string" ? row.type : "";
    const payload = row.payload;
    if (!eventId || !PAID_INVOICE_TYPES.has(type)) continue;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    // Skip an invoice that already granted: its purchase row is the durable
    // "applied" marker, keyed by the event id.
    const alreadyApplied = await db<Row>`
      select id from purchases where stripe_event_id = ${eventId}
    `;
    if (alreadyApplied.length > 0) continue;
    const result = await applyInvoiceGrant(
      db,
      type,
      payload as Record<string, unknown>,
      eventId,
      toSeconds(row.event_created),
    );
    if (result.ok && result.applied) {
      applied = true;
      matched += result.matched;
      console.log(
        `[copyshelf] Stripe webhook caught up an invoice delivered before its bind: subscription ${subscriptionId} granted at bind time through the stored invoice ${eventId}.`,
      );
    }
  }
  return { applied, matched };
}

/**
 * The grant paths (checkout + subscription invoices), split per event type.
 * Guards first, then the flag-and-record updates — but since D3 the account
 * is picked by a verified purchase reference (checkout) or the stored
 * subscription id (invoices), never by an email, and a gap matches nothing:
 * refusing is the design, not a bug to provision around.
 */
async function applyGrantEvent(
  db: Sql,
  type: string,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
): Promise<StripeEventResult> {
  if (type === "checkout.session.completed") {
    return applyCheckoutGrant(db, object, eventId, created);
  }
  return applyInvoiceGrant(db, type, object, eventId, created);
}

/**
 * The billing email on a refunded charge: `billing_details.email` first (what
 * Checkout populates), then `receipt_email` (the address the receipt went to).
 * Lowercased through the shared normaliser so the match is case-insensitive.
 */
function chargeRefundEmail(object: Record<string, unknown>): string {
  const billing = object.billing_details as { email?: unknown } | undefined;
  const fromBilling =
    billing && typeof billing === "object" && typeof billing.email === "string"
      ? billing.email.trim()
      : "";
  if (fromBilling) return normalizeEmail(fromBilling);
  const receipt = typeof object.receipt_email === "string" ? object.receipt_email.trim() : "";
  return normalizeEmail(receipt);
}

/**
 * The subscription id a refund event anchors to, or "" when absent.
 *
 * A Stripe charge object carries no `subscription` field of its own — the link
 * from a charge to its subscription lives on the invoice, which is not part of
 * this payload and cannot be fetched (no Stripe API access). When a payload
 * does carry `subscription` (possible via Stripe API-version variations or
 * synthetic replays) it is used as an anchor; the charge's own `id`
 * (`ch_…`) is deliberately NOT an anchor — it would never match a stored
 * subscription id and must not be mistaken for one.
 */
function refundSubscriptionId(object: Record<string, unknown>): string {
  const value = object.subscription;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Full, partial, or unreadable — from the charge's own amounts:
 *   - `amount` is what the buyer paid, `amount_refunded` what has gone back.
 *     `amount_refunded >= amount` is Stripe's definition of fully refunded;
 *     anything strictly less is a partial refund.
 *   - the `refunded` boolean is Stripe's own "fully refunded" flag and breaks
 *     ties the amounts alone cannot (e.g. a zero-amount charge).
 *   - "unreadable" (no numeric amounts and no usable flag) never revokes:
 *     taking Pro on a refund we cannot classify would risk revoking a paying
 *     customer on a malformed or future-versioned payload.
 */
type RefundVerdict = "full" | "partial" | "unreadable";

function refundVerdict(object: Record<string, unknown>): RefundVerdict {
  const amount = typeof object.amount === "number" && Number.isFinite(object.amount) ? object.amount : null;
  const refunded =
    typeof object.amount_refunded === "number" && Number.isFinite(object.amount_refunded)
      ? object.amount_refunded
      : null;
  if (amount !== null && refunded !== null) {
    if (refunded >= amount && (amount > 0 || object.refunded === true)) return "full";
    if (refunded < amount) return "partial";
  }
  if (object.refunded === true) return "full";
  if (object.refunded === false) return "partial";
  return "unreadable";
}

/**
 * Whether our records show another active subscription entitlement for the
 * same customer/email besides the refunded subscription — requirement: a full
 * refund of one subscription must not strip Pro the customer holds through
 * another.
 *
 * "Active per our records", without any Stripe API access, means: a grant
 * (checkout.session.completed or a subscription invoice) is recorded for
 * subscription G ≠ S, and no revocation of G is recorded at or after that
 * grant. Revocations of G are `customer.subscription.deleted` rows for G and
 * `charge.refunded` rows that themselves carried G as their subscription id.
 * Grant events set a subscription's stored id and only deletions clear it, so
 * this log test and the stored-id test below are the same fact from two sides.
 *
 * Refund rows without a subscription id (real Stripe charge payloads carry
 * none) cannot be attributed to any G and so do not participate in the
 * per-subscription test; their customer-level effect is the ordering guard in
 * `revocationIsStale`, which keeps a refund older than a newer grant from
 * revoking anything.
 */
async function hasOtherActiveGrant(
  db: Sql,
  anchors: EventAnchors,
  refundedSubscriptionId: string,
): Promise<boolean> {
  const rows = await db<Row>`
    select type, subscription_id, event_created
      from stripe_events
     where (type in ('checkout.session.completed', 'invoice.paid', 'invoice.payment_succeeded')
            or type = ${DELETION_EVENT_TYPE}
            or type = ${REFUND_EVENT_TYPE})
       and (customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null})
  `;
  type LogEntry = { subscriptionId: string; at: number | null };
  const grants: LogEntry[] = [];
  const revocations: LogEntry[] = [];
  for (const row of rows) {
    const subscriptionId = typeof row.subscription_id === "string" ? row.subscription_id : "";
    if (!subscriptionId || subscriptionId === refundedSubscriptionId) continue;
    const type = String(row.type);
    const entry: LogEntry = { subscriptionId, at: toSeconds(row.event_created) };
    if (type === DELETION_EVENT_TYPE || type === REFUND_EVENT_TYPE) revocations.push(entry);
    else grants.push(entry);
  }
  for (const grant of grants) {
    const revoked = revocations.some(
      (revocation) =>
        revocation.subscriptionId === grant.subscriptionId &&
        (revocation.at === null || grant.at === null || revocation.at >= grant.at),
    );
    if (!revoked) return true;
  }
  return false;
}

/**
 * The distinct subscription ids our records show as STILL ACTIVE for the same
 * anchors — the multi-subscription ambiguity gate's input. A full refund with
 * no subscription id on the payload is ambiguous exactly when this returns
 * more than one id: the money went back, but our log cannot say WHICH
 * subscription ended.
 *
 * Same log test as `hasOtherActiveGrant` (grant rows minus their revocations),
 * the same anchor discipline as `grantIsStale`/`revocationIsStale` (a row
 * matches when ANY anchor overlaps, empties passed as SQL NULL and never
 * matching), and the same attribution rule: rows without a subscription id
 * (id-less refunds among them) cannot be pinned to a subscription and so
 * neither add one nor revoke one. Grants are de-duplicated by subscription id
 * — renewal invoices legitimately re-grant the same subscription and must not
 * manufacture a second one.
 */
async function activeGrantSubscriptionIds(db: Sql, anchors: EventAnchors): Promise<string[]> {
  const rows = await db<Row>`
    select type, subscription_id, event_created
      from stripe_events
     where (type in ('checkout.session.completed', 'invoice.paid', 'invoice.payment_succeeded')
            or type = ${DELETION_EVENT_TYPE}
            or type = ${REFUND_EVENT_TYPE})
       and (customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null}
            or subscription_id = ${anchors.subscriptionId || null})
  `;
  type LogEntry = { subscriptionId: string; at: number | null };
  const grants = new Map<string, LogEntry>();
  const revocations: LogEntry[] = [];
  for (const row of rows) {
    const subscriptionId = typeof row.subscription_id === "string" ? row.subscription_id : "";
    if (!subscriptionId) continue;
    const type = String(row.type);
    const entry: LogEntry = { subscriptionId, at: toSeconds(row.event_created) };
    if (type === DELETION_EVENT_TYPE || type === REFUND_EVENT_TYPE) revocations.push(entry);
    else grants.set(subscriptionId, entry);
  }
  const active: string[] = [];
  for (const grant of grants.values()) {
    const revoked = revocations.some(
      (revocation) =>
        revocation.subscriptionId === grant.subscriptionId &&
        (revocation.at === null || grant.at === null || revocation.at >= grant.at),
    );
    if (!revoked) active.push(grant.subscriptionId);
  }
  return active;
}

/**
 * The charge.refunded path.
 *
 * Matching discipline (same as the deletion path): the account's stored Stripe
 * customer id first, then its stored subscription id, then the billing email
 * as the fallback. A full refund clears is_pro but leaves the stored Stripe
 * ids untouched — the subscription survives a refund, and a later renewal
 * invoice (a real payment, created strictly after the refund) legitimately
 * re-grants Pro against the same ids. A partial refund is recorded and never
 * touches the flag.
 *
 * Ordering vs the other event types, explicitly:
 *   - vs `customer.subscription.deleted`: either order ends in Pro cleared.
 *     A refund older than a recorded deletion simply re-asserts the cleared
 *     flag; a deletion after a refund matches the account through the customer
 *     id, which a refund never clears.
 *   - vs `invoice.paid` / grants: a grant created strictly AFTER the refund
 *     re-grants (the renewal after a refunded payment); a grant created at or
 *     before the refund but delivered after it is blocked by `grantIsStale`,
 *     which treats recorded refunds as revocations — a replayed checkout can
 *     never restore Pro that a refund took away.
 *
 * Ambiguity gate (multi-subscription fail-safe): when the payload carries NO
 * subscription id and the durable log shows more than one distinct active
 * subscription grant for the same anchors, the refund cannot be attributed to
 * one subscription — it may be one of several, or the account's whole spend.
 * The event is recorded (idempotent, replay-safe) and nothing is revoked; the
 * caller logs the ambiguity loudly with the ids. A refund that names its
 * subscription skips the gate entirely and matches directly.
 *
 * Preservation (another active entitlement per our records, see
 * `hasOtherActiveGrant` and the stored-id comparison below) only ever narrows
 * which accounts the refund clears; the event is recorded either way, so a
 * replay is always an idempotent no-op.
 */
async function applyRefundEvent(
  db: Sql,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
): Promise<StripeEventResult> {
  const email = chargeRefundEmail(object);
  const customerId = eventCustomerId(object);
  const subscriptionId = refundSubscriptionId(object);
  const anchors: EventAnchors = { customerId, subscriptionId, email };

  // A partial refund never ends the entitlement — money partially returned is
  // not the end of the subscription. The same protection covers refunds whose
  // amounts cannot be read. Recorded only, so the ordering guards and the
  // audit log stay complete and a replay stays a duplicate.
  const verdict = refundVerdict(object);
  if (verdict !== "full") {
    await recordStripeEvent(db, eventId, REFUND_EVENT_TYPE, anchors, created);
    return {
      ok: true,
      applied: false,
      matched: 0,
      note: verdict === "partial" ? "partial_refund" : "unreadable_refund",
    };
  }

  // A recorded grant strictly newer than this refund means the customer paid
  // again after the money went back; the refund must not clear that purchase.
  // Named refunds (payloads that carry a subscription id) are judged per
  // subscription — a newer grant for a DIFFERENT subscription does not make
  // this refund stale; id-less refunds keep the un-attributed guard.
  const refundStale = subscriptionId
    ? await namedRevocationIsStale(db, anchors, created)
    : await revocationIsStale(db, anchors, created);
  if (refundStale) {
    await recordStripeEvent(db, eventId, REFUND_EVENT_TYPE, anchors, created);
    return { ok: true, applied: false, matched: 0, note: "stale_refund" };
  }

  // Ambiguity gate: an id-less full refund (real charge payloads name no
  // subscription) on a customer holding MORE THAN ONE distinct active
  // subscription per our records cannot be attributed to one subscription —
  // revoking on the wrong read strips Pro the customer still pays for, and
  // the surviving subscription would not re-grant until its next renewal.
  // Fail safe toward the paying customer: record the event, revoke nothing;
  // the handler logs the ambiguity loudly with the ids. A payload that DOES
  // name a subscription never reaches this branch — it matches directly.
  if (!subscriptionId) {
    const activeSubscriptions = await activeGrantSubscriptionIds(db, anchors);
    if (activeSubscriptions.length > 1) {
      await recordStripeEvent(db, eventId, REFUND_EVENT_TYPE, anchors, created);
      return {
        ok: true,
        applied: false,
        matched: 0,
        note: "ambiguous_multi_subscription",
        ambiguous: { customerId, subscriptionIds: activeSubscriptions },
      };
    }
  }

  // Matching: stored customer id first, then stored subscription id. The
  // legacy third tier — a match on the billing email — is GONE (owner decision
  // 2026-11-19: no entitlement may change on an email alone). An event that
  // carries neither id falls through to the no-match refusal below, recorded
  // with `unverifiable_ownership` so it can be investigated; it must not
  // silently do nothing and it must not guess. Candidates are read (not
  // updated) so the preservation rule below can filter them; the update itself
  // only ever sets the same flag the deletion path sets, so a concurrent
  // change loses nothing that matters.
  let candidates: Row[] = [];
  if (customerId) {
    candidates = await db<Row>`
      select id, email, stripe_subscription_id from users where stripe_customer_id = ${customerId}
    `;
  }
  if (candidates.length === 0 && subscriptionId) {
    candidates = await db<Row>`
      select id, email, stripe_subscription_id from users where stripe_subscription_id = ${subscriptionId}
    `;
  }

  // Preserve Pro when the same customer holds another valid active entitlement
  // per our records. Two tests, both only meaningful when the payload says
  // WHICH subscription was refunded:
  //   1. the events log shows an active grant on a different subscription
  //      (hasOtherActiveGrant above);
  //   2. the matched account's stored subscription id is set and differs from
  //      the refunded one — grants set that id and only deletions clear it, so
  //      a different non-null id is our record of a separate, non-revoked
  //      entitlement.
  // When the payload carries no subscription id (real Stripe charge payloads
  // do not), the only subscription our records tie to this customer is the
  // stored one, so the refund is attributed to it and Pro is cleared — the
  // common single-subscription case this handler exists for.
  const otherActive = subscriptionId
    ? await hasOtherActiveGrant(db, anchors, subscriptionId)
    : false;

  const toClear = otherActive
    ? []
    : candidates.filter((account) => {
        const stored =
          typeof account.stripe_subscription_id === "string" ? account.stripe_subscription_id : "";
        return !(subscriptionId && stored && stored !== subscriptionId);
      });

  // Revocation identity (owner decision 2026-11-19): a refund may only clear a
  // grant THIS business issued, and the `purchases` table is that record. When
  // the payload names a subscription, every account the update would touch
  // must hold a purchase row for it — otherwise this is an event about
  // something we never sold (a foreign business's charge on the shared Stripe
  // account, or an id our records never issued). Record it for investigation,
  // change nothing; fail toward the paying customer.
  if (subscriptionId && toClear.length > 0) {
    const owned = await purchasesAccountIds(db, subscriptionId);
    if (toClear.some((account) => !owned.has(String(account.id)))) {
      await recordStripeEvent(db, eventId, REFUND_EVENT_TYPE, withMatchedEmail(anchors, candidates), created);
      return { ok: true, applied: false, matched: 0, note: "unverifiable_ownership" };
    }
  }

  for (const account of toClear) {
    await db<Row>`update users set is_pro = false where id = ${account.id}`;
  }

  // The email anchor on the log row is what lets `grantIsStale` block older
  // grants that arrive after this refund, even ones carrying no ids.
  await recordStripeEvent(db, eventId, REFUND_EVENT_TYPE, withMatchedEmail(anchors, candidates), created);

  if (toClear.length > 0) return { ok: true, applied: true, matched: toClear.length };
  if (candidates.length > 0) {
    return { ok: true, applied: false, matched: 0, note: "preserved_other_entitlement" };
  }
  // No verified identifier tied this refund to an account (requirement:
  // record + log, never break the webhook). The ids are durable ordering
  // state, and the caller logs the gap loudly — with an investigation note,
  // since the legacy email tier that used to rescue such an event is gone.
  return { ok: true, applied: false, matched: 0, note: "unverifiable_ownership" };
}

/**
 * The deletion path.
 *
 * Per-subscription attribution (2026-11-13 billing-safety fix, findings 1+3):
 * a deletion event's object IS the subscription, so it always names what
 * ended. Two rules follow, mirroring the refund path:
 *
 * 1. Ordering is judged by the recorded cancellation time against THAT
 *    subscription's grants (`namedRevocationIsStale`) — never by delivery
 *    timing against the customer's other subscriptions. A monthly
 *    cancellation created between the monthly and yearly grants but delivered
 *    after both is applied (it ends the monthly), not dropped as stale.
 *
 * 2. Pro is never revoked while another active subscription grant exists for
 *    the account (`hasOtherActiveGrant`, the refund path's preservation
 *    rule). Deleting one of two overlapping subscriptions ends only that
 *    subscription's claim; the surviving subscription keeps the account Pro.
 *    The deleted subscription's stored id is still retired (the subscription
 *    no longer exists), but the flag survives. With no other active grant the
 *    behaviour is the original one: the flag clears together with the stored
 *    id.
 *
 * The deletion event usually has no email to fall back on; the cleared or
 * preserved account's email is kept as the log row's anchor, so even an
 * id-less replayed grant against this account is caught by the ordering
 * guard. A degenerate payload without a subscription id keeps the old
 * un-attributed behaviour (customer-level ordering guard, unconditional
 * clear) — nothing about the account can be attributed per subscription.
 */
async function applyDeletionEvent(
  db: Sql,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
): Promise<StripeEventResult> {
  const email = eventEmail(object);
  const customerId = eventCustomerId(object);
  const subscriptionId = eventSubscriptionId(DELETION_EVENT_TYPE, object);
  const anchors: EventAnchors = { customerId, subscriptionId, email };

  const named = Boolean(subscriptionId);
  const stale = named
    ? await namedRevocationIsStale(db, anchors, created)
    : await revocationIsStale(db, anchors, created);
  if (stale) {
    await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, anchors, created);
    return { ok: true, applied: false, matched: 0, note: "stale_deletion" };
  }

  // Never revoke while another active subscription grant exists (finding 1):
  // the paying customer keeps Pro through the surviving subscription, and the
  // fail-safe direction stays toward them.
  const otherActive = named ? await hasOtherActiveGrant(db, anchors, subscriptionId) : false;

  // Revocation identity (owner decision 2026-11-19): a deletion may only clear
  // a grant THIS business issued, and the `purchases` table is that record.
  // When the payload names a subscription, every account the updates below
  // would touch must hold a purchase row for it — otherwise this is an event
  // about something we never sold (a foreign business's subscription on the
  // shared Stripe account, or an id our records never issued). Record it for
  // investigation, change nothing. The candidate set mirrors the update order
  // (customer id first, then subscription id) so the gate covers exactly the
  // rows the updates see.
  if (named) {
    let touched = customerId
      ? await db<Row>`select id from users where stripe_customer_id = ${customerId}`
      : [];
    if (touched.length === 0) {
      touched = await db<Row>`select id from users where stripe_subscription_id = ${subscriptionId}`;
    }
    if (touched.length > 0) {
      const owned = await purchasesAccountIds(db, subscriptionId);
      if (touched.some((row) => !owned.has(String(row.id)))) {
        await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, withMatchedEmail(anchors, touched), created);
        return { ok: true, applied: false, matched: 0, note: "unverifiable_ownership" };
      }
    }
  }

  // Ids first: the deletion event usually has no email to fall back on.
  if (customerId) {
    const rows = otherActive
      ? await db<Row>`
        update users
           set stripe_subscription_id = case
             when ${subscriptionId || null}::text is not null
               and stripe_subscription_id = ${subscriptionId || null}::text
             then null
             else stripe_subscription_id
           end
         where stripe_customer_id = ${customerId}
         returning id, email
      `
      : await db<Row>`
        update users
           set is_pro = false,
               stripe_subscription_id = case
                 when ${subscriptionId || null}::text is null
                   or stripe_subscription_id = ${subscriptionId || null}::text
                 then null
                 else stripe_subscription_id
               end
         where stripe_customer_id = ${customerId}
         returning id, email
      `;
    if (rows.length > 0) {
      await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, withMatchedEmail(anchors, rows), created);
      return {
        ok: true,
        applied: true,
        matched: rows.length,
        ...(otherActive ? { note: "preserved_other_entitlement" as const } : {}),
      };
    }
  }
  if (subscriptionId) {
    const rows = otherActive
      ? await db<Row>`
        update users
           set stripe_subscription_id = null
         where stripe_subscription_id = ${subscriptionId}
         returning id, email
      `
      : await db<Row>`
        update users
           set is_pro = false,
               stripe_subscription_id = null
         where stripe_subscription_id = ${subscriptionId}
         returning id, email
      `;
    if (rows.length > 0) {
      await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, withMatchedEmail(anchors, rows), created);
      return {
        ok: true,
        applied: true,
        matched: rows.length,
        ...(otherActive ? { note: "preserved_other_entitlement" as const } : {}),
      };
    }
  }
  // No verified identifier tied this deletion to an account. The legacy email
  // fallback is GONE (owner decision 2026-11-19: no entitlement may change on
  // an email alone — the account's email is not a verified Stripe identifier,
  // and on a shared Stripe account it can name another business's customer).
  // Acknowledge so Stripe does not retry forever, record with an investigation
  // note, change nothing.
  await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, anchors, created);
  return { ok: true, applied: false, matched: 0, note: "unverifiable_ownership" };
}

/** The event's email, or the email of the account the event matched. */
function withMatchedEmail(anchors: EventAnchors, rows: Row[]): EventAnchors {
  if (anchors.email) return anchors;
  const matched = typeof rows[0]?.email === "string" ? rows[0].email : "";
  return { ...anchors, email: normalizeEmail(matched) };
}

/** A bare text/plain response, no security headers — that layer is serve.ts's job. */
export function plainResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * One database handle per process, so `ensureSchema`'s memoisation works (the
 * neon helper returns a fresh function per call). The handle is stateless.
 */
let webhookDatabase: Sql | null = null;

/**
 * Test seam for the HTTP serving path: the BUG-1 regression tests drive the full
 * `handleStripeWebhookRequest` (and serve.ts's dispatch around it) over real
 * HTTP, so the handle `webhookSql()` builds must be the in-memory fake instead of
 * the real Neon database. Pass `null` to clear the override and restore the
 * production behaviour. Unit tests that call `applyStripeEvent` directly keep
 * injecting the fake through its `db` parameter and never need this.
 */
export function setWebhookDatabaseForTests(db: Sql | null): void {
  webhookDatabase = db;
}

async function webhookSql(): Promise<Sql> {
  if (!webhookDatabase) {
    const { sql } = await import("../../db");
    webhookDatabase = sql() as unknown as Sql;
  }
  return webhookDatabase;
}

/**
 * The request handler serve.ts hands POST /api/stripe/webhook to.
 *
 * Raw body + header are read here because signature verification must run over
 * exactly the bytes Stripe signed — no framework body parsing in between.
 */
export async function handleStripeWebhookRequest(req: Request): Promise<Response> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  // Test-mode support: when STRIPE_TEST_WEBHOOK_SECRET is configured, a
  // delivery that fails the live-secret check gets one more chance, verified
  // with the test-mode webhook secret (try-then-fallback). Production behavior
  // is byte-identical when the test secret is absent — the same single
  // verification, the same logs, the same responses. This is not a weaker
  // check: the fallback is another HMAC secret an attacker does not hold.
  const testSecret = process.env.STRIPE_TEST_WEBHOOK_SECRET?.trim() ?? "";
  if (!secret && !testSecret) {
    console.error(
      "[copyshelf] Stripe webhook refused: STRIPE_WEBHOOK_SECRET is not configured. Every request is rejected — no unsigned event is ever accepted.",
    );
    return plainResponse(503, "Webhook is not configured.");
  }

  const payload = await req.text();
  const header = req.headers.get("stripe-signature");
  let verdict: SignatureVerdict;
  // Which secret verified the delivery pins the event's expected mode (the
  // 2026-11-16 audit, A3): a live-secret delivery must be a live event and a
  // test-secret delivery must be a test event — the cross-check below rejects
  // the contradiction.
  let verifiedWith: "live" | "test" | null = null;
  if (secret) {
    verdict = verifyStripeSignature({ payload, header, secret });
    if (verdict.ok) {
      verifiedWith = "live";
    } else if (testSecret) {
      const testVerdict = verifyStripeSignature({ payload, header, secret: testSecret });
      if (testVerdict.ok) {
        console.log(
          "[copyshelf] Stripe webhook accepted an event under STRIPE_TEST_WEBHOOK_SECRET — test-mode delivery.",
        );
        verdict = testVerdict;
        verifiedWith = "test";
      }
    }
  } else {
    // Only the test-mode secret is configured: it is the sole verifier, and the
    // endpoint runs as a test-mode-only webhook.
    console.warn(
      "[copyshelf] Stripe webhook has no STRIPE_WEBHOOK_SECRET — running on STRIPE_TEST_WEBHOOK_SECRET only (test-mode webhook).",
    );
    verdict = verifyStripeSignature({ payload, header, secret: testSecret });
    if (verdict.ok) verifiedWith = "test";
  }
  if (!verdict.ok) {
    console.error(`[copyshelf] Stripe webhook rejected an event: ${verdict.reason}.`);
    return plainResponse(400, "Signature check failed.");
  }

  let event: unknown;
  try {
    event = JSON.parse(payload);
  } catch {
    console.error("[copyshelf] Stripe webhook rejected an event: payload was not JSON.");
    return plainResponse(400, "Invalid payload.");
  }

  // FAIL CLOSED (2026-11-19): live events only. The check is on the event's own
  // `livemode` flag, so it holds whichever webhook secrets are configured —
  // a test-mode delivery is refused even when STRIPE_TEST_WEBHOOK_SECRET is
  // present and verifies it. `livemode` must be exactly true: a missing flag is
  // not evidence of live mode (every real Stripe envelope carries it), so
  // absence fails closed too. A local test-mode run opts in explicitly with
  // STRIPE_ALLOW_TEST_EVENTS=1, which is never set in production. Refused
  // deliveries touch neither the event log nor the users table.
  const allowTestEvents = process.env.STRIPE_ALLOW_TEST_EVENTS === "1";
  const livemode = (event as { livemode?: unknown } | null)?.livemode;
  if (!allowTestEvents && livemode !== true) {
    console.error(
      "[copyshelf] Stripe webhook rejected an event: this endpoint accepts live events only, and this delivery was not a live event. Nothing applied, nothing recorded.",
    );
    return plainResponse(400, "This endpoint accepts live events only.");
  }

  // A3 (2026-11-16 audit): reject a delivery whose `livemode` flag contradicts
  // the secret that verified it — a live-signed test-flagged event (or the
  // reverse) is a cross-mode delivery and must not touch this endpoint's data.
  // This remains meaningful for an opted-in test run; in production the gate
  // above has already refused anything that is not a live event. Rejected
  // deliveries apply nothing and record nothing.
  const modeContradiction =
    (verifiedWith === "live" && livemode === false) || (verifiedWith === "test" && livemode === true);
  if (modeContradiction) {
    console.error(
      `[copyshelf] Stripe webhook rejected an event: it verified under the ${
        verifiedWith === "live" ? "live" : "test-mode"
      } webhook secret but its livemode flag says the opposite — cross-mode delivery refused, nothing applied.`,
    );
    return plainResponse(400, "Event mode does not match this endpoint.");
  }

  const type = (event as StripeEventShape)?.type;
  try {
    // The event log (stripe_events) that the idempotency and ordering guards
    // read and write must exist even on a cold webhook-only process.
    const db = await webhookSql();
    await ensureSchema(db);
    const result = await applyStripeEvent(db, event);
    if (!result.ok) {
      console.error(`[copyshelf] Stripe webhook could not apply an event: ${result.reason}`);
      return plainResponse(500, "Could not apply the event.");
    }
    if (result.ok && result.note === "duplicate") {
      console.log(
        `[copyshelf] Stripe webhook ignored a duplicate delivery of ${typeof type === "string" ? type : "(unknown type)"} — already processed, no action taken.`,
      );
    } else if (result.ok && result.note === "stale_grant") {
      console.warn(
        `[copyshelf] Stripe webhook ignored a stale grant (${typeof type === "string" ? type : "(unknown type)"}): a recorded cancellation is not older than the event, so it cannot re-grant Pro.`,
      );
    } else if (result.ok && result.note === "stale_deletion") {
      console.warn(
        `[copyshelf] Stripe webhook ignored a stale deletion: a recorded grant is newer than the event, so it cannot clear Pro.`,
      );
    } else if (result.ok && result.note === "stale_refund") {
      console.warn(
        `[copyshelf] Stripe webhook ignored a stale refund: a recorded grant is newer than the event (the customer paid again after the refund), so it cannot clear Pro.`,
      );
    } else if (result.ok && result.note === "partial_refund") {
      console.log(
        `[copyshelf] Stripe webhook recorded a PARTIAL refund — Pro is preserved by policy: money partially returned does not end the entitlement.`,
      );
    } else if (result.ok && result.note === "unreadable_refund") {
      console.warn(
        `[copyshelf] Stripe webhook recorded a refund whose amounts could not be read (no numeric amount/amount_refunded and no refunded flag) — Pro is preserved; revoke only on a refund we can classify as full.`,
      );
    } else if (result.ok && result.note === "preserved_other_entitlement") {
      console.log(
        `[copyshelf] Stripe webhook recorded a revocation and preserved Pro — our records show another active entitlement for this customer (only the named subscription's claim ended).`,
      );
    } else if (result.ok && result.note === "one_off_payment") {
      console.error(
        `[copyshelf] Stripe webhook recorded a checkout session that is NOT a subscription purchase (payment/one-off mode, or no subscription id) — Pro was NOT granted. If real money arrived on this session, refund or convert it in the Stripe dashboard; only subscription-mode checkouts are CopyShelf Pro.`,
      );
    } else if (result.ok && result.note === "unpaid_session") {
      console.error(
        `[copyshelf] Stripe webhook recorded a checkout session that does not say payment_status "paid" (no_payment_required, unpaid or unreadable) — nothing was owed or proven, so Pro was NOT granted. If real money arrived on this session, refund it in the Stripe dashboard.`,
      );
    } else if (result.ok && result.note === "missing_purchase_reference") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID subscription checkout with NO purchase reference (no client_reference_id) — nothing was granted. The upgrade flow issues a reference to the signed-in account; a payment that bypassed it needs a manual entitlement decision.`,
      );
    } else if (result.ok && result.note === "unknown_purchase_reference") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID subscription checkout whose purchase reference matches nothing on record — nothing was granted, nothing was provisioned. The reference is bound to the account that requested it; a tampered or foreign token grants nobody.`,
      );
    } else if (result.ok && result.note === "expired_purchase_reference") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID subscription checkout whose purchase reference EXPIRED (24h) before completion — nothing was granted. If the buyer really paid, issue a fresh reference and reconcile manually.`,
      );
    } else if (result.ok && result.note === "used_purchase_reference") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID subscription checkout whose purchase reference was ALREADY spent — a second payment rode one reference. Nothing was granted twice; refund the duplicate charge in the Stripe dashboard.`,
      );
    } else if (result.ok && result.note === "refused_purchase_reference") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID subscription checkout whose purchase reference was already REFUSED — nothing was granted. If the buyer really paid, issue a fresh reference and reconcile manually.`,
      );
    } else if (result.ok && result.note === "reference_bound_awaiting_price") {
      console.log(
        `[copyshelf] Stripe webhook BOUND a verified purchase reference to the subscription a paid checkout created — a real checkout.session.completed payload carries no line_items and the app holds no Stripe API key to fetch them, so the session alone cannot prove the price. No grant yet: Pro lands when the subscription's first invoice arrives and its line-item price passes the allowlist.`,
      );
    } else if (result.ok && result.note === "price_not_allowlisted") {
      console.error(
        `[copyshelf] Stripe webhook REFUSED a grant because the payment named a price, amount or currency outside the CopyShelf Pro allowlist (or the allowlist is unconfigured) — nothing was applied, the event is on record. Another business's events must stay inert; if this IS a CopyShelf sale, fix the allowlist (prices.ts) before reconciling.`,
      );
    } else if (result.ok && result.note === "unpaid_invoice") {
      console.error(
        `[copyshelf] Stripe webhook recorded an invoice that is not a proven paid sale (status not "paid", or amount_paid missing/zero) — nothing was granted.`,
      );
    } else if (result.ok && result.note === "non_usd_invoice") {
      console.error(
        `[copyshelf] Stripe webhook recorded an invoice in a currency other than usd — nothing was granted. CopyShelf Pro is sold in usd only.`,
      );
    } else if (result.ok && result.note === "unmatched_invoice") {
      console.error(
        `[copyshelf] Stripe webhook recorded a PAID invoice for a subscription NO account holds — nothing was granted (no email matching under D3). If this is a real customer, their account is missing the subscription id.`,
      );
    } else if (result.ok && result.note === "first_payment_at_bind") {
      console.log(
        `[copyshelf] Stripe webhook bound a checkout reference and CAUGHT UP an invoice that was delivered before the bind — the subscription's first payment granted Pro at bind time and claimed the reference (first_payment). The normal order (bind first, invoice second) would have produced the same state.`,
      );
    } else if (result.ok && result.note === "duplicate_subscription_grant") {
      console.error(
        `[copyshelf] Stripe webhook granted Pro for a checkout on an account that ALREADY holds an active subscription — this payment started a SECOND charging subscription (hosted payment links cannot prevent this). The entitlement is one boolean, so the buyer is not double-entitled: refund the duplicate subscription in the Stripe dashboard (the refund handling preserves the surviving subscription) and point the buyer at the surviving plan.`,
      );
    } else if (result.ok && result.note === "ambiguous_multi_subscription") {
      const ids = result.ambiguous?.subscriptionIds ?? [];
      console.error(
        `[copyshelf] Stripe webhook recorded a FULL refund that cannot be matched to ONE subscription: the charge carries no subscription id and our records show ${String(ids.length)} active subscriptions for customer ${result.ambiguous?.customerId || "(no customer id on the charge)"}: ${ids.join(", ") || "(none on record)"}. Pro is PRESERVED (fail-safe toward the paying customer) — if the refund did end a specific subscription, revoke that subscription explicitly and it will be matched by id.`,
      );
    } else if (result.applied) {
      console.log(
        `[copyshelf] Stripe webhook applied ${typeof type === "string" ? type : "(unknown type)"}: ${String(result.matched)} account(s) updated.`,
      );
    } else if (typeof type === "string" && type === "charge.refunded") {
      // A full refund with nothing to revoke is contained (event recorded, 200),
      // but it is also the one no-match that means money left the business, so
      // it gets the loudest log: a mismatched/unknown customer must be findable.
      console.error(
        `[copyshelf] Stripe webhook recorded a FULL refund but NO account holds the refunded charge's customer id, subscription id or billing email — nothing to revoke. If the buyer has an account, it is missing the refunded charge's Stripe ids.`,
      );
    } else {
      console.warn(
        `[copyshelf] Stripe webhook acknowledged ${typeof type === "string" ? type : "(unknown type)"} with no account matched — the event carried no usable email or Stripe ids, no account holds those ids, or the type needs no action.`,
      );
    }
    return plainResponse(200, JSON.stringify({ received: true }));
  } catch (error) {
    console.error("[copyshelf] Stripe webhook could not reach the database", error);
    return plainResponse(500, "Could not record the event.");
  }
}
