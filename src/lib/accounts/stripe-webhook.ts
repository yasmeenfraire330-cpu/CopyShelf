import { createHmac, timingSafeEqual } from "node:crypto";

import type { Row, Sql } from "./types";
import { isValidEmail, normalizeEmail } from "./users";

/**
 * Stripe webhook for CopyShelf Pro: turns Stripe's word into the `is_pro` flag.
 *
 * The endpoint lives at POST /api/stripe/webhook and is wired in `serve.ts`
 * (this TanStack Start build has no file-based API routes). Two invariants:
 *
 * 1. Nothing unsigned is ever accepted. The signature is verified with
 *    HMAC-SHA256 over `<timestamp>.<raw body>` using STRIPE_WEBHOOK_SECRET,
 *    exactly as Stripe signs it. When the secret is not configured the endpoint
 *    refuses every request and says so loudly in the server log — it never
 *    falls open.
 * 2. The response body never carries event details, stack traces or
 *    configuration. Stripe only needs a status code; humans get a plain line.
 *
 * Events handled:
 *   - checkout.session.completed        → is_pro = true  (matched by
 *     customer_details.email, lowercased) and the event's customer /
 *     subscription ids are recorded on the matched row
 *   - invoice.paid / invoice.payment_succeeded → is_pro = true, same matching
 *     and id-recording as the checkout path, but only for invoices that belong
 *     to a subscription (the renewal cycle emits these too, and this is the
 *     belt-and-suspenders path when checkout.session.completed was missed)
 *   - customer.subscription.deleted     → is_pro = false (matched by the stored
 *     Stripe customer/subscription id first — a real deletion event carries no
 *     email — falling back to the email when the event has one)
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
  type?: unknown;
  data?: { object?: unknown } | unknown;
};

export type StripeEventResult =
  | { ok: true; applied: boolean; matched: number }
  | { ok: false; reason: string };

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
 * Apply one verified Stripe event to the accounts table.
 *
 * Injected with the database handle so tests run against the fake. Matching:
 *
 * - `checkout.session.completed` matches by the lowercased email Stripe
 *   attached to the payment (as before) and also records the event's customer
 *   and subscription ids on the matched row, so later lifecycle events can find
 *   the account without an email. An event without a usable email is
 *   acknowledged but matches nothing — unchanged fail-closed behaviour.
 * - `invoice.paid` / `invoice.payment_succeeded` are treated the same way, but
 *   only for invoices that belong to a subscription (the renewal cycle and any
 *   missed-checkout redelivery land here). An invoice without subscription
 *   context — a one-off charge — or without a usable billing email is
 *   acknowledged and matches nothing. Accounts are never created here.
 * - `customer.subscription.deleted` matches by the stored ids first, because a
 *   real deletion event carries only `customer` (and the subscription id) and
 *   no email at all; the email match remains the fallback for events that do
 *   carry one. An event with neither matches nothing.
 *
 * A gap that still matches nothing is reported to the server log by the caller.
 */
export async function applyStripeEvent(db: Sql, event: unknown): Promise<StripeEventResult> {
  const shape = (event && typeof event === "object" ? event : {}) as StripeEventShape;
  const type = typeof shape.type === "string" ? shape.type : "";
  const data = shape.data as { object?: unknown } | undefined;
  const object = (data && typeof data === "object" ? data.object : null) as Record<string, unknown> | null;

  if (!object) return { ok: false, reason: "event carried no data object" };

  if (
    type !== "checkout.session.completed" &&
    type !== "customer.subscription.deleted" &&
    !PAID_INVOICE_TYPES.has(type)
  ) {
    return { ok: true, applied: false, matched: 0 };
  }

  const email = eventEmail(object);
  const customerId = eventCustomerId(object);
  const subscriptionId = eventSubscriptionId(type, object);

  if (type === "customer.subscription.deleted") {
    // Ids first: the deletion event usually has no email to fall back on.
    if (customerId) {
      const rows = await db<Row>`
        update users set is_pro = false where stripe_customer_id = ${customerId} returning id
      `;
      if (rows.length > 0) return { ok: true, applied: true, matched: rows.length };
    }
    if (subscriptionId) {
      const rows = await db<Row>`
        update users set is_pro = false where stripe_subscription_id = ${subscriptionId} returning id
      `;
      if (rows.length > 0) return { ok: true, applied: true, matched: rows.length };
    }
    // Fallback: the legacy path, when the event happens to carry an email.
    if (!isValidEmail(email)) {
      // Nothing to match against — acknowledge so Stripe does not retry forever.
      return { ok: true, applied: false, matched: 0 };
    }
    const rows = await db<Row>`
      update users set is_pro = false where lower(email) = ${email} returning id
    `;
    return { ok: true, applied: true, matched: rows.length };
  }

  // A paid invoice only means Pro when it belongs to a subscription: the
  // monthly renewal cycle emits these (and a resent or missed-checkout
  // delivery arrives this way too). One-off invoices are not purchases of
  // CopyShelf Pro and match nothing.
  if (PAID_INVOICE_TYPES.has(type)) {
    const invoiceSubscription = invoiceSubscriptionId(object);
    if (!invoiceSubscription) {
      return { ok: true, applied: false, matched: 0 };
    }
    const invoiceEmail = invoiceBillingEmail(object);
    if (!isValidEmail(invoiceEmail)) {
      // Nothing to match against — acknowledge so Stripe does not retry forever.
      return { ok: true, applied: false, matched: 0 };
    }
    // Same update as the checkout path: flag Pro and record the ids, with
    // `coalesce` so a partial event never wipes what we already know.
    const rows = await db<Row>`
      update users
      set is_pro = true,
          stripe_customer_id = coalesce(${eventCustomerId(object) || null}, stripe_customer_id),
          stripe_subscription_id = coalesce(${invoiceSubscription || null}, stripe_subscription_id)
      where lower(email) = ${invoiceEmail}
      returning id
    `;
    return { ok: true, applied: true, matched: rows.length };
  }

  if (!isValidEmail(email)) {
    // Nothing to match against — acknowledge so Stripe does not retry forever.
    return { ok: true, applied: false, matched: 0 };
  }

  // Record the ids alongside the flag. `coalesce` keeps a value already stored
  // when this event does not carry one (e.g. a non-subscription checkout has no
  // `subscription`), so a partial event never wipes what we already know.
  const rows = await db<Row>`
    update users
    set is_pro = true,
        stripe_customer_id = coalesce(${customerId || null}, stripe_customer_id),
        stripe_subscription_id = coalesce(${subscriptionId || null}, stripe_subscription_id)
    where lower(email) = ${email}
    returning id
  `;
  return { ok: true, applied: true, matched: rows.length };
}

function plainResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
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
    const { sql } = await import("../../db");
    const result = await applyStripeEvent(sql() as unknown as Sql, event);
    if (!result.ok) {
      console.error(`[copyshelf] Stripe webhook could not apply an event: ${result.reason}`);
      return plainResponse(500, "Could not apply the event.");
    }
    if (result.applied) {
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
