// Namespace import on purpose: this module is reachable from the client graph
// through server-function modules, where node:crypto is externalised by the
// bundler. A namespace import binds cleanly there; the functions here only ever
// run server-side.
import crypto from "node:crypto";

import type { PublicUser, Row, Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";

/**
 * Session tokens.
 *
 * The browser gets a random 32-byte token in an httpOnly, secure, sameSite=lax
 * cookie. The database only ever stores a SHA-256 hash of that token, so a dump
 * of the sessions table cannot be replayed as a login. Sessions last 30 days;
 * expired rows are rejected and deleted on sight.
 *
 * The functions here take the token as an argument and never touch cookies, so
 * they can be tested without an HTTP request. Cookie wiring lives in server.ts.
 */

/** Neutral cookie name: no product or auth giveaway in a cookie banner. */
export const SESSION_COOKIE = "cs_sess";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

export function newSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Hash a token for storage. Only the hash ever reaches the database. */
export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export type CreatedSession = { token: string; expiresAt: string };

/**
 * Open a session for `userId` and return the raw token plus its expiry. The raw
 * token is returned to the caller so it can be set as a cookie; it is not
 * recoverable from the database afterwards.
 */
export async function createSession(
  db: Sql,
  userId: string,
  now: number = Date.now(),
): Promise<CreatedSession> {
  const token = newSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(now + SESSION_TTL_MS);

  await db`
    insert into sessions (token_hash, user_id, created_at, expires_at)
    values (${tokenHash}, ${userId}, ${new Date(now).toISOString()}::timestamptz, ${expiresAt.toISOString()}::timestamptz)
  `;

  return { token, expiresAt: expiresAt.toISOString() };
}

/**
 * Resolve the account behind a raw session token, or `null`.
 *
 * A session past its expiry is deleted here and reported as signed out — the
 * caller can never be handed a stale identity.
 */
export async function userForSessionToken(
  db: Sql,
  token: string | null | undefined,
  now: number = Date.now(),
): Promise<PublicUser | null> {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);

  const rows = await db<Row>`
    select s.expires_at, u.id, u.email, u.is_pro, u.created_at
    from sessions s
    join users u on u.id = s.user_id
    where s.token_hash = ${tokenHash}
    limit 1
  `;
  const row = rows[0];
  if (!row) return null;

  const expiresAt = new Date(toIso(row.expires_at)).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    await deleteSession(db, token);
    return null;
  }

  return {
    id: String(row.id),
    email: String(row.email),
    isPro: row.is_pro === true,
    createdAt: toIso(row.created_at),
  };
}

/** Revoke one session (sign-out). Safe to call with an unknown token. */
export async function deleteSession(db: Sql, token: string): Promise<void> {
  const tokenHash = hashSessionToken(token);
  await db`
    delete from sessions where token_hash = ${tokenHash}
  `;
}

/** Remove every expired session and report how many went. */
export async function deleteExpiredSessions(db: Sql, now: number = Date.now()): Promise<number> {
  const rows = await db<Row>`
    delete from sessions where expires_at <= ${new Date(now).toISOString()}::timestamptz
    returning token_hash
  `;
  return rows.length;
}
