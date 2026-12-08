import type { Row, Sql } from "~/lib/accounts/types";

/**
 * A tiny in-memory stand-in for the pieces of Postgres the accounts core uses.
 *
 * The accounts modules take a `Sql` tagged-template function, so tests can pass
 * this instead of a real database. It implements only the handful of statements
 * those modules issue — including the unique lower(email) index, the
 * foreign-key-style ownership checks that make the duplicate-email and per-account
 * counting behaviour real rather than assumed, and the `stripe_events` log with
 * its unique event_id that the webhook's idempotency and ordering guards rely on.
 */

function normalise(strings: TemplateStringsArray): string {
  return strings
    .join(" ? ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function asTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return new Date(String(value)).getTime();
}

function duplicateKeyError(message: string): Error {
  return Object.assign(new Error(message), { code: "23505" });
}

export class FakeDb {
  users: Row[] = [];
  sessions: Row[] = [];
  generations: Row[] = [];
  stripeEvents: Row[] = [];
  passwordResets: Row[] = [];
  loginAttempts: Row[] = [];
  purchaseReferences: Row[] = [];
  purchases: Row[] = [];
  freeGenerationClaims: Row[] = [];
  /** Every statement text that reached the fake, in order (for "no query ran" assertions). */
  statements: string[] = [];
  /** When set, any matching statement throws — used to simulate storage failures. */
  failOn: RegExp | null = null;
  private nextId = 1;
  private nextEventSeq = 1;
  private nextReferenceSeq = 1;
  private nextPurchaseSeq = 1;

  private id(): string {
    const value = this.nextId++;
    return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  }

  readonly sql: Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => this.run(strings, values)) as Sql;

  private async run(strings: TemplateStringsArray, values: unknown[]): Promise<Row[]> {
    const text = normalise(strings);
    this.statements.push(text);

    if (this.failOn && this.failOn.test(text)) {
      throw new Error("simulated database failure");
    }

    // Schema DDL is a no-op: the tables always exist here.
    if (text.startsWith("create ") || text.startsWith("alter ")) return [];

    // --- users -------------------------------------------------------------
    if (
      text.startsWith(
        "insert into users (email, password_hash, is_pro, stripe_customer_id, stripe_subscription_id)",
      )
    ) {
      // Checkout provisioning (provisioning.ts): one statement that inserts the
      // Pro account with the event's Stripe ids and reports a lost race as an
      // empty result — `on conflict (lower(email)) do nothing`.
      const email = String(values[0]);
      const passwordHash = String(values[1]);
      const customerId = values[2] == null ? null : String(values[2]);
      const subscriptionId = values[3] == null ? null : String(values[3]);
      if (this.users.some((user) => String(user.email).toLowerCase() === email.toLowerCase())) {
        return [];
      }
      const row: Row = {
        id: this.id(),
        email,
        password_hash: passwordHash,
        is_pro: true,
        stripe_customer_id: customerId,
        stripe_subscription_id: subscriptionId,
        created_at: new Date().toISOString(),
      };
      this.users.push(row);
      return [{ id: row.id }];
    }

    if (text.startsWith("insert into users")) {
      const email = String(values[0]);
      const passwordHash = String(values[1]);
      if (this.users.some((user) => String(user.email).toLowerCase() === email.toLowerCase())) {
        throw duplicateKeyError("duplicate key value violates unique constraint users_email_key");
      }
      const row: Row = {
        id: this.id(),
        email,
        password_hash: passwordHash,
        is_pro: false,
        created_at: new Date().toISOString(),
        terms_accepted_at: values[2] == null ? null : String(values[2]),
        terms_version: values[3] == null ? null : String(values[3]),
      };
      this.users.push(row);
      return [{ id: row.id, email: row.email, is_pro: false, created_at: row.created_at }];
    }

    if (text.startsWith("select id from users where email = ?")) {
      const email = String(values[0]).toLowerCase();
      return this.users
        .filter((user) => String(user.email).toLowerCase() === email)
        .slice(0, 1)
        .map((user) => ({ id: user.id }));
    }

    if (text.startsWith("select id, email, password_hash, is_pro, created_at from users where email = ?")) {
      const email = String(values[0]).toLowerCase();
      return this.users
        .filter((user) => String(user.email).toLowerCase() === email)
        .slice(0, 1);
    }

    if (text.startsWith("update users set is_pro = true, stripe_customer_id = coalesce")) {
      // Pro grant (D3): flagged by the reference's ACCOUNT id (values: cus, sub,
      // accountId). Stripe ids persist when the event carries none (coalesce).
      const customerId = values[0] == null ? null : String(values[0]);
      const subscriptionId = values[1] == null ? null : String(values[1]);
      const accountId = String(values[2]);
      const matched = this.users.filter((user) => String(user.id) === accountId);
      for (const user of matched) {
        user.is_pro = true;
        if (customerId !== null) user.stripe_customer_id = customerId;
        if (subscriptionId !== null) user.stripe_subscription_id = subscriptionId;
      }
      return matched.map((user) => ({ id: user.id }));
    }

    if (text.startsWith("select id, is_pro from users where id = ?")) {
      // Purchase-reference issuance check (purchases.ts): the account must
      // exist and not already be Pro.
      const accountId = String(values[0]);
      return this.users
        .filter((user) => String(user.id) === accountId)
        .map((user) => ({ id: user.id, is_pro: user.is_pro === true }));
    }

    if (text.startsWith("select id from users where stripe_subscription_id = ?")) {
      // Invoice grant match (D3): the account is found by the STORED
      // subscription id, never by email.
      const subscriptionId = String(values[0]);
      return this.users
        .filter((user) => user.stripe_subscription_id === subscriptionId)
        .map((user) => ({ id: user.id }));
    }

    if (text.startsWith("select id from users where stripe_customer_id = ?")) {
      // Deletion-path revocation identity gate (2026-11-19): which accounts
      // the customer-id update branch would touch, so the purchases check can
      // run before anything changes.
      const customerId = String(values[0]);
      return this.users
        .filter((user) => user.stripe_customer_id === customerId)
        .map((user) => ({ id: user.id }));
    }

    // --- purchase_references (D3) --------------------------------------------
    if (
      text.startsWith(
        "insert into purchase_references (reference_hash, account_id, issued_at, expires_at)",
      )
    ) {
      const [referenceHash, refAccountId, issuedAt, expiresAt] = values;
      if (!this.users.some((user) => user.id === refAccountId)) {
        throw new Error(
          "insert or update on table purchase_references violates foreign key constraint",
        );
      }
      const row: Row = {
        id: `00000000-0000-4000-8000-aaaaaaaa-${String(this.nextReferenceSeq++).padStart(12, "0")}`,
        reference_hash: String(referenceHash),
        account_id: String(refAccountId),
        issued_at: String(issuedAt),
        expires_at: String(expiresAt),
        used_at: null,
        checkout_session_id: null,
        stripe_subscription_id: null,
        status: "issued",
      };
      this.purchaseReferences.push(row);
      return [{ id: row.id }];
    }

    if (text.startsWith("select id, account_id, status, used_at, expires_at from purchase_references")) {
      const referenceHash = String(values[0]);
      return this.purchaseReferences
        .filter((row) => row.reference_hash === referenceHash)
        .map((row) => ({
          id: row.id,
          account_id: row.account_id,
          status: row.status,
          used_at: row.used_at,
          expires_at: row.expires_at,
        }));
    }

    if (text.startsWith("update purchase_references set stripe_subscription_id = ?")) {
      // The checkout-time bind (finding 3(a)): the reference records which
      // subscription the paid session created (values: sub, sessionId, refId).
      // Conditional on `issued`, like every other reference transition.
      const [subscriptionId, checkoutSessionId, referenceId] = values;
      const reference = this.purchaseReferences.find(
        (row) => row.id === referenceId && row.status === "issued",
      );
      if (!reference) return [];
      reference.stripe_subscription_id = String(subscriptionId);
      reference.checkout_session_id = String(checkoutSessionId);
      return [{ id: reference.id }];
    }

    if (
      text.startsWith(
        "select id, account_id from purchase_references where stripe_subscription_id = ?",
      )
    ) {
      // The invoice's binding tier (finding 3(a)): the still-spendable
      // reference the checkout bound to this subscription, newest bind first.
      // Expiry is not re-checked here — the bind happened while the reference
      // was live and the invoice is Stripe's proof the money moved.
      const subscriptionId = String(values[0]);
      const matches = this.purchaseReferences
        .filter(
          (row) => row.stripe_subscription_id === subscriptionId && row.status === "issued",
        )
        .sort((a, b) => String(b.issued_at).localeCompare(String(a.issued_at)));
      return matches.slice(0, 1).map((row) => ({ id: row.id, account_id: row.account_id }));
    }

    if (text.startsWith("update purchase_references set status = 'paid', used_at = ? where id = ?")) {
      // The invoice-side claim of a bound reference (finding 3(a)): the same
      // conditional issued→paid gate as the checkout claim below, but the bind
      // already recorded checkout_session_id, so this statement leaves it —
      // an invoice event carries no session id. Must stay ahead of the generic
      // claim matcher, whose statement also writes checkout_session_id.
      const [usedAt, referenceId] = values;
      const reference = this.purchaseReferences.find(
        (row) => row.id === referenceId && row.status === "issued",
      );
      if (!reference) return [];
      reference.status = "paid";
      reference.used_at = String(usedAt);
      return [{ account_id: reference.account_id }];
    }

    if (text.startsWith("update purchase_references set status = 'paid'")) {
      // The single-use claim: one conditional UPDATE; a loser gets no rows.
      const [usedAt, checkoutSessionId, referenceId] = values;
      const reference = this.purchaseReferences.find(
        (row) => row.id === referenceId && row.status === "issued",
      );
      if (!reference) return [];
      reference.status = "paid";
      reference.used_at = String(usedAt);
      reference.checkout_session_id = String(checkoutSessionId);
      return [{ account_id: reference.account_id }];
    }

    if (text.startsWith("update purchase_references set status = 'refused'")) {
      const referenceId = String(values[0]);
      let changed = 0;
      for (const row of this.purchaseReferences) {
        if (row.id === referenceId && row.status === "issued") {
          row.status = "refused";
          changed += 1;
        }
      }
      return changed > 0 ? [{ id: referenceId }] : [];
    }

    if (text.startsWith("update purchase_references set status = 'expired'")) {
      const referenceId = String(values[0]);
      let changed = 0;
      for (const row of this.purchaseReferences) {
        if (row.id === referenceId && row.status === "issued") {
          row.status = "expired";
          changed += 1;
        }
      }
      return changed > 0 ? [{ id: referenceId }] : [];
    }

    // --- purchases (D3) -------------------------------------------------------
    if (text.startsWith("insert into purchases (")) {
      const [
        purchaseAccountId,
        stripeEventId,
        purchaseCustomerId,
        purchaseSubscriptionId,
        purchaseInvoiceId,
        purchaseProductId,
        purchasePriceId,
        amountPaid,
        purchaseCurrency,
        purchaseKind,
        purchaseCreatedAt,
      ] = values;
      if (!this.users.some((user) => user.id === purchaseAccountId)) {
        throw new Error("insert or update on table purchases violates foreign key constraint");
      }
      const invoiceId = purchaseInvoiceId == null ? null : String(purchaseInvoiceId);
      if (
        this.purchases.some((row) => row.stripe_event_id === String(stripeEventId)) ||
        (invoiceId !== null &&
          this.purchases.some(
            (row) => row.stripe_invoice_id != null && row.stripe_invoice_id === invoiceId,
          ))
      ) {
        // `on conflict do nothing` on BOTH keys — a replayed event never doubles
        // (stripe_event_id), and the sibling delivery Stripe sends for the SAME
        // invoice (invoice.paid AND invoice.payment_succeeded) never doubles
        // either (the partial stripe_invoice_id key). One payment, one row.
        return [];
      }
      const row: Row = {
        id: `00000000-0000-4000-8000-bbbbbbbb-${String(this.nextPurchaseSeq++).padStart(12, "0")}`,
        account_id: String(purchaseAccountId),
        stripe_event_id: String(stripeEventId),
        stripe_customer_id: purchaseCustomerId == null ? null : String(purchaseCustomerId),
        stripe_subscription_id:
          purchaseSubscriptionId == null ? null : String(purchaseSubscriptionId),
        stripe_invoice_id: invoiceId,
        product_id: purchaseProductId == null ? null : String(purchaseProductId),
        price_id: purchasePriceId == null ? null : String(purchasePriceId),
        amount_paid: amountPaid == null ? null : Number(amountPaid),
        currency: purchaseCurrency == null ? null : String(purchaseCurrency),
        kind: String(purchaseKind),
        created_at: String(purchaseCreatedAt),
      };
      this.purchases.push(row);
      return [{ id: row.id }];
    }

    if (text.startsWith("select account_id from purchases")) {
      // Invoice-grant ownership fallback (D3): the account that BOUGHT the
      // subscription, from the purchases record — newest purchase wins.
      const subscriptionId = String(values[0]);
      const matches = this.purchases
        .filter((row) => row.stripe_subscription_id === subscriptionId)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      return matches.slice(0, 1).map((row) => ({ account_id: row.account_id }));
    }

    if (text.startsWith("select distinct account_id from purchases")) {
      // Revocation identity gate (2026-11-19): the accounts that hold a
      // purchases row for the payload's subscription id — the record of what
      // THIS business sold. Every matching account id, not just the newest.
      const subscriptionId = String(values[0]);
      const ids = new Set(
        this.purchases
          .filter((row) => row.stripe_subscription_id === subscriptionId)
          .map((row) => String(row.account_id)),
      );
      return [...ids].map((account_id) => ({ account_id }));
    }

    if (text.startsWith("update users set is_pro = false, stripe_subscription_id = case")) {
      // customer.subscription.deleted matched by customer id (values: sub, sub,
      // customer) or by email (values: sub, sub, email). The stored
      // subscription id is cleared when the event's id is absent or the same;
      // a different id on the event is left alone.
      const eventSubscriptionId = values[0] == null ? null : String(values[0]);
      const byCustomer = text.includes("where stripe_customer_id = ?");
      const email = String(values[2]).toLowerCase();
      const customerId = byCustomer ? String(values[2]) : null;
      const matched = this.users.filter(
        (user) =>
          (byCustomer && user.stripe_customer_id === customerId) ||
          (!byCustomer && String(user.email).toLowerCase() === email),
      );
      for (const user of matched) {
        user.is_pro = false;
        if (
          eventSubscriptionId === null ||
          (user.stripe_subscription_id != null && user.stripe_subscription_id === eventSubscriptionId)
        ) {
          user.stripe_subscription_id = null;
        }
      }
      return matched.map((user) => ({ id: user.id, email: user.email }));
    }

    if (
      text.startsWith(
        "update users set is_pro = false, stripe_subscription_id = null where stripe_subscription_id = ?",
      )
    ) {
      // customer.subscription.deleted matched by subscription id: the
      // subscription no longer exists, so the stored id goes with the flag.
      const subscriptionId = String(values[0]);
      const matched = this.users.filter((user) => user.stripe_subscription_id === subscriptionId);
      for (const user of matched) {
        user.is_pro = false;
        user.stripe_subscription_id = null;
      }
      return matched.map((user) => ({ id: user.id, email: user.email }));
    }

    if (
      text.startsWith(
        "update users set stripe_subscription_id = null where stripe_subscription_id = ?",
      )
    ) {
      // customer.subscription.deleted matched by subscription id while another
      // active entitlement is preserved: the deleted subscription's stored id
      // is retired, the flag is NOT touched.
      const subscriptionId = String(values[0]);
      const matched = this.users.filter((user) => user.stripe_subscription_id === subscriptionId);
      for (const user of matched) {
        user.stripe_subscription_id = null;
      }
      return matched.map((user) => ({ id: user.id, email: user.email }));
    }

    if (text.startsWith("update users set stripe_subscription_id = case when")) {
      // customer.subscription.deleted with another active entitlement
      // preserved (values: sub, sub, customer-or-email): the stored
      // subscription id is cleared only when it IS the deleted one; is_pro is
      // never touched on this path.
      const eventSubscriptionId = values[0] == null ? null : String(values[0]);
      const byCustomer = text.includes("where stripe_customer_id = ?");
      const email = String(values[2]).toLowerCase();
      const customerId = byCustomer ? String(values[2]) : null;
      const matched = this.users.filter(
        (user) =>
          (byCustomer && user.stripe_customer_id === customerId) ||
          (!byCustomer && String(user.email).toLowerCase() === email),
      );
      for (const user of matched) {
        if (
          eventSubscriptionId !== null &&
          user.stripe_subscription_id != null &&
          user.stripe_subscription_id === eventSubscriptionId
        ) {
          user.stripe_subscription_id = null;
        }
      }
      return matched.map((user) => ({ id: user.id, email: user.email }));
    }

    if (text.startsWith("select id, email, stripe_subscription_id from users where ")) {
      // charge.refunded candidate read, one branch per matching anchor. The
      // handler reads candidates, applies the preservation filter, then clears
      // by id — these selects just report who the anchors match.
      if (text.includes("where stripe_customer_id = ?")) {
        const customerId = String(values[0]);
        return this.users
          .filter((user) => user.stripe_customer_id === customerId)
          .map((user) => ({
            id: user.id,
            email: user.email,
            stripe_subscription_id: user.stripe_subscription_id ?? null,
          }));
      }
      if (text.includes("where stripe_subscription_id = ?")) {
        const subscriptionId = String(values[0]);
        return this.users
          .filter((user) => user.stripe_subscription_id === subscriptionId)
          .map((user) => ({
            id: user.id,
            email: user.email,
            stripe_subscription_id: user.stripe_subscription_id ?? null,
          }));
      }
      const email = String(values[0]).toLowerCase();
      return this.users
        .filter((user) => String(user.email).toLowerCase() === email)
        .map((user) => ({
          id: user.id,
          email: user.email,
          stripe_subscription_id: user.stripe_subscription_id ?? null,
        }));
    }

    if (text.startsWith("update users set is_pro = false where id = ?")) {
      // charge.refunded clearing one preserved-filtered account by primary
      // key. The stored Stripe ids are never touched: the subscription
      // survives a refund and a renewal invoice re-grants against them.
      const userId = String(values[0]);
      const user = this.users.find((candidate) => candidate.id === userId);
      if (!user) return [];
      user.is_pro = false;
      return [{ id: user.id, email: user.email }];
    }

    // --- stripe_events (durable webhook log) --------------------------------
    if (text.startsWith("select id from stripe_events where event_id = ?")) {
      const eventId = String(values[0]);
      return this.stripeEvents
        .filter((row) => row.event_id === eventId)
        .map((row) => ({ id: row.id }));
    }

    if (
      text.startsWith(
        "select subscription_id, customer_id, email, event_created from stripe_events where type in (",
      )
    ) {
      // Ordering-guard query, shared shape on both sides (values: sub, cus,
      // email); which event types the guard covers is a literal in the
      // statement text: the grant side fails grants against recorded
      // deletions AND refunds, the revocation side fails deletions/refunds
      // against recorded grants.
      const [subscriptionId, customerId, email] = values;
      const revocationTypes = ["customer.subscription.deleted", "charge.refunded"];
      const grantTypes = ["checkout.session.completed", "invoice.paid", "invoice.payment_succeeded"];
      const types = text.includes("'charge.refunded'") ? revocationTypes : grantTypes;
      return this.stripeEvents.filter(
        (row) =>
          types.includes(String(row.type)) &&
          ((subscriptionId != null && row.subscription_id === subscriptionId) ||
            (customerId != null && row.customer_id === customerId) ||
            (email != null && row.email === email)),
      );
    }

    if (
      text.startsWith("select type, subscription_id, event_created from stripe_events where (")
    ) {
      // Refund-side "another active entitlement" scan: grants, deletions and
      // refunds anchored to the refund's customer/email (values: deletion
      // type, refund type, cus, email). Which per-subscription rows are
      // active is decided in the handler, not here.
      const customerId = values[2] == null ? null : String(values[2]);
      const email = values[3] == null ? null : String(values[3]);
      return this.stripeEvents.filter(
        (row) =>
          [
            "checkout.session.completed",
            "invoice.paid",
            "invoice.payment_succeeded",
            "customer.subscription.deleted",
            "charge.refunded",
          ].includes(String(row.type)) &&
          ((customerId != null && row.customer_id === customerId) ||
            (email != null && row.email === email)),
      );
    }

    if (text.startsWith("select event_id, type, event_created, payload from stripe_events where event_id = ?")) {
      const eventId = String(values[0]);
      return this.stripeEvents
        .filter((row) => row.event_id === eventId)
        .slice(0, 1)
        .map((row) => ({
          event_id: row.event_id,
          type: row.type,
          event_created: row.event_created,
          payload: row.payload,
        }));
    }

    if (text.startsWith("select event_id, type, event_created, payload from stripe_events")) {
      // The bind-time catch-up (option A, invoice-before-checkout): the paid
      // invoices recorded for one subscription that carry their stored object —
      // the payload the bind re-applies through the ordinary invoice grant
      // path. Oldest first; rows without a payload (other types, legacy rows)
      // are invisible to the catch-up by construction.
      const subscriptionId = String(values[0]);
      return this.stripeEvents
        .filter(
          (row) =>
            (row.type === "invoice.paid" || row.type === "invoice.payment_succeeded") &&
            row.subscription_id === subscriptionId &&
            row.payload != null,
        )
        .sort((a, b) => {
          const aAt = a.event_created == null ? Number.POSITIVE_INFINITY : Number(a.event_created);
          const bAt = b.event_created == null ? Number.POSITIVE_INFINITY : Number(b.event_created);
          if (aAt !== bAt) return aAt - bAt;
          return Number(a.id) - Number(b.id);
        })
        .map((row) => ({
          event_id: row.event_id,
          type: row.type,
          event_created: row.event_created,
          payload: row.payload,
        }));
    }

    if (text.startsWith("select id from purchases where stripe_event_id = ?")) {
      // The catch-up's "already granted" skip: a purchases row keyed by the
      // invoice's own event id is the durable applied marker.
      const eventId = String(values[0]);
      return this.purchases
        .filter((row) => row.stripe_event_id === eventId)
        .map((row) => ({ id: row.id }));
    }

    if (text.startsWith("insert into stripe_events")) {
      const [eventId, type, customerId, subscriptionId, email, eventCreated, payload] = values;
      if (this.stripeEvents.some((row) => row.event_id === String(eventId))) {
        // `on conflict (event_id) do nothing` — a redelivery never fails.
        return [];
      }
      this.stripeEvents.push({
        id: this.nextEventSeq++,
        event_id: String(eventId),
        type: String(type),
        customer_id: customerId == null ? null : String(customerId),
        subscription_id: subscriptionId == null ? null : String(subscriptionId),
        email: email == null ? null : String(email),
        event_created: eventCreated == null ? null : Number(eventCreated),
        // jsonb round-trip: the handler stringifies, Postgres parses; the fake
        // mirrors that so the catch-up reads an object either way.
        payload: payload == null ? null : JSON.parse(String(payload)),
      });
      return [];
    }

    // --- sessions ----------------------------------------------------------
    if (text.startsWith("insert into sessions")) {
      const [tokenHash, userId, createdAt, expiresAt] = values;
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error("insert or update on table sessions violates foreign key constraint");
      }
      this.sessions.push({
        token_hash: String(tokenHash),
        user_id: String(userId),
        created_at: String(createdAt),
        expires_at: String(expiresAt),
      });
      return [];
    }

    if (text.startsWith("select s.expires_at, u.id, u.email, u.is_pro, u.created_at from sessions s")) {
      const tokenHash = String(values[0]);
      const session = this.sessions.find((row) => row.token_hash === tokenHash);
      if (!session) return [];
      const user = this.users.find((candidate) => candidate.id === session.user_id);
      if (!user) return [];
      return [
        {
          expires_at: session.expires_at,
          id: user.id,
          email: user.email,
          is_pro: user.is_pro === true,
          created_at: user.created_at,
        },
      ];
    }

    if (text.startsWith("delete from sessions where token_hash = ?")) {
      const tokenHash = String(values[0]);
      const removed = this.sessions.filter((row) => row.token_hash === tokenHash);
      this.sessions = this.sessions.filter((row) => row.token_hash !== tokenHash);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    if (text.startsWith("delete from sessions where expires_at <= ?")) {
      const now = asTime(values[0]);
      const removed = this.sessions.filter((row) => asTime(row.expires_at) <= now);
      this.sessions = this.sessions.filter((row) => asTime(row.expires_at) > now);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    // --- password_resets (emailed reset tokens) ----------------------------
    if (text.startsWith("delete from password_resets where user_id = ?")) {
      const userId = String(values[0]);
      const removed = this.passwordResets.filter((row) => row.user_id === userId);
      this.passwordResets = this.passwordResets.filter((row) => row.user_id !== userId);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    if (text.startsWith("insert into password_resets")) {
      const [tokenHash, userId, createdAt, expiresAt] = values;
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error("insert or update on table password_resets violates foreign key constraint");
      }
      this.passwordResets.push({
        token_hash: String(tokenHash),
        user_id: String(userId),
        created_at: String(createdAt),
        expires_at: String(expiresAt),
      });
      return [];
    }

    if (text.startsWith("delete from password_resets where token_hash = ?")) {
      const tokenHash = String(values[0]);
      const removed = this.passwordResets.filter((row) => row.token_hash === tokenHash);
      this.passwordResets = this.passwordResets.filter((row) => row.token_hash !== tokenHash);
      return removed.map((row) => ({ user_id: row.user_id, expires_at: row.expires_at }));
    }

    if (text.startsWith("select user_id, expires_at from password_resets where token_hash = ?")) {
      const tokenHash = String(values[0]);
      const row = this.passwordResets.find((candidate) => candidate.token_hash === tokenHash);
      return row ? [{ user_id: row.user_id, expires_at: row.expires_at }] : [];
    }

    if (text.startsWith("update users set password_hash = ? where id = ?")) {
      const passwordHash = String(values[0]);
      const userId = String(values[1]);
      const user = this.users.find((candidate) => candidate.id === userId);
      if (!user) return [];
      user.password_hash = passwordHash;
      return [{ id: user.id }];
    }

    if (text.startsWith("delete from sessions where user_id = ?")) {
      const userId = String(values[0]);
      const removed = this.sessions.filter((row) => row.user_id === userId);
      this.sessions = this.sessions.filter((row) => row.user_id !== userId);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    // --- login_attempts (login rate limiting, see login-guard.ts) -----------
    // Reset-guard check (reset-guard.ts): both counters over kind='reset' rows
    // only (values: email, emailCutoff, email, emailCutoff, ip, ipCutoff, ip,
    // ipCutoff — same positions as the sign-in counter). Must be matched before
    // the sign-in check below: both statements share its prefix and the email
    // alias, and differ in the kind literal.
    if (
      text.startsWith("select (select count(*)::int from login_attempts") &&
      text.includes("kind = 'reset'")
    ) {
      const email = String(values[0]).toLowerCase();
      const emailCutoff = asTime(values[1]);
      const ip = values[4] == null ? null : String(values[4]);
      const ipCutoff = asTime(values[5]);
      const emailRequestRows = this.loginAttempts.filter(
        (row) =>
          String(row.kind) === "reset" &&
          String(row.email).toLowerCase() === email &&
          asTime(row.attempted_at) > emailCutoff,
      );
      const ipRequestRows =
        ip == null
          ? []
          : this.loginAttempts.filter(
              (row) =>
                String(row.kind) === "reset" && row.ip === ip && asTime(row.attempted_at) > ipCutoff,
            );
      return [
        {
          email_requests: emailRequestRows.length,
          oldest_email_request: emailRequestRows.length
            ? new Date(Math.min(...emailRequestRows.map((row) => asTime(row.attempted_at)))).toISOString()
            : null,
          ip_requests: ipRequestRows.length,
          oldest_ip_request: ipRequestRows.length
            ? new Date(Math.min(...ipRequestRows.map((row) => asTime(row.attempted_at)))).toISOString()
            : null,
        },
      ];
    }

    // Guard check for sign-in: email and IP counters in one statement
    // (values: email, emailCutoff, email again, emailCutoff again, ip,
    // ipCutoff, ip again, ipCutoff again). Identified by the email alias,
    // which the IP-only sign-up check below does not carry.
    if (
      text.startsWith("select (select count(*)::int from login_attempts") &&
      text.includes("email = ?")
    ) {
      const email = String(values[0]).toLowerCase();
      const emailCutoff = asTime(values[1]);
      const ip = values[4] == null ? null : String(values[4]);
      const ipCutoff = asTime(values[5]);
      const emailFailureRows = this.loginAttempts.filter(
        (row) => !row.success && String(row.email).toLowerCase() === email && asTime(row.attempted_at) > emailCutoff,
      );
      const ipFailureRows =
        ip == null
          ? []
          : this.loginAttempts.filter(
              (row) => !row.success && row.ip === ip && asTime(row.attempted_at) > ipCutoff,
            );
      return [
        {
          email_fails: emailFailureRows.length,
          oldest_email_fail: emailFailureRows.length
          ? new Date(Math.min(...emailFailureRows.map((row) => asTime(row.attempted_at)))).toISOString()
          : null,
          ip_fails: ipFailureRows.length,
          oldest_ip_fail: ipFailureRows.length
            ? new Date(Math.min(...ipFailureRows.map((row) => asTime(row.attempted_at)))).toISOString()
            : null,
        },
      ];
    }

    // Guard check for sign-up: the per-IP cap only.
    if (text.startsWith("select (select count(*)::int from login_attempts")) {
      const ip = values[0] == null ? null : String(values[0]);
      const ipCutoff = asTime(values[1]);
      const ipFailureRows =
        ip == null
          ? []
          : this.loginAttempts.filter(
              (row) => !row.success && row.ip === ip && asTime(row.attempted_at) > ipCutoff,
            );
      return [
        {
          ip_fails: ipFailureRows.length,
          oldest_ip_fail: ipFailureRows.length
            ? new Date(Math.min(...ipFailureRows.map((row) => asTime(row.attempted_at)))).toISOString()
            : null,
        },
      ];
    }

    if (text.startsWith("delete from login_attempts where attempted_at < ?")) {
      const cutoff = asTime(values[0]);
      const removed = this.loginAttempts.filter((row) => asTime(row.attempted_at) < cutoff);
      this.loginAttempts = this.loginAttempts.filter((row) => asTime(row.attempted_at) >= cutoff);
      return removed.map((row) => ({ id: row.id }));
    }

    if (text.startsWith("delete from login_attempts where email = ? and success = false")) {
      const email = String(values[0]).toLowerCase();
      const removed = this.loginAttempts.filter(
        (row) => !row.success && String(row.email).toLowerCase() === email,
      );
      this.loginAttempts = this.loginAttempts.filter(
        (row) => row.success || String(row.email).toLowerCase() !== email,
      );
      return removed.map((row) => ({ id: row.id }));
    }

    if (text.startsWith("insert into login_attempts")) {
      const [email, ip, success, attemptedAt, kind] = values;
      const row: Row = {
        id: this.nextId++,
        email: email == null ? null : String(email),
        ip: ip == null ? null : String(ip),
        success: success === true,
        attempted_at: String(attemptedAt),
        // Real schema default 'signin': only reset-guard names a kind.
        kind: kind == null ? "signin" : String(kind),
      };
      this.loginAttempts.push(row);
      return [];
    }

    // --- free_generation_claims (one free generation per account, ever) ------
    // The conditional insert IS the atomic claim: an existing row for the user
    // makes it a no-op (the real unique index on user_id would), reported as
    // an empty result just like `on conflict do nothing returning`.
    if (text.startsWith("insert into free_generation_claims")) {
      const userId = String(values[0]);
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error(
          "insert or update on table free_generation_claims violates foreign key constraint",
        );
      }
      if (this.freeGenerationClaims.some((row) => row.user_id === userId)) {
        return [];
      }
      const claimedAt = new Date().toISOString();
      const row: Row = {
        id: `00000000-0000-4000-8000-cccccccc-${String(this.nextReferenceSeq++).padStart(12, "0")}`,
        user_id: userId,
        state: "claimed",
        claimed_at: claimedAt,
        spent_at: null,
      };
      this.freeGenerationClaims.push(row);
      return [{ id: row.id, user_id: row.user_id, claimed_at: claimedAt }];
    }

    if (text.startsWith("select id, state, claimed_at from free_generation_claims")) {
      const userId = String(values[0]);
      return this.freeGenerationClaims
        .filter((row) => row.user_id === userId)
        .map((row) => ({ id: row.id, state: row.state, claimed_at: row.claimed_at }));
    }

    if (text.startsWith("delete from free_generation_claims")) {
      // Release-on-failure and the stale-orphan reclaim, both conditional on
      // the claim row's own id.
      const claimId = String(values[0]);
      const removed = this.freeGenerationClaims.filter((row) => row.id === claimId);
      this.freeGenerationClaims = this.freeGenerationClaims.filter((row) => row.id !== claimId);
      return removed.map((row) => ({ id: row.id, user_id: row.user_id }));
    }

    if (text.startsWith("update free_generation_claims set state = 'spent'")) {
      const [spentAt, claimId] = values;
      // The late-settlement guard (spendClaimIfHeld) spends conditionally on
      // `state = 'claimed'` and returns the row it spent; a claim that was
      // reclaimed meanwhile is gone or already spent, so it reports no rows.
      const conditional = text.includes("and state = 'claimed'");
      const updated: Row[] = [];
      for (const row of this.freeGenerationClaims) {
        if (row.id === String(claimId) && (!conditional || row.state === "claimed")) {
          row.state = "spent";
          row.spent_at = String(spentAt);
          updated.push({ id: row.id });
        }
      }
      return updated;
    }

    if (
      text.startsWith(
        "with spend as ( update free_generation_claims set state = 'spent'",
      ) &&
      text.includes("from spend returning id")
    ) {
      // The atomic spend-and-save (owner merge blocker 2026-11-25): ONE
      // statement, so the fake must give it the atomicity the real one has.
      // The spend matches only this claim row while it is still `claimed`,
      // and the generations insert reads FROM the spend — zero spent rows
      // commit nothing (a reclaimed claim saves nothing), one spent row
      // commits both together, and a throw anywhere leaves the claim exactly
      // as it was.
      const [spentAt, claimId, genUserId, inputsJson, outputsJson] = values;
      const claim = this.freeGenerationClaims.find(
        (row) => row.id === String(claimId) && row.state === "claimed",
      );
      if (!claim) return []; // the update matched nothing: the insert reads an empty set
      if (!this.users.some((user) => user.id === String(genUserId))) {
        throw new Error("insert or update on table generations violates foreign key constraint");
      }
      claim.state = "spent";
      claim.spent_at = String(spentAt);
      const row: Row = {
        id: this.id(),
        user_id: String(genUserId),
        inputs: JSON.parse(String(inputsJson)) as unknown,
        outputs: JSON.parse(String(outputsJson)) as unknown,
        created_at: new Date().toISOString(),
      };
      this.generations.push(row);
      return [{ id: row.id }];
    }

    // --- generations -------------------------------------------------------
    // All-time count (the free one-per-account rule reads successes ever, not
    // per day). Matched before the per-day count, which carries created_at.
    if (
      text.startsWith("select count(*)::int as used from generations") &&
      !text.includes("created_at")
    ) {
      const userId = String(values[0]);
      const used = this.generations.filter((row) => row.user_id === userId).length;
      return [{ used }];
    }

    if (text.startsWith("select count(*)::int as used from generations")) {
      const userId = String(values[0]);
      const since = asTime(values[1]);
      const used = this.generations.filter(
        (row) => row.user_id === userId && asTime(row.created_at) >= since,
      ).length;
      return [{ used }];
    }

    if (text.startsWith("insert into generations")) {
      const [userId, inputs, outputs] = values;
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error("insert or update on table generations violates foreign key constraint");
      }
      const row: Row = {
        id: this.id(),
        user_id: String(userId),
        inputs: JSON.parse(String(inputs)) as unknown,
        outputs: JSON.parse(String(outputs)) as unknown,
        created_at: new Date().toISOString(),
      };
      this.generations.push(row);
      return [{ id: row.id }];
    }

    if (text.startsWith("select id, inputs, outputs, created_at from generations")) {
      const userId = String(values[0]);
      const limit = Number(values[1]);
      return this.generations
        .filter((row) => row.user_id === userId)
        .sort((a, b) => asTime(b.created_at) - asTime(a.created_at))
        .slice(0, limit);
    }

    throw new Error(`FakeDb does not implement this statement: ${text.slice(0, 120)}`);
  }
}
