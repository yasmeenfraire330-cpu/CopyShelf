import { hashPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "~/lib/accounts/password";
import { consumeResetToken, createResetToken, hashResetToken, type CreatedResetToken } from "~/lib/accounts/reset-tokens";
import type { Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";
import { MESSAGES, isValidEmail, normalizeEmail } from "~/lib/accounts/users";

/**
 * The password-reset flow: request a link, then complete it with a new password.
 *
 * Pure data access — no cookies, no mail, no server functions — so the tests can
 * drive it with the fake database exactly like users.ts. The mail step belongs to
 * mail.ts, the visitor-facing server wrappers to server.ts.
 *
 * Anti-enumeration posture matches users.ts (unified errors):
 *   - a request for an address with no account reports the same ok/message as one
 *     that has an account, and mints no token;
 *   - an expired, used or made-up reset token gets one generic message that never
 *     reveals whether an address has an account.
 *
 * Completing a reset also deletes that account's sessions: whoever is signed in
 * on a stolen session must not stay signed in through the password change.
 */

export const RESET_MESSAGES = {
  /** The unified request response — identical with and without an account. */
  emailSent:
    "If an account exists for that email, a password-reset link is on its way. It expires in 60 minutes and works once — check your spam folder if it doesn't arrive.",
  /** One message for an invalid, expired, used or made-up token. */
  linkInvalid:
    "That reset link is invalid, expired or already used. Request a fresh one from the sign-in page — links last one hour and work once.",
  resetDone: "Your password has been changed. Sign in with the new one to keep going.",
} as const;

/**
 * The failure codes the reset REQUEST flow can actually emit — deliberately
 * narrower than the shared AuthFailure union. Signup-only codes
 * ("email_taken") and sign-in-only codes ("invalid_credentials",
 * "rate_limited") cannot occur on this path, and "unavailable" is decided by
 * the server wrapper before the flow runs. Keeping the failure branch tight is
 * what lets server.ts pass these codes straight through the visitor-facing
 * ResetOutcome contract (TS2322 at the call site) — a type-level
 * normalization only: values, responses and the no-enumeration posture are
 * untouched.
 */
export type ResetRequestFailure = {
  ok: false;
  code: "invalid_input" | "server_error";
  message: string;
};

export type ResetRequestResult =
  | { ok: true; /** Whether an account matched — never surfaced to the visitor. */ found: boolean; email: string; reset: CreatedResetToken | null }
  | ResetRequestFailure;

export type ResetCompletionResult =
  | { ok: true }
  | {
      ok: false;
      code: "invalid_input" | "invalid_token" | "server_error";
      message: string;
    };

/**
 * Request a reset link. The visitor sees the same outcome either way; the
 * `reset` payload is what the caller turns into an email when it is not null.
 */
export async function requestPasswordResetUser(
  db: Sql,
  input: { email: unknown },
  now: number = Date.now(),
): Promise<ResetRequestResult> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) {
    return { ok: false, code: "invalid_input", message: MESSAGES.invalidEmail };
  }

  try {
    const rows = await db<{ id: unknown }>`
      select id from users where email = ${email} limit 1
    `;
    const row = rows[0];
    if (!row) {
      // No account, no token, no hint in the log — the response stays identical.
      return { ok: true, found: false, email, reset: null };
    }

    const reset = await createResetToken(db, String(row.id), now);
    return { ok: true, found: true, email, reset };
  } catch (error) {
    console.error("[copyshelf] password-reset request failed", error);
    return { ok: false, code: "server_error", message: MESSAGES.serverError };
  }
}

/**
 * Look up a token WITHOUT spending it — the check the reset page runs on load,
 * so an expired, used or made-up link shows its message immediately instead of
 * offering a password form that can only end in rejection. The token stays
 * spendable; the authoritative check happens inside the completion flow.
 * One generic outcome for every bad-token shape: no hint about accounts.
 */
export async function verifyResetTokenUser(
  db: Sql,
  token: unknown,
  now: number = Date.now(),
): Promise<boolean> {
  if (typeof token !== "string" || token === "") return false;
  try {
    const rows = await db<{ user_id: unknown; expires_at: unknown }>`
      select user_id, expires_at from password_resets where token_hash = ${hashResetToken(token)} limit 1
    `;
    const row = rows[0];
    if (!row) return false;
    const expiresAt = new Date(toIso(row.expires_at)).getTime();
    return Number.isFinite(expiresAt) && expiresAt > now;
  } catch (error) {
    console.error("[copyshelf] reset-token check failed", error);
    return false;
  }
}

export type ResetCompletionInput = { token: unknown; password: unknown };

/**
 * Spend a reset token and set the new password — argon2id via the same hash as
 * signup, never the plaintext. Password validation runs before the token is
 * spent, so a typo doesn't burn the link; an invalid or expired token is spent
 * by the lookup itself (and cleaned up) but never changes a password.
 */
export async function completePasswordResetUser(
  db: Sql,
  input: ResetCompletionInput,
  now: number = Date.now(),
): Promise<ResetCompletionResult> {
  const password = typeof input.password === "string" ? input.password : "";
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, code: "invalid_input", message: MESSAGES.shortPassword };
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return { ok: false, code: "invalid_input", message: MESSAGES.longPassword };
  }

  const token = typeof input.token === "string" ? input.token : "";
  if (!token) return { ok: false, code: "invalid_token", message: RESET_MESSAGES.linkInvalid };

  try {
    const spent = await consumeResetToken(db, token, now);
    if (!spent.ok) return { ok: false, code: "invalid_token", message: RESET_MESSAGES.linkInvalid };

    const passwordHash = await hashPassword(password);
    await db`
      update users set password_hash = ${passwordHash} where id = ${spent.userId}
    `;
    // A password change signs that account out everywhere — an existing session
    // must not survive the very event that says "someone else may know it".
    await db`
      delete from sessions where user_id = ${spent.userId}
    `;
    return { ok: true };
  } catch (error) {
    console.error("[copyshelf] password reset completion failed", error);
    return { ok: false, code: "server_error", message: MESSAGES.serverError };
  }
}
