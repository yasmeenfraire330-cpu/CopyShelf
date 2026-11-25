import type { Sql } from "~/lib/accounts/types";

/**
 * Accounts schema for CopyShelf.
 *
 * Idempotent by construction (`if not exists` everywhere), so it is safe to run
 * on every cold start and safe to re-run by hand. It is applied automatically on
 * the first database use of a process (`ensureSchema`) and can be run manually
 * with `bun run migrate` — see ACCOUNTS.md at the site root.
 *
 * Nothing here touches secrets; the statements are plain DDL.
 */

const STATEMENTS: string[] = [
  `create table if not exists users (
     id uuid primary key default gen_random_uuid(),
     email text not null,
     password_hash text not null,
     is_pro boolean not null default false,
     created_at timestamptz not null default now(),
     terms_accepted_at timestamptz,
     terms_version text
   )`,
  // Email is normalised to lowercase before it is stored; the unique index on
  // lower(email) is the belt-and-braces guard so a casing slip can never create
  // a second account for the same address.
  `create unique index if not exists users_email_key on users (lower(email))`,
  // Adds the Pro flag to a users table created before it existed; a no-op when
  // the column is already there (either from the create above or a prior run).
  `alter table users add column if not exists is_pro boolean not null default false`,
  // Nullable on existing accounts; every new signup writes both values atomically
  // with the account row. Adding them rewrites no existing user data.
  `alter table users add column if not exists terms_accepted_at timestamptz`,
  `alter table users add column if not exists terms_version text`,
  // Links an account to the Stripe customer/subscription that paid for it, so
  // lifecycle events that carry no email (a real customer.subscription.deleted
  // event carries only the ids) can still find the account. Nullable: accounts
  // that predate this column have no ids until their next checkout completes.
  `alter table users add column if not exists stripe_customer_id text`,
  `alter table users add column if not exists stripe_subscription_id text`,
  `create table if not exists sessions (
     token_hash text primary key,
     user_id uuid not null references users (id) on delete cascade,
     created_at timestamptz not null default now(),
     expires_at timestamptz not null
   )`,
  `create index if not exists sessions_user_id_idx on sessions (user_id)`,
  `create index if not exists sessions_expires_at_idx on sessions (expires_at)`,
  // Password-reset tokens: the same shape as sessions, but for the emailed link
  // that changes a password. Only a SHA-256 hash of the emailed token is stored;
  // a row is deleted in the same statement that spends it, and a new request
  // removes any token still outstanding for the account (see reset-tokens.ts).
  `create table if not exists password_resets (
     token_hash text primary key,
     user_id uuid not null references users (id) on delete cascade,
     created_at timestamptz not null default now(),
     expires_at timestamptz not null
   )`,
  `create index if not exists password_resets_user_id_idx on password_resets (user_id)`,
  `create index if not exists password_resets_expires_at_idx on password_resets (expires_at)`,
  `create table if not exists generations (
     id uuid primary key default gen_random_uuid(),
     user_id uuid not null references users (id) on delete cascade,
     inputs jsonb not null,
     outputs jsonb not null,
     created_at timestamptz not null default now()
   )`,
  // Serves both the per-account daily count and the saved-history list.
  `create index if not exists generations_user_created_idx on generations (user_id, created_at desc)`,
  // Durable Stripe webhook log (see src/lib/accounts/stripe-webhook.ts).
  //
  // Two guards live here, both persistent so a replayed or late-delivered
  // event can never re-grant Pro after a cancellation:
  //   1. Idempotency — `event_id` is unique; a redelivered event is a no-op.
  //   2. Ordering — every processed grant/deletion is recorded with Stripe's
  //      own `created` timestamp, so a grant older than the recorded deletion
  //      for the same subscription/customer/email is ignored (and vice versa:
  //      a deletion older than a newer grant never clears it).
  `create table if not exists stripe_events (
     id bigserial primary key,
     event_id text not null unique,
     type text not null,
     customer_id text,
     subscription_id text,
     email text,
     event_created bigint,
     processed_at timestamptz not null default now(),
     payload jsonb
  )`,
  // The invoice payload column (option A, invoice-before-checkout proposal
  // 2026-11-25): a paid invoice delivered BEFORE the checkout that binds its
  // subscription's reference is recorded here with its own object, so the later
  // bind can RE-APPLY it through the same invoice grant path — the app holds no
  // Stripe API key, so the bind-time catch-up's only source of the invoice's
  // price evidence is this record. Nullable: only paid-invoice grant-path
  // records carry it; every other row (and legacy rows) stay null and are
  // invisible to the catch-up.
  `alter table stripe_events add column if not exists payload jsonb`,
  // The guard queries anchor on whichever ids/email an event carries.
  `create index if not exists stripe_events_subscription_idx on stripe_events (subscription_id)`,
  `create index if not exists stripe_events_customer_idx on stripe_events (customer_id)`,
  `create index if not exists stripe_events_email_idx on stripe_events (email)`,
  // Login rate limiting (see login-guard.ts): one row per recorded sign-in or
  // sign-up attempt. Failure rows drive the per-email cooldown and the per-IP
  // spray cap; success rows are the audit trail and their write is what clears
  // an email's failure streak. Rows older than 24h are pruned on every write,
  // so the table stays small without a scheduled job.
  //
  // `kind` separates the species of row inside the one shared attempt log:
  // 'signin' (the default, covering sign-in and sign-up guard rows) and
  // 'reset' (password-reset requests recorded by reset-guard.ts, written with
  // success=true so no login-guard counter — which only counts
  // success=false — can ever see them). The column exists so reset counters
  // count reset rows only, never a sign-in success row.
  `create table if not exists login_attempts (
     id bigserial primary key,
     email text not null,
     ip text,
     success boolean not null default false,
     attempted_at timestamptz not null default now()
   )`,
  // Adds the row-species tag to a login_attempts table created before it
  // existed; a no-op when the column is already there. Existing rows (and every
  // row the login guard writes, which names its columns explicitly) default to
  // 'signin', so the login guard's behaviour is unchanged.
  `alter table login_attempts add column if not exists kind text not null default 'signin'`,
  `create index if not exists login_attempts_email_time_idx on login_attempts (email, attempted_at)`,
  `create index if not exists login_attempts_ip_time_idx on login_attempts (ip, attempted_at)`,
  `create index if not exists login_attempts_attempted_idx on login_attempts (attempted_at)`,
  // Purchase references (see purchases.ts, D3 design 2026-11-19): the ONLY
  // account-binding a Pro grant may travel on. The signed-in account requests a
  // reference, the server stores just the SHA-256 hash of the issued token bound
  // to the account, and the buyer carries the token to Stripe's Payment Link as
  // `client_reference_id`. One reference, one checkout attempt, 24 hours.
  // Additive — nothing existing changes shape, `users.is_pro` is untouched.
  `create table if not exists purchase_references (
     id uuid primary key default gen_random_uuid(),
     reference_hash text not null unique,
     account_id uuid not null references users (id) on delete cascade,
     issued_at timestamptz not null,
     expires_at timestamptz not null,
     used_at timestamptz,
     checkout_session_id text,
     status text not null default 'issued'
   )`,
  `create index if not exists purchase_references_account_idx on purchase_references (account_id)`,
  `create index if not exists purchase_references_expires_idx on purchase_references (expires_at)`,
  // The checkout-time binding (finding 3(a), 2026-11-25): a real
  // checkout.session.completed payload carries no line_items and the app holds
  // no Stripe API key to fetch them, so the grant waits for the subscription's
  // first invoice (whose lines carry the price ids). The bind records WHICH
  // subscription the verified reference was spent on, so that invoice can find
  // the account and claim the reference. Nullable: references bound before it
  // existed have no subscription id until their next checkout completes.
  `alter table purchase_references add column if not exists stripe_subscription_id text`,
  `create index if not exists purchase_references_subscription_idx on purchase_references (stripe_subscription_id)`,
  // Purchases (D3 design §3.2): one row per ACCEPTED payment, so "what was
  // bought" is answerable — the allowlisted price, the amount, the Stripe ids.
  // `stripe_event_id` is unique, which makes a redelivery a no-op here too.
  `create table if not exists purchases (
     id uuid primary key default gen_random_uuid(),
     account_id uuid not null references users (id) on delete cascade,
     stripe_event_id text not null unique,
     stripe_customer_id text,
     stripe_subscription_id text,
     stripe_invoice_id text,
     product_id text,
     price_id text,
     amount_paid bigint,
     currency text,
     kind text not null,
     created_at timestamptz not null
   )`,
  `create index if not exists purchases_account_idx on purchases (account_id)`,
  `create index if not exists purchases_subscription_idx on purchases (stripe_subscription_id)`,
  // One Stripe payment can be delivered as BOTH invoice.paid and
  // invoice.payment_succeeded — different event ids, the SAME invoice id — so
  // the per-event key above cannot dedup them. This partial unique index caps
  // one INVOICE at one purchases row: the sibling delivery conflicts here and
  // the insert no-ops (see insertPurchase). Partial on purpose: the column is
  // nullable and a purchase recorded without an invoice id stays unconstrained.
  `create unique index if not exists purchases_stripe_invoice_id_key on purchases (stripe_invoice_id) where stripe_invoice_id is not null`,
  // Free-tier credit (see free-credit.ts, 2026-11-25): ONE successful
  // generation per free account, ever. The primary key on user_id is the
  // serialization point — `insert ... on conflict (user_id) do nothing
  // returning` claims the credit atomically, so two concurrent requests can
  // never both generate. A claim is released on a failed generation and marked
  // state='spent' on a successful one; `generations` rows (successes only)
  // are the other spend record, which is also what makes accounts created
  // before this change show as used up with no backfill. `on delete cascade`
  // follows the account out when it is deleted.
  `create table if not exists free_generation_claims (
     id uuid primary key default gen_random_uuid(),
     user_id uuid not null unique references users (id) on delete cascade,
     state text not null default 'claimed',
     claimed_at timestamptz not null default now(),
     spent_at timestamptz
   )`,
];

