import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import { ensureSchema } from "~/lib/accounts/schema";
import { usageForSession } from "~/lib/accounts/quota";
import {
  createSession,
  deleteSession,
  hashSessionToken,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  userForSessionToken,
} from "~/lib/accounts/sessions";
import type { AuthResult, PublicUser } from "~/lib/accounts/types";
import { MESSAGES, signInUser, signUpUser } from "~/lib/accounts/users";
import {
  RESET_MESSAGES,
  completePasswordResetUser,
  requestPasswordResetUser,
  verifyResetTokenUser,
} from "~/lib/accounts/reset-flow";
import { buildResetLink, redactResetLink } from "~/lib/accounts/reset-tokens";
import { sendPasswordResetEmail } from "~/lib/accounts/mail";
import {
  checkSignInAllowed,
  checkSignupIpAllowed,
  loginLockMessage,
  recordSignInAttempt,
  recordSignupFailure,
} from "~/lib/accounts/login-guard";
import {
  checkResetRequestAllowed,
  recordResetRequest,
} from "~/lib/accounts/reset-guard";
import { beginRequest, type RequestLogger } from "~/lib/request-log";

/**
 * The account surface for the app: signUp, signIn, signOut and currentUser.
 *
 * Server-side only — every handler runs on the server through
 * `createServerFn`, so the cookie value, the session token and the password
 * never exist in browser code. The UI is not built yet; these are the endpoints
 * it will call.
 *
 * When no database is connected every handler degrades honestly: sign-up and
 * sign-in report that accounts are not switched on, currentUser reports signed
 * out, and nothing throws or names an internal setting.
 */

/** What the client is allowed to know about the caller's session. */
export type SessionState = {
  signedIn: boolean;
  user: PublicUser | null;
  /** Honest switch for the future UI: accounts are usable or they are not. */
  accountsAvailable: boolean;
};

export type SignOutResult = { ok: true };

type AuthCookieOptions = {
  httpOnly: true;
  secure: true;
  sameSite: "lax";
  path: "/";
  maxAge: number;
};

const COOKIE_OPTIONS: AuthCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
  maxAge: SESSION_TTL_SECONDS,
};

async function readSessionCookie(log?: RequestLogger): Promise<string | null> {
  try {
    const { getCookie } = await import("@tanstack/react-start/server");
    return getCookie(SESSION_COOKIE) ?? null;
  } catch (error) {
    if (log) log.error("could not read session cookie", error);
    else console.error("[copyshelf] could not read session cookie", error);
    return null;
  }
}

async function writeSessionCookie(token: string, log?: RequestLogger): Promise<void> {
  try {
    const { setCookie } = await import("@tanstack/react-start/server");
    setCookie(SESSION_COOKIE, token, COOKIE_OPTIONS);
  } catch (error) {
    if (log) log.error("could not set session cookie", error);
    else console.error("[copyshelf] could not set session cookie", error);
  }
}

async function clearSessionCookie(): Promise<void> {
  try {
    const { deleteCookie } = await import("@tanstack/react-start/server");
    deleteCookie(SESSION_COOKIE, { path: "/", httpOnly: true, secure: true, sameSite: "lax" });
  } catch (error) {
    console.error("[copyshelf] could not clear session cookie", error);
  }
}

/**
 * The signed-in account for this request, or null.
 *
 * Used by the generator before it spends a model call. Any failure — no
 * database, a bad cookie, an unreachable database — resolves to null (anonymous)
 * rather than an error, so the public generator keeps working exactly as it does
 * today. The IP limiter still covers that request.
 */
export async function resolveSessionUser(log?: RequestLogger): Promise<PublicUser | null> {
  if (!isDatabaseConfigured()) return null;
  const token = await readSessionCookie(log);
  if (!token) return null;

  try {
    await ensureSchema(db);
    return await userForSessionToken(db, token);
  } catch (error) {
    if (log) log.error("could not resolve session", error);
    else console.error("[copyshelf] could not resolve session", error);
    return null;
  }
}

