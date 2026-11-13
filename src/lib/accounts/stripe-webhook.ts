import { createHmac, timingSafeEqual } from "node:crypto";

import type { Row, Sql } from "./types";
import { isValidEmail, normalizeEmail } from "./users";
import { ensureSchema } from "./schema";
import { provisionProAccount, type ProvisionResult } from "./provisioning";
import { sendClaimAccountEmail } from "./mail";

/**
 * Stripe webhook for CopyShelf Pro: turns Stripe's word into the `is_pro` flag.
 *
 * The endpoint lives at POST /api/stripe/webhook and is wired in `serve.ts`
 * (this TanStack Start build has no file-based API routes). Three invariants:
 *
 * 1. Nothing unsigned is ever accepted. The signature is verified with
 *    HMAC-SHA256 over `<timestamp>.<raw body>` using STRIPE_WEBHOOK_SECRET,
 *    exactly as Stripe signs it. When the secret is not configured the endpoint
 *    refuses every request and says so loudly in the server log — it never
 *    falls open.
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
 *
 * Events handled:
 *   - checkout.session.completed        → is_pro = true  (matched by
 *     customer_details.email, lowercased) and the event's customer /
 *     subscription ids are recorded on the matched row. The grant only counts
 *     when the session payload itself says it completed and was paid.
 *   - invoice.paid / invoice.payment_succeeded → is_pro = true, same matching
 *     and id-recording as the checkout path, but only for invoices that belong
 *     to a subscription with a `paid` status (the renewal cycle emits these
 *     too, and this is the belt-and-suspenders path when
 *     checkout.session.completed was missed)
 *   - customer.subscription.deleted     → is_pro = false (matched by the stored
 *     Stripe customer/subscription id first — a real deletion event carries no
 *     email — falling back to the email when the event has one)
 *   - customer.subscription.updated with cancel_at_period_end is deliberately
 *     NOT handled: Pro stays through the paid-through period and is removed
 *     only when the subscription actually ends (the deleted event).
 * Any other type is acknowledged with 200 so Stripe does not retry it.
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
export type StripeEventResult =
  | {
      ok: true;
      applied: boolean;
      matched: number;
      note?: "duplicate" | "stale_grant" | "stale_deletion";
      /** Present only when the grant provisioned a brand-new Pro account. */
      provisioned?: true;
      claimEmail?: string;
      claimLink?: string;
    }
  | { ok: false; reason: string };

/**
 * Sends the claim email for an account the webhook just provisioned. Injected
 * so tests can record sends without any network; the default is the real
 * sender in mail.ts.
 */
export type ClaimMailer = (args: { to: string; claimLink: string }) => Promise<void>;

/** The event type that ends a subscription. No grant survives it. */
const DELETION_EVENT_TYPE = "customer.subscription.deleted";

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
 * Whether a GRANT event is stale: a deletion was already recorded for the same
 * subscription, customer or email at or after this event's `created`. Fails
 * closed — when the ordering cannot be established the grant is not applied.
 */
async function grantIsStale(
  db: Sql,
  anchors: EventAnchors,
  created: number | null,
): Promise<boolean> {
  const rows = await db<Row>`
    select subscription_id, customer_id, email, event_created
      from stripe_events
     where type = ${DELETION_EVENT_TYPE}
       and (subscription_id = ${anchors.subscriptionId || null}
            or customer_id = ${anchors.customerId || null}
            or email = ${anchors.email || null})
  `;
  if (rows.length === 0) return false;
  if (created === null) return true;
  for (const row of rows) {
    const deletedAt = toSeconds(row.event_created);
    if (deletedAt === null || created <= deletedAt) return true;
  }
  return false;
}

/**
 * Whether a DELETION event is stale: a grant was already recorded for the same
 * subscription, customer or email strictly AFTER this deletion's `created`
 * (the customer resubscribed before this late delivery arrived). A deletion
 * without a `created` timestamp is never treated as stale — the removal signal
 * always applies, as it did before the guard existed.
 */