/** Run the DDL straight through. Always safe to call; never cached. */
export async function applySchema(db: Sql): Promise<void> {
  for (const statement of STATEMENTS) {
    // Tagged-template call with no interpolated values: the driver sends the
    // statement as a parameterless query.
    const strings = Object.assign([statement], { raw: [statement] }) as unknown as TemplateStringsArray;
    await db(strings);
  }
}

type SchemaCache = { db: Sql; promise: Promise<void> } | null;

/**
 * Memoised migration: at most one attempt per process per database handle.
 * If the attempt fails (database not reachable yet), the cache is cleared so the
 * next request can retry rather than being stuck with a rejected promise.
 */
let cache: SchemaCache = null;

export function ensureSchema(db: Sql): Promise<void> {
  if (cache && cache.db === db) return cache.promise;

  const promise = applySchema(db);
  cache = { db, promise };
  promise.catch((error: unknown) => {
    if (cache && cache.promise === promise) cache = null;
    console.error("[copyshelf] accounts schema migration failed", error);
  });
  return promise;
}

/** Test seam: forget the memoised migration. */
export function resetSchemaCache(): void {
  cache = null;
}

/** Exposed so the manual migration script and ACCOUNTS.md stay in step. */
export const SCHEMA_STATEMENTS: readonly string[] = STATEMENTS;