/** Open a session for a freshly authenticated user and put the token in the cookie. */
async function startSession(user: PublicUser, log?: RequestLogger): Promise<void> {
  try {
    const { token } = await createSession(db, user.id);
    await writeSessionCookie(token, log);
  } catch (error) {
    // The account exists; only the session failed. Signing them in on the next
    // attempt is honest, and a technical message would help nobody.
    if (log) log.error("could not start session", error);
    else console.error("[copyshelf] could not start session", error);
  }
}

type CredentialsInput = { email: string; password: string };
type SignUpInput = CredentialsInput & { acceptedTerms: boolean };

function coerceCredentials(data: unknown): CredentialsInput {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    email: typeof record.email === "string" ? record.email : "",
    password: typeof record.password === "string" ? record.password : "",
  };
}

function coerceSignUpInput(data: unknown): SignUpInput {
  return {
    ...coerceCredentials(data),
    acceptedTerms:
      Boolean(data && typeof data === "object") &&
      (data as Record<string, unknown>).acceptedTerms === true,
  };
}

const unavailable = (): AuthResult => ({
  ok: false,
  code: "unavailable",
  message: MESSAGES.unavailable,
});

/**
 * The caller's address for the login guard, behind the platform's proxy — the
 * same read the generator's limiter uses. Null when unreadable: those callers
 * stay covered by the per-email cap, and a shared "unknown" IP bucket could
 * lock innocent strangers to one another.
 */
async function callerIp(log?: RequestLogger): Promise<string | null> {
  try {
    const { getRequestIP } = await import("@tanstack/react-start/server");
    return getRequestIP({ xForwardedFor: true })?.trim() || null;
  } catch (error) {
    if (log) log.error("could not read caller address for the login guard", error);
    else console.error("[copyshelf] could not read caller address for the login guard", error);
    return null;
  }
}

export const signUp = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => coerceSignUpInput(data))
  .handler(async ({ data }) => {
    const { requestId, log } = await beginRequest("signup");
    const respond = (result: AuthResult): AuthResult & { requestId: string } => {
      if (result.ok) log.info("signup completed", { outcome: "created", userId: result.user.id });
      else log.warn("signup refused", { outcome: "refused", code: result.code });
      return { ...result, requestId };
    };

    if (!data.acceptedTerms) {
      return respond({ ok: false, code: "invalid_input", message: MESSAGES.termsRequired });
    }
    if (!isDatabaseConfigured()) return respond(unavailable());

    try {
      await ensureSchema(db);
    } catch (error) {
      log.error("signup schema unavailable", error);
      return respond(unavailable());
    }

    // The per-IP spray cap on sign-up. Only failures (duplicate-email probes)
    // are recorded, and only against the IP — a failed sign-up must never be
    // able to lock sign-in for the email it named.
    const ip = await callerIp(log);
    const guard = await checkSignupIpAllowed(db, { ip }, Date.now(), log);
    if (!guard.allowed) {
      log.warn("signup refused by login guard", {
        scope: guard.scope,
        retryAfterMinutes: guard.retryAfterMinutes,
      });
      return respond({ ok: false, code: "rate_limited", message: loginLockMessage(guard) });
    }

    const result = await signUpUser(db, data, log);
    if (result.ok) await startSession(result.user, log);
    else if (result.code === "email_taken") {
      await recordSignupFailure(db, { ip }, Date.now(), log);
    }
    return respond(result);
  });

