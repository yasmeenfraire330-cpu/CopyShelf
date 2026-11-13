/**
 * Outbound email for the password-reset flow — one isolated send function.
 *
 * The configured provider is Resend over its plain HTTP API (no SDK): it
 * activates with the single `RESEND_API_KEY` secret, and `MAIL_FROM` may
 * override the sender address. When the secret is absent the function refuses
 * loudly — it never invents credentials, never half-sends, and the rest of the
 * flow (token, link, reset page, new password) is unaffected: the visitor still
 * gets the unified response and the honest "delivery pending" state lives in the
 * server log, where the link is also written so the flow can be verified by hand
 * until the secret arrives.
 *
 * Server-side only. The key is read inside the function, never logged, never
 * returned, and never baked into client code.
 */

export const MAIL_SECRET_ENV = "RESEND_API_KEY";
export const MAIL_FROM_ENV = "MAIL_FROM";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
/** Resend's shared test sender — usable before a domain is verified. */
const DEFAULT_FROM = "CopyShelf <onboarding@resend.dev>";

/** Whether outbound mail can actually go out in this environment. */
export function mailProviderConfigured(): boolean {
  const key = process.env[MAIL_SECRET_ENV];
  return typeof key === "string" && key.length > 0;
}

export type OutgoingResetEmail = { to: string; resetLink: string };

/**
 * Send the reset email. Throws (never returns a lie) when the mail secret is
 * missing or the provider rejects the message; the caller logs the failure and
 * the link. Failure messages name the missing setting, not any secret value.
 */
export async function sendPasswordResetEmail({ to, resetLink }: OutgoingResetEmail): Promise<void> {
  const apiKey = process.env[MAIL_SECRET_ENV];
  if (!apiKey) {
    throw new Error(
      `outbound email is not configured: set the ${MAIL_SECRET_ENV} secret (Settings → Secrets) to enable password-reset delivery`,
    );
  }

  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: process.env[MAIL_FROM_ENV] || DEFAULT_FROM,
      to: [to],
      subject: "Reset your CopyShelf password",
      text: [
        "Someone asked to reset the password for the CopyShelf account with this email address.",
        "",
        "Reset it here (the link works once and expires in 60 minutes):",
        resetLink,
        "",
        "If this wasn't you, ignore this email — your password stays as it is.",
      ].join("\n"),
      html: [
        '<p style="margin:0 0 12px">Someone asked to reset the password for the CopyShelf account with this email address.</p>',
        '<p style="margin:0 0 12px"><a href="' + resetLink + '">Reset your password</a> — the link works once and expires in 60 minutes.</p>',
        '<p style="margin:0;color:#64748b">If this wasn\'t you, ignore this email — your password stays as it is.</p>',
      ].join(""),
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `the mail provider rejected the message: HTTP ${String(response.status)}${detail ? ` — ${detail.slice(0, 200)}` : ""}`,
    );
  }
}

export type OutgoingClaimEmail = { to: string; claimLink: string };

/**
 * Send the claim email for an account the webhook just provisioned from a
 * confirmed payment — same provider, same sender rules, same throw-on-failure
 * contract as sendPasswordResetEmail. The link is the same single-use reset
 * machinery; the wording names it as finishing the account setup, because the
 * recipient never asked for a reset — they paid.
 */
export async function sendClaimAccountEmail({ to, claimLink }: OutgoingClaimEmail): Promise<void> {
  const apiKey = process.env[MAIL_SECRET_ENV];
  if (!apiKey) {
    throw new Error(
      `outbound email is not configured: set the ${MAIL_SECRET_ENV} secret (Settings → Secrets) to enable claim-link delivery`,
    );
  }

  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: process.env[MAIL_FROM_ENV] || DEFAULT_FROM,
      to: [to],
      subject: "Finish setting up your CopyShelf account",
      text: [
        "Thanks for your CopyShelf Pro payment — your account is ready.",
        "",
        "We created it for the email you paid with. Finish setting it up by choosing a password here (the link works once and expires in 24 hours):",
        claimLink,
        "",
        "If you didn't make this payment, ignore this email — nothing else is needed and no one can sign in without this link.",
      ].join("\n"),
      html: [
        '<p style="margin:0 0 12px">Thanks for your CopyShelf Pro payment — your account is ready.</p>',
        '<p style="margin:0 0 12px">We created it for the email you paid with. <a href="' + claimLink + '">Finish setting it up</a> by choosing a password — the link works once and expires in 24 hours.</p>',
        '<p style="margin:0;color:#64748b">If you didn\'t make this payment, ignore this email — nothing else is needed and no one can sign in without this link.</p>',
      ].join(""),
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `the mail provider rejected the message: HTTP ${String(response.status)}${detail ? ` — ${detail.slice(0, 200)}` : ""}`,
    );
  }
}