async function deletionIsStale(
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
 * Append one processed event to the durable log. The unique `event_id` makes
 * this both the idempotency record and the ordering state: the guard queries
 * above read the same rows. `on conflict do nothing` keeps a concurrent
 * redelivery from failing the insert.
 */
async function recordStripeEvent(
  db: Sql,
  eventId: string,
  type: string,
  anchors: EventAnchors,
  created: number | null,
): Promise<void> {
  if (!eventId) return;
  await db<Row>`
    insert into stripe_events (event_id, type, customer_id, subscription_id, email, event_created)
    values (${eventId}, ${type}, ${anchors.customerId || null}, ${anchors.subscriptionId || null}, ${anchors.email || null}, ${created})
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
 *
 * Before anything is applied, the event passes the durable guards: duplicate
 * event ids are no-ops, and stale events (see `grantIsStale` /
 * `deletionIsStale`) are recorded but ignored, so a replayed or out-of-order
 * delivery can never re-grant Pro after a cancellation — or clear a newer
 * grant after a resubscription.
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
  sendClaimEmail: ClaimMailer = sendClaimAccountEmail,
): Promise<StripeEventResult> {
  const shape = (event && typeof event === "object" ? event : {}) as StripeEventShape;
  const type = typeof shape.type === "string" ? shape.type : "";
  const data = shape.data as { object?: unknown } | undefined;
  const object = (data && typeof data === "object" ? data.object : null) as Record<string, unknown> | null;

  if (!object) return { ok: false, reason: "event carried no data object" };

  if (
    type !== "checkout.session.completed" &&
    type !== DELETION_EVENT_TYPE &&
    !PAID_INVOICE_TYPES.has(type)
  ) {
    return { ok: true, applied: false, matched: 0 };
  }

  const eventId = eventIdOf(shape);
  if (eventId) {
    const seen = await db<Row>`select id from stripe_events where event_id = ${eventId}`;
    if (seen.length > 0) return { ok: true, applied: false, matched: 0, note: "duplicate" };
  }

  const created = eventCreatedSeconds(shape);
  if (type === DELETION_EVENT_TYPE) {
    return applyDeletionEvent(db, object, eventId, created);
  }
  return applyGrantEvent(db, type, object, eventId, created, sendClaimEmail);
}

/**
 * The grant-side Pro update, shared by the account-exists paths and the
 * fall-through after a lost provisioning race. Records the event's ids with
 * `coalesce` so a partial event never wipes what is already stored.
 */
async function grantProByEmail(
  db: Sql,
  email: string,
  customerId: string,
  subscriptionId: string,
): Promise<Row[]> {
  return db<Row>`
    update users
    set is_pro = true,
        stripe_customer_id = coalesce(${customerId || null}, stripe_customer_id),
        stripe_subscription_id = coalesce(${subscriptionId || null}, stripe_subscription_id)
    where lower(email) = ${email}
    returning id
  `;
}

/**
 * The no-account branch of a confirmed payment grant: create the Pro account
 * for the paying email and hand the claim link to the mailer.
 *
 * Containment rules (the webhook never breaks here):
 *   - account creation failed → loud log, today's no-match outcome (the event
 *     is NOT recorded, so Stripe's redelivery — or a human resend — can still
 *     provision the buyer later);
 *   - the account appeared while we worked (a concurrent sign-up, or a
 *     concurrent provisioning of the same event) → grant it through the
 *     ordinary account-exists path, no duplicate row, no second email;
 *   - the claim email failed → loud log with the link, webhook still succeeds:
 *     the account exists and is Pro, and the buyer can always reach it via
 *     forgot-password.
 *
 * Only a fully provisioned outcome records the event: one event, one account,
 * one email — a redelivery is then a plain duplicate.
 */
async function provisionOnGrant(
  db: Sql,
  args: {
    anchors: EventAnchors;
    eventId: string;
    type: string;
    created: number | null;
    sendClaimEmail: ClaimMailer;
  },
): Promise<StripeEventResult> {
  const { anchors, eventId, type, created, sendClaimEmail } = args;

  let outcome: ProvisionResult;
  try {
    outcome = await provisionProAccount(db, {
      email: anchors.email,
      customerId: anchors.customerId,
      subscriptionId: anchors.subscriptionId,
    });
  } catch (error) {
    console.error(
      `[copyshelf] Stripe webhook could not provision an account for the paying email — the event stays unrecorded so a redelivery can still provision it.`,
      error,
    );
    return { ok: true, applied: true, matched: 0 };
  }

  if (!outcome.created) {
    const granted = await grantProByEmail(db, anchors.email, anchors.customerId, anchors.subscriptionId);
    if (granted.length > 0) await recordStripeEvent(db, eventId, type, anchors, created);
    return { ok: true, applied: true, matched: granted.length };
  }

  try {
    await sendClaimEmail({ to: anchors.email, claimLink: outcome.claimLink });
  } catch (error) {
    console.error(
      `[copyshelf] Stripe webhook provisioned ${anchors.email} as Pro but the claim email was NOT sent — the account exists and is Pro regardless; the buyer can also reach it via forgot-password.`,
      error,
    );
    console.log(`[copyshelf] claim link (delivery pending): ${outcome.claimLink}`);
  }

  await recordStripeEvent(db, eventId, type, anchors, created);
  return {
    ok: true,
    applied: true,
    matched: 1,
    provisioned: true,
    claimEmail: anchors.email,
    claimLink: outcome.claimLink,
  };
}

/**
 * The grant paths (checkout + subscription invoices). Guards first, then the
 * same flag-and-record updates as before. A grant that matches no account
 * provisions one (provisionOnGrant above) — that branch is what turns a
 * confirmed payment into a usable account for a buyer who never signed up.
 */
async function applyGrantEvent(
  db: Sql,
  type: string,
  object: Record<string, unknown>,
  eventId: string,
  created: number | null,
  sendClaimEmail: ClaimMailer,
): Promise<StripeEventResult> {
  if (type === "checkout.session.completed") {
    // Only a completed, paid session buys Pro. The fields are absent on some
    // older payloads, so absence counts as valid (real events carry both).
    const sessionStatus = typeof object.status === "string" ? object.status : "";
    const paymentStatus = typeof object.payment_status === "string" ? object.payment_status : "";
    if (
      (sessionStatus && sessionStatus !== "complete") ||
      (paymentStatus && paymentStatus !== "paid" && paymentStatus !== "no_payment_required")
    ) {
      return { ok: true, applied: false, matched: 0 };
    }
    const email = eventEmail(object);
    if (!isValidEmail(email)) {
      // Nothing to match against — acknowledge so Stripe does not retry forever.
      return { ok: true, applied: false, matched: 0 };
    }
    const anchors: EventAnchors = {
      customerId: eventCustomerId(object),
      subscriptionId: eventSubscriptionId(type, object),
      email,
    };
    if (await grantIsStale(db, anchors, created)) {
      await recordStripeEvent(db, eventId, type, anchors, created);
      return { ok: true, applied: false, matched: 0, note: "stale_grant" };
    }
    const rows = await grantProByEmail(db, anchors.email, anchors.customerId, anchors.subscriptionId);
    if (rows.length === 0) {
      // Nobody to grant: pay first, sign up later — provision the account.
      return provisionOnGrant(db, { anchors, eventId, type, created, sendClaimEmail });
    }
    await recordStripeEvent(db, eventId, type, anchors, created);
    return { ok: true, applied: true, matched: rows.length };
  }

  // A paid invoice only means Pro when it belongs to a subscription: the
  // monthly renewal cycle emits these (and a resent or missed-checkout
  // delivery arrives this way too). One-off invoices are not purchases of
  // CopyShelf Pro and match nothing.
  const invoiceSubscription = invoiceSubscriptionId(object);
  if (!invoiceSubscription) {
    return { ok: true, applied: false, matched: 0 };
  }
  // Same payload-status rule as the checkout: the invoice must say it is paid.
  const invoiceStatus = typeof object.status === "string" ? object.status : "";
  if (invoiceStatus && invoiceStatus !== "paid") {
    return { ok: true, applied: false, matched: 0 };
  }
  const invoiceEmail = invoiceBillingEmail(object);
  if (!isValidEmail(invoiceEmail)) {
    // Nothing to match against — acknowledge so Stripe does not retry forever.
    return { ok: true, applied: false, matched: 0 };
  }
  const anchors: EventAnchors = {
    customerId: eventCustomerId(object),
    subscriptionId: invoiceSubscription,
    email: invoiceEmail,
  };
  if (await grantIsStale(db, anchors, created)) {
    await recordStripeEvent(db, eventId, type, anchors, created);
    return { ok: true, applied: false, matched: 0, note: "stale_grant" };
  }
  const rows = await grantProByEmail(db, anchors.email, anchors.customerId, anchors.subscriptionId);
  if (rows.length === 0) {
    // Same no-account branch as the checkout path: a missed checkout event
    // must not cost the buyer their Pro, either.
    return provisionOnGrant(db, { anchors, eventId, type, created, sendClaimEmail });
  }
  await recordStripeEvent(db, eventId, type, anchors, created);
  return { ok: true, applied: true, matched: rows.length };
}

/**
 * The deletion path. The stored subscription id is cleared together with the
 * flag (the subscription no longer exists), but only when the event's
 * subscription id is the one stored or absent — an unrelated id on the event
 * must not wipe a different subscription's id. The cleared account's email is
 * kept as the log row's anchor, so even an id-less replayed grant against this
 * account is caught by the ordering guard.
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

  if (await deletionIsStale(db, anchors, created)) {
    await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, anchors, created);
    return { ok: true, applied: false, matched: 0, note: "stale_deletion" };
  }

  // Ids first: the deletion event usually has no email to fall back on. The
  // `case` clears the stored subscription id when the event's subscription id
  // is absent or matches the stored one; a different id on the event is left
  // alone, because it belongs to a subscription this deletion says nothing
  // about.
  if (customerId) {
    const rows = await db<Row>`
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
      return { ok: true, applied: true, matched: rows.length };
    }
  }
  if (subscriptionId) {
    const rows = await db<Row>`
      update users
         set is_pro = false,
             stripe_subscription_id = null
       where stripe_subscription_id = ${subscriptionId}
       returning id, email
    `;
    if (rows.length > 0) {
      await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, withMatchedEmail(anchors, rows), created);
      return { ok: true, applied: true, matched: rows.length };
    }
  }
  // Fallback: the legacy path, when the event happens to carry an email.
  if (!isValidEmail(email)) {
    // Nothing to match against — acknowledge so Stripe does not retry forever.
    // Still recorded: the ids are durable ordering state even with no account.
    await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, anchors, created);
    return { ok: true, applied: false, matched: 0 };
  }
  const rows = await db<Row>`
    update users
       set is_pro = false,
           stripe_subscription_id = case
             when ${subscriptionId || null}::text is null
               or stripe_subscription_id = ${subscriptionId || null}::text
             then null
             else stripe_subscription_id
           end
     where lower(email) = ${email}
     returning id, email
  `;
  await recordStripeEvent(db, eventId, DELETION_EVENT_TYPE, anchors, created);
  return { ok: true, applied: true, matched: rows.length };
}

/** The event's email, or the email of the account the event matched. */
function withMatchedEmail(anchors: EventAnchors, rows: Row[]): EventAnchors {
  if (anchors.email) return anchors;
  const matched = typeof rows[0]?.email === "string" ? rows[0].email : "";
  return { ...anchors, email: normalizeEmail(matched) };
}

function plainResponse(status: number, body: string): Response {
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
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error(
      "[copyshelf] Stripe webhook refused: STRIPE_WEBHOOK_SECRET is not configured. Every request is rejected — no unsigned event is ever accepted.",
    );
    return plainResponse(503, "Webhook is not configured.");
  }

  const payload = await req.text();
  const verdict = verifyStripeSignature({
    payload,
    header: req.headers.get("stripe-signature"),
    secret,
  });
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
    } else if (result.ok && result.provisioned) {
      console.log(
        `[copyshelf] Stripe webhook provisioned a new Pro account for ${result.claimEmail ?? "(paying email)"} — no account existed for the confirmed payment; a single-use claim email (24h) was sent.`,
      );
    } else if (result.applied) {
      console.log(
        `[copyshelf] Stripe webhook applied ${typeof type === "string" ? type : "(unknown type)"}: ${String(result.matched)} account(s) updated.`,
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