export const signIn = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => coerceCredentials(data))
  .handler(async ({ data }): Promise<AuthResult> => {
    if (!isDatabaseConfigured()) return unavailable();

    try {
      await ensureSchema(db);
    } catch (error) {
      console.error("[copyshelf] sign-in: schema unavailable", error);
      return unavailable();
    }

    // Brute-force guard, before any credential work: both caps are sliding
    // windows over recorded failures. Refused attempts are recorded nowhere,
    // so hammering cannot extend a lockout, and the refusal is identical
    // whether or not the email has an account.
    const ip = await callerIp();
    const guard = await checkSignInAllowed(db, { email: data.email, ip });
    if (!guard.allowed) {
      console.warn(
        `[copyshelf] sign-in refused by login guard (scope=${guard.scope}, wait=${String(guard.retryAfterMinutes)}m)`,
      );
      return { ok: false, code: "rate_limited", message: loginLockMessage(guard) };
    }

    const result = await signInUser(db, data);
    if (result.ok) {
      await recordSignInAttempt(db, { email: data.email, ip, success: true });
      await startSession(result.user);
    } else if (result.code === "invalid_credentials") {
      await recordSignInAttempt(db, { email: data.email, ip, success: false });
    }
    return result;
  });

export const signOut = createServerFn({ method: "POST" }).handler(
  async (): Promise<SignOutResult> => {
    const token = await readSessionCookie();
    if (token && isDatabaseConfigured()) {
      try {
        await deleteSession(db, token);
      } catch (error) {
        // Still clear the cookie: the browser must not keep a dead token.
        console.error("[copyshelf] sign-out could not delete session row", error);
      }
    }
    await clearSessionCookie();
    return { ok: true };
  },
);

export const currentUser = createServerFn({ method: "GET" }).handler(
  async (): Promise<SessionState> => {
    const accountsAvailable = isDatabaseConfigured();
    if (!accountsAvailable) return { signedIn: false, user: null, accountsAvailable };

    const user = await resolveSessionUser();
    return { signedIn: user !== null, user, accountsAvailable };
  },
);

// --- password reset ---------------------------------------------------------

/**
 * The visitor outcome for the two reset endpoints. The message is always
 * renderable: no stack traces, no internal names, no hint about which addresses
 * have accounts.
 */
export type ResetOutcome = {
  ok: boolean;
  code?: "invalid_input" | "invalid_token" | "unavailable" | "server_error";
  message: string;
};

function coerceEmailInput(data: unknown): { email: string } {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return { email: typeof record.email === "string" ? record.email : "" };
}

const resetUnavailable = (): ResetOutcome => ({
  ok: false,
  code: "unavailable",
  message: MESSAGES.unavailable,
});

/**
 * Step one: turn an email into a reset link. The visitor gets the same unified
 * success whether or not the address has an account; when it does, the mail step
 * runs through the single send function in mail.ts. If outbound mail is not
 * configured (no RESEND_API_KEY yet), the failure is logged loudly — naming the
 * missing secret and the link itself — and the response still looks identical to
 * the visitor, exactly as it will once delivery is live.
 *
 * The request itself is throttled (audit B3) by the reset guard, which counts
 * recorded requests per email and per IP over the shared login_attempts table.
 * A tripped cap changes nothing the visitor can observe: the answer is the very
 * same unified success message, and nothing runs behind it — no token, no mail,
 * no lookup. Naming the limit or the address would tell an attacker something
 * the unified response never does, so the refusal is silent by design and the
 * guard's own warn line is the only trace. Refused requests are recorded
 * nowhere, so hammering cannot extend a lockout.
 */
export const requestPasswordReset = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => coerceEmailInput(data))
  .handler(async ({ data }): Promise<ResetOutcome> => {
    if (!isDatabaseConfigured()) return resetUnavailable();

    try {
      await ensureSchema(db);
    } catch (error) {
      console.error("[copyshelf] password-reset request: schema unavailable", error);
      return resetUnavailable();
    }

    const ip = await callerIp();
    const guard = await checkResetRequestAllowed(db, { email: data.email, ip });
    if (!guard.allowed) {
      console.warn(
        `[copyshelf] password-reset request refused by reset guard (scope=${guard.scope}, wait=${String(guard.retryAfterMinutes)}m)`,
      );
      return { ok: true, message: RESET_MESSAGES.emailSent };
    }

    const result = await requestPasswordResetUser(db, data);
    if (!result.ok) return { ok: false, code: result.code, message: result.message };
    await recordResetRequest(db, { email: result.email, ip });

    if (result.reset) {
      const link = buildResetLink(result.reset.token);
      try {
        await sendPasswordResetEmail({ to: result.email, resetLink: link });
      } catch (error) {
        console.error(
          `[copyshelf] password-reset email NOT sent — outbound delivery is blocked on a mail secret (set ${"RESEND_API_KEY"} in Settings → Secrets). The link below is only in this server log:`,
          error,
        );
        console.log(`[copyshelf] password-reset link (delivery pending): ${redactResetLink(link)}`);
      }
    }

    return { ok: true, message: RESET_MESSAGES.emailSent };
  });

