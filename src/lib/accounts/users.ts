import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, verifyPassword } from "~/lib/accounts/password";
import type { AuthFailure, AuthResult, PublicUser, Row, Sql } from "~/lib/accounts/types";
import type { RequestLogger } from "~/lib/request-log";
import { toIso } from "~/lib/accounts/types";

/**
 * Account creation and sign-in. Pure data access — no cookies, no server
 * functions — so it can be exercised directly by the test suite.
 *
 * Rules that matter for honesty and safety:
 *   - the email is trimmed and lowercased before it is stored or looked up;
 *   - a password hash never leaves this module, and the plaintext is never
 *     stored, logged or returned;
 *   - a duplicate email gets a clear message, not a generic failure;
 *   - a wrong email and a wrong password get the *same* message, so the endpoint
 *     cannot be used to check which addresses have accounts.
 */

export const EMAIL_MAX_LENGTH = 254;
/** Matches the Last updated date on /terms. */
export const TERMS_VERSION = "2026-11-28";

const DUPLICATE_KEY = "23505";

export function normalizeEmail(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

export function isValidEmail(email: string): boolean {
  if (!email || email.length > EMAIL_MAX_LENGTH) return false;
  // Deliberately plain: one @, something before it, a dot-suffixed domain, no spaces.
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function failure(code: AuthFailure["code"], message: string): AuthFailure {
  return { ok: false, code, message };
}

export const MESSAGES = {
  invalidEmail: "That doesn't look like an email address. Check it and try again.",
  termsRequired: "Please acknowledge and agree to the Terms and Privacy Policy before creating your account.",
  shortPassword: `Your password needs at least ${String(PASSWORD_MIN_LENGTH)} characters.`,
  longPassword: `Your password is too long — keep it under ${String(PASSWORD_MAX_LENGTH)} characters.`,
  emailTaken: "There's already an account with that email. Sign in instead, or use a different email.",
  badCredentials: "That email and password don't match an account. Check them and try again.",
  unavailable:
    "Accounts aren't switched on yet — the generator still works without signing in, but nothing can be saved to an account right now.",
  serverError: "Something went wrong on our side, so nothing was changed. Please try again.",
} as const;

function publicUser(row: Row): PublicUser {
  return {
    id: String(row.id),
    email: String(row.email),
    isPro: row.is_pro === true,
    createdAt: toIso(row.created_at),
  };
}

function isDuplicateEmail(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === DUPLICATE_KEY;
}

/**
 * A throwaway hash used when no account matches, so a sign-in attempt against an
 * unknown address costs the same time as one against a known address. Created
 * lazily, once per process.
 */
let decoyHash: Promise<string> | null = null;
function decoyPasswordHash(): Promise<string> {
  decoyHash ??= hashPassword("copyshelf-decoy-password-not-an-account");
  return decoyHash;
}

export type Credentials = { email: unknown; password: unknown; acceptedTerms?: unknown };

function checkCredentials(input: Credentials): AuthFailure | null {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return failure("invalid_input", MESSAGES.invalidEmail);

  const password = typeof input.password === "string" ? input.password : "";
  if (password.length < PASSWORD_MIN_LENGTH) return failure("invalid_input", MESSAGES.shortPassword);
  if (password.length > PASSWORD_MAX_LENGTH) return failure("invalid_input", MESSAGES.longPassword);
  return null;
}

/**
 * Create an account. Rejects a duplicate email — including a differently-cased
 * variant of one — with a message the merchant can act on.
 */
export async function signUpUser(db: Sql, input: Credentials, log?: RequestLogger): Promise<AuthResult> {
  if (input.acceptedTerms !== true) return failure("invalid_input", MESSAGES.termsRequired);
  const problem = checkCredentials(input);
  if (problem) return problem;

  const email = normalizeEmail(input.email);
  const password = input.password as string;

  try {
    const existing = await db<Row>`
      select id from users where email = ${email} limit 1
    `;
    if (existing.length > 0) return failure("email_taken", MESSAGES.emailTaken);

    const passwordHash = await hashPassword(password);
    const inserted = await db<Row>`
      insert into users (email, password_hash, terms_accepted_at, terms_version)
      values (${email}, ${passwordHash}, ${new Date().toISOString()}::timestamptz, ${TERMS_VERSION})
      returning id, email, is_pro, created_at
    `;
    const row = inserted[0];
    if (!row) return failure("server_error", MESSAGES.serverError);
    return { ok: true, user: publicUser(row) };
  } catch (error) {
    if (isDuplicateEmail(error)) return failure("email_taken", MESSAGES.emailTaken);
    if (log) log.error("signup account creation failed", error);
    else console.error("[copyshelf] sign-up failed", error);
    return failure("server_error", MESSAGES.serverError);
  }
}

/**
 * Check an email + password pair. The failure message is identical whether the
 * email is unknown or the password is wrong.
 */
export async function signInUser(db: Sql, input: Credentials): Promise<AuthResult> {
  const problem = checkCredentials(input);
  if (problem) return problem;

  const email = normalizeEmail(input.email);
  const password = input.password as string;

  try {
    const rows = await db<Row>`
      select id, email, password_hash, is_pro, created_at from users where email = ${email} limit 1
    `;
    const row = rows[0];

    if (!row) {
      // Spend the same hashing time as a real check, then fail identically.
      await verifyPassword(password, await decoyPasswordHash());
      return failure("invalid_credentials", MESSAGES.badCredentials);
    }

    const matches = await verifyPassword(password, String(row.password_hash ?? ""));
    if (!matches) return failure("invalid_credentials", MESSAGES.badCredentials);

    return { ok: true, user: publicUser(row) };
  } catch (error) {
    console.error("[copyshelf] sign-in failed", error);
    return failure("server_error", MESSAGES.serverError);
  }
}
