// Namespace import on purpose: this module is reachable from the client graph
// through server-function modules, where node:crypto is externalised by the
// bundler. A default import binds cleanly there; the functions here only ever
// run server-side. See the matching note in sessions.ts.
import crypto from "node:crypto";

import type { Row, Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";
import { SITE_URL } from "~/lib/social";

/**
 * Password-reset tokens.
 *
 * Same shape as session tokens (see sessions.ts): the emailed link carries a
 * random 32-byte base64url token, and the database stores only a SHA-256 hash of
 * it — a dump of the password_resets table cannot be replayed as a reset. Tokens
 * live 60 minutes, are single-use (the row is deleted in the same statement that
 * reads it), and a fresh request deletes any token still outstanding for the
 * account.
 *
 * Pure data access — no cookies, no mail, no server functions — so the flow can
 * be exercised directly by the test suite. Mail lives in mail.ts; the
 * cookie-free server wrappers in server.ts.
 */

/** How long an emailed reset link stays valid: 60 minutes. */
export const RESET_TTL_MS = 60 * 60 * 1000;

/**
 * How long a checkout claim link stays valid: 24 hours.
 *
 * A buyer acts minutes after paying, but not always — the email can sit in a
 * spam folder or be read the next morning. The reset flow's 60 minutes is
 * tuned to a reset someone just requested; a claim link for an account the
 * buyer did not create themselves gets a full day, while staying far tighter
 * than the account's real exposure (the password is unset-able only through
 * this one link, the token is single-use and stored only as a hash). Lives
 * here next to RESET_TTL_MS so both link lifetimes are one constant each.
 */
export const CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

export function newResetToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Hash a reset token for storage. Only the hash ever reaches the database. */
export function hashResetToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * The base every reset link is built on: the published site address.
 *
 * The reset page is only useful on the public site — a link into localhost or
 * 127.0.0.1 (this machine) is dead on arrival for the merchant, which is exactly
 * the bug the 2026-11-12 owner report flagged. SITE_URL is the single source of
 * truth for the public address (see social.ts); there is deliberately no
 * environment override, so nothing can re-point a production email at a loopback
 * host. Tests that need a different base pass it to buildResetLink directly.
 */
export function resetLinkBase(): string {
  return SITE_URL;
}

/** Build the emailed reset link. Always absolute, always on the published domain. */
export function buildResetLink(token: string, base: string = resetLinkBase()): string {
  return `${base.replace(/\/+$/, "")}/reset?token=${encodeURIComponent(token)}`;
}

/**
 * How many leading token characters a "delivery pending" server log may keep
 * before the redaction ellipsis (F6). Eight base64url characters of a 32-byte
 * token leave ~48 bits of entropy — a log line can never be replayed as a link
 * — while still enough for a human to tell two pending links apart.
 */
export const RESET_LOG_TOKEN_CHARS = 8;

/**
 * Redact a reset (or claim) link for server logs: keep the shape — domain,
 * path, that a token exists — but keep only the first RESET_LOG_TOKEN_CHARS
 * characters of the token, then an ellipsis. The raw token is emailed once and
 * never meant for logs; anything logging a full link turns every log reader
 * and log store into a bearer of the account.
 */
export function redactResetLink(link: string): string {
  try {
    const url = new URL(link);
    const token = url.searchParams.get("token");
    if (token) url.searchParams.set("token", `${token.slice(0, RESET_LOG_TOKEN_CHARS)}…`);
    return url.toString();
  } catch {
    // Not a parseable URL: reveal none of it. The caller logs the failure
    // separately, so the operator never needs the link itself.
    return "…";
  }
}

export type CreatedResetToken = { token: string; expiresAt: string };

/**
 * Mint a reset token for an account, first deleting any token still outstanding
 * for that user — "send me another email" invalidates the earlier link.
 *
 * `ttlMs` defaults to the reset flow's 60 minutes; the checkout-provisioning
 * claim email passes CLAIM_TTL_MS (24 hours) for the same single-use machinery
 * with a longer window.
 */
export async function createResetToken(
  db: Sql,
  userId: string,
  now: number = Date.now(),
  ttlMs: number = RESET_TTL_MS,
): Promise<CreatedResetToken> {
  await db`
    delete from password_resets where user_id = ${userId}
  `;

  const token = newResetToken();
  const expiresAt = new Date(now + ttlMs);
  await db`
    insert into password_resets (token_hash, user_id, created_at, expires_at)
    values (${hashResetToken(token)}, ${userId}, ${new Date(now).toISOString()}::timestamptz, ${expiresAt.toISOString()}::timestamptz)
  `;

  return { token, expiresAt: expiresAt.toISOString() };
}

export type ConsumedResetToken = { ok: true; userId: string } | { ok: false };

/**
 * Spend a reset token.
 *
 * Single use by construction: the row is deleted in the same statement that
 * reads it, so a second attempt — or two concurrent ones — finds nothing. A row
 * past its expiry is also gone after this call and reported invalid, so expired
 * links never linger half-dead in the table.
 */
export async function consumeResetToken(
  db: Sql,
  token: string | null | undefined,
  now: number = Date.now(),
): Promise<ConsumedResetToken> {
  if (!token) return { ok: false };

  const rows = await db<Row>`
    delete from password_resets
    where token_hash = ${hashResetToken(token)}
    returning user_id, expires_at
  `;
  const row = rows[0];
  if (!row) return { ok: false };

  const expiresAt = new Date(toIso(row.expires_at)).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return { ok: false };

  return { ok: true, userId: String(row.user_id) };
}