/**
 * Whether the token in the URL still looks spendable — the reset page's
 * load-time check, so a used/expired link shows its message right away instead
 * of a password form. Never spends the token and never reveals an account.
 */
export const checkResetToken = createServerFn({ method: "GET" })
  .inputValidator((data: unknown) => coerceTokenOnly(data))
  .handler(async ({ data }): Promise<{ valid: boolean }> => {
    if (!isDatabaseConfigured()) return { valid: false };
    try {
      await ensureSchema(db);
    } catch (error) {
      console.error("[copyshelf] reset-token check: schema unavailable", error);
      return { valid: false };
    }
    return { valid: await verifyResetTokenUser(db, data.token) };
  });

function coerceTokenOnly(data: unknown): { token: string } {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return { token: typeof record.token === "string" ? record.token : "" };
}

function coerceResetInput(data: unknown): { token: string; password: string } {
  const record = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    token: typeof record.token === "string" ? record.token : "",
    password: typeof record.password === "string" ? record.password : "",
  };
}

/**
 * Step two: spend the emailed token and set the new password (argon2id, the
 * signup hash). The account's sessions are deleted by the flow itself, so the
 * visitor signs in fresh.
 */
export const performPasswordReset = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => coerceResetInput(data))
  .handler(async ({ data }): Promise<ResetOutcome> => {
    if (!isDatabaseConfigured()) return resetUnavailable();

    try {
      await ensureSchema(db);
    } catch (error) {
      console.error("[copyshelf] password reset: schema unavailable", error);
      return resetUnavailable();
    }

    const result = await completePasswordResetUser(db, data);
    if (result.ok) return { ok: true, message: RESET_MESSAGES.resetDone };
    return { ok: false, code: result.code, message: result.message };
  });

/** What the client may show in the generator's usage counter. */
export type UsageState = {
  signedIn: boolean;
  /** Which plan the caller is on — only meaningful when signedIn is true. */
  isPro: boolean;
  /** Successful generations counted against the allowance (free: ever, clamped to 1; Pro: today). */
  used: number;
  /** The caller's allowance (1 free generation per account, ever; 100/day Pro). */
  cap: number;
};

/**
 * The caller's generation count for the signed-in account, or signedIn false.
 *
 * Backed by the pure `usageForSession` in quota.ts (unit-tested with the fake
 * database); this wrapper only adds the session lookup. A signed-out visitor or
 * an uncountable database day both report signedIn false, which the UI treats
 * as "show nothing" — never a fabricated count.
 */
export const getMyUsage = createServerFn({ method: "GET" }).handler(async (): Promise<UsageState> => {
  if (!isDatabaseConfigured()) return { signedIn: false, isPro: false, used: 0, cap: 0 };
  const user = await resolveSessionUser();
  const snapshot = await usageForSession(db, user);
  if (!snapshot.signedIn) return { signedIn: false, isPro: false, used: 0, cap: 0 };
  return {
    signedIn: true,
    isPro: snapshot.isPro,
    used: snapshot.used,
    cap: snapshot.cap,
  };
});

/** Exported for tests and diagnostics: proves the raw token is never stored. */
export function sessionTokenHash(token: string): string {
  return hashSessionToken(token);
}
