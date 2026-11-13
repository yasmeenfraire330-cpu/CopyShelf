import crypto from "node:crypto";

import type { Row, Sql } from "~/lib/accounts/types";
import { hashPassword } from "~/lib/accounts/password";
import {
  CLAIM_TTL_MS,
  buildResetLink,
  createResetToken,
} from "~/lib/accounts/reset-tokens";

/**
 * Checkout→account provisioning: the missing-account branch of the Pro grant.
 *
 * Today a confirmed-payment webhook grant only flags an account that already
 * exists for the paying email. The common first-purchase case — a visitor pays
 * before ever signing up — matched nothing, and the already-processed event was
 * never re-applied: the buyer had paid and got nothing. This module closes that
 * gap by creating the account on the spot:
 *
 *   - `is_pro = true` immediately, with the event's Stripe customer/subscription
 *     ids stored exactly as the existing grant path stores them;
 *   - a random, unusable password (the hash of ≥32 random bytes — nobody can
 *     sign in without the claim email, and the plaintext exists nowhere);
 *   - a single-use claim link built on the password-reset machinery
 *     (SHA-256-at-rest token, single use, a fresh request invalidates the old
 *     one) with the longer CLAIM_TTL_MS window, and delivered by the caller.
 *
 * Pure data access — no mail, no cookies, no server functions. The caller (the
 * webhook's grant paths) owns the mail send, its failure containment and the
 * stripe_events recording, so the whole branch stays unit-testable with the
 * fake database.
 */

export { CLAIM_TTL_MS };

export type ProvisionArgs = {
  /** The normalized paying email from the webhook event. */
  email: string;
  /** The event's `cus_…` id, or "" when the event carries none. */
  customerId: string;
  /** The event's `sub_…` id, or "" when the event carries none. */
  subscriptionId: string;
  now?: number;
};

export type ProvisionResult =
  | {
      created: true;
      userId: string;
      email: string;
      /** The raw claim token — only the SHA-256 hash is stored. */
      claimToken: string;
      /** The absolute link for the claim email (always the published domain). */
      claimLink: string;
      /** ISO expiry of the claim link. */
      expiresAt: string;
    }
  | {
      /** The email gained an account while we worked — the direct grant applies. */
      created: false;
      email: string;
    };

/**
 * Create the Pro account for a paying email that has none, and mint its claim
 * token.
 *
 * The insert is race-safe against a concurrent sign-up or a concurrent
 * provisioning of the same event: `on conflict (lower(email)) do nothing`
 * mirrors the unique index every other email write relies on, and a lost race
 * reports `created: false` so the caller can grant the now-existing account
 * through the ordinary path instead of double-creating or double-mailing.
 *
 * If the token step fails after the insert, the account still exists and is
 * Pro (the buyer reaches it via forgot-password); the caller logs the failure
 * loudly. The insert itself is the step that must not silently vanish.
 */
export async function provisionProAccount(
  db: Sql,
  args: ProvisionArgs,
): Promise<ProvisionResult> {
  const now = args.now ?? Date.now();

  // A password nobody knows: 32 fresh random bytes, hashed the same way as a
  // sign-up password. Signing in without the claim email is impossible — the
  // plaintext was never stored, logged or returned.
  const unusablePassword = crypto.randomBytes(32).toString("base64url");
  const passwordHash = await hashPassword(unusablePassword);

  const inserted = await db<Row>`
    insert into users (email, password_hash, is_pro, stripe_customer_id, stripe_subscription_id)
    values (${args.email}, ${passwordHash}, true, ${args.customerId || null}, ${args.subscriptionId || null})
    on conflict (lower(email)) do nothing
    returning id
  `;
  const row = inserted[0];
  if (!row) return { created: false, email: args.email };

  const claim = await createResetToken(db, String(row.id), now, CLAIM_TTL_MS);
  return {
    created: true,
    userId: String(row.id),
    email: args.email,
    claimToken: claim.token,
    claimLink: buildResetLink(claim.token),
    expiresAt: claim.expiresAt,
  };
}
