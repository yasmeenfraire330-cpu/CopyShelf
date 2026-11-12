# CopyShelf accounts — server core

The accounts backend is built, unit-tested and wired into the generator. It is
**not** exposed as UI yet: there is no sign-up form, no sign-in page and no saved
history view. Those are the next step, and they call the server functions listed
below.

Nothing here changes how the generator writes copy. Anonymous visitors keep
exactly the behaviour they have today. When the database is absent, every account
feature degrades honestly — the generator still works, and no account screen will
pretend to work.

## Files

| File | What it does |
| --- | --- |
| `src/lib/accounts/types.ts` | Shared types (`Sql`, `PublicUser`, auth results), timestamp coercion |
| `src/lib/accounts/db.ts` | Thin adapter over the existing Neon helper in `src/db.ts`; `isDatabaseConfigured()` |
| `src/lib/accounts/schema.ts` | Idempotent DDL, memoised migration (`ensureSchema`) |
| `src/lib/accounts/password.ts` | `Bun.password` argon2id, scrypt fallback; hash/verify |
| `src/lib/accounts/users.ts` | `signUpUser`, `signInUser`, email normalisation, visitor-facing messages |
| `src/lib/accounts/login-guard.ts` | DB-backed login rate limiting: per-email cooldown + per-IP spray cap |
| `src/lib/accounts/sessions.ts` | 32-byte tokens, SHA-256 storage, 30-day expiry, revoke, cleanup |
| `src/lib/accounts/quota.ts` | `DAILY_GENERATION_CAP`, per-account daily count, allowance decision |
| `src/lib/accounts/save.ts` | Save a successful generation; list saved history |
| `src/lib/accounts/server.ts` | `signUp`, `signIn`, `signOut`, `currentUser` server functions + cookie wiring |
| `src/lib/accounts/__tests__/` | Fake database + the test suite |
| `scripts/migrate.ts` | Manual migration entry point |

## Schema

Applied automatically on the first database use of each server process, and safe
to run by hand at any time:

```bash
bun run migrate      # needs DATABASE_URL in the environment
```

```sql
users        (id uuid pk default gen_random_uuid(), email text,
              password_hash text, created_at timestamptz)
             unique index users_email_key on lower(email)

sessions     (token_hash text pk, user_id uuid fk → users on delete cascade,
              created_at timestamptz, expires_at timestamptz)
             indexes on user_id and expires_at

generations  (id uuid pk default gen_random_uuid(), user_id uuid fk → users on delete cascade,
              inputs jsonb, outputs jsonb, created_at timestamptz)
             index generations_user_created_idx on (user_id, created_at desc)

login_attempts (id bigserial pk, email text not null, ip text nullable,
                success boolean not null, attempted_at timestamptz not null default now())
             indexes on (email, attempted_at), (ip, attempted_at), (attempted_at)
```

`inputs` stores product name, category, raw notes, target customer, tone and
include-words; `outputs` stores the title, the five bullets, the description and
the meta description exactly as returned.

## Login rate limiting

`src/lib/accounts/login-guard.ts`, applied inside the `signIn` and `signUp`
server functions before any credential work:

- **Per email:** 5 failed sign-ins in a 15-minute window pause further sign-in
  attempts for that email (a wrong-password brute force on one address).
- **Per IP:** 30 failed attempts in a 1-hour window pause further attempts from
  that address, across all emails (password-spray across many addresses).
  Sign-up failures count toward the IP cap only — a failed sign-up can never
  lock sign-in for the email it named.
- A successful sign-in clears that email's failure streak.
- Attempts refused by the guard are recorded nowhere, so hammering a locked
  account never extends the lock; every cooldown expires by itself and there
  is no manual unlock. The lockout response is identical whether or not the
  email has an account (the guard never reads `users`).
- Only rows for actual processed attempts are recorded (a malformed email is
  never recorded); rows older than 24 hours are pruned on every recorded
  attempt, so the table stays small without a scheduled job.
- The IP comes from the same `x-forwarded-for` read the generator limiter uses;
  when it is unreadable the caller is covered by the per-email cap only.

## Authentication

- Emails are trimmed and lowercased before storage and lookup; duplicates —
  including different casing — are rejected with a clear message.
- Passwords are hashed with `Bun.password` (argon2id) in this runtime and verified
  against a self-describing format; if `Bun.password` is missing the code falls
  back to scrypt from `node:crypto`. Neither the hash nor the plaintext is ever
  stored, logged or returned to a browser.
- A wrong email and a wrong password return the identical message.
- `signUp`, `signIn`, `signOut` and `currentUser` are `createServerFn` endpoints in
  `src/lib/accounts/server.ts`.

## Sessions

- Random 32-byte token, base64url, delivered in the cookie `cs_sess`
  (`httpOnly`, `secure`, `sameSite=lax`, 30-day `maxAge`).
- Only `sha256(token)` is stored in `sessions.token_hash`.
- Expired sessions are rejected and deleted when presented; `deleteExpiredSessions`
  clears them in bulk. Sign-out deletes the row and the cookie.

## Per-account daily cap

`DAILY_GENERATION_CAP = 20` lives in **`src/lib/accounts/quota.ts`**. It is a
fair-use ceiling for the free beta, not a price and not a paid tier — it is never
presented as one.

- Counted over the **UTC day** from `generations.created_at`.
- Checked **before** the model call, in `generateCopy`.
- A capped account gets a clear message with the real number of hours until the
  reset ("…resets in about N hours"); nothing is generated and no fake number is
  shown.
- Anonymous (signed-out) visitors are unaffected: they keep the existing in-memory
  per-IP limit (6 per 10 minutes) plus the site-wide hourly ceiling.
- Signed-in requests still count against the site-wide hourly ceiling, so one
  account cannot spend the whole site's budget.
- If the allowance cannot be checked (database unreachable), the request is
  refused rather than allowed — never silently uncapped.

Change the allowance in one place: edit `DAILY_GENERATION_CAP`.

## Saving

A successful generation is saved for the signed-in account through
`saveGeneration()`, after the output has passed the length/format checks and
before the response goes back. Failures are logged server-side and swallowed: the
merchant always keeps the copy they generated. Nothing is saved for anonymous
visitors or for failed generations.

## Runbook — switching accounts on once the database is connected

1. Confirm the app can see a database (server-side only; never print the value):
   `bun run migrate` on the machine should print
   `Schema is up to date: users, sessions, generations.`
2. `bun run test` — the accounts suite must pass (no database required).
3. `bun run publish`, then check the live site still serves and the generator still
   loads (signed out).
4. Exercise the endpoints server-side, e.g. from a shell against the live site:
   - `signUp` → creates a row in `users`, sets `cs_sess`, returns `{ ok: true, user }`
   - `signIn` with the same email in different casing → succeeds
   - `signIn` with a wrong password → `invalid_credentials`
   - `currentUser` with the cookie → `{ signedIn: true, … }`
   - `signOut`, then `currentUser` → `{ signedIn: false }`
5. Generate copy while signed in, then check
   `select count(*) from generations where user_id = …` — it should increase by one,
   and the saved `inputs`/`outputs` must match what was on screen.
6. Cap check: insert 20 rows for one account for today and confirm the next
   generation is refused with the "resets in about N hours" message.
7. Watch the server log (`.run/server.log`) for `[copyshelf]` errors from the
   accounts paths.

## Not built yet

- Any UI: sign-up/sign-in forms, a "saved generations" view, an account menu.
- Removing/renaming saved generations, password reset, email verification.
- Nothing has been run against a real database yet: schema creation, the cookie
  round trip and the saved-history read are all verified only against the fake.
