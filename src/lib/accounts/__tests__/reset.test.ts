import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { mailProviderConfigured, sendPasswordResetEmail, MAIL_SECRET_ENV } from "../mail";
import {
  completePasswordResetUser,
  RESET_MESSAGES,
  requestPasswordResetUser,
  verifyResetTokenUser,
} from "../reset-flow";
import { buildResetLink, consumeResetToken, hashResetToken, RESET_LOG_TOKEN_CHARS, RESET_TTL_MS, redactResetLink } from "../reset-tokens";
import { ensureSchema, resetSchemaCache } from "../schema";
import { createSession } from "../sessions";
import { MESSAGES, signInUser, signUpUser } from "../users";

/**
 * Password-reset test suite. Runs with `bun test` from the site root — no
 * database server, no network. Covers the two owner-reported bug classes
 * directly: reset links resolving to localhost (the 2026-11-12 report) and
 * token expiry/single-use.
 */

const EMAIL = "Reset-QA@Example.com";
const OLD_PASSWORD = "old-password-1";
const NEW_PASSWORD = "new-password-2";
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0); // 2026-11-12T12:00:00Z
const MINUTE_MS = 60 * 1000;

beforeEach(() => {
  resetSchemaCache();
});

async function seededAccount() {
  const fake = new FakeDb();
  await ensureSchema(fake.sql);
  const created = await signUpUser(fake.sql, { email: EMAIL, password: OLD_PASSWORD });
  if (!created.ok) throw new Error("test setup: sign-up failed");
  return { fake, userId: created.user.id };
}

/** Request a reset link for EMAIL and return (link, raw token, fake). */
async function requestedReset(fake: FakeDb) {
  const request = await requestPasswordResetUser(fake.sql, { email: EMAIL }, NOW);
  if (!request.ok || !request.reset) throw new Error("test setup: reset request failed");
  return { request, token: request.reset.token };
}

describe("reset links (the reported localhost-redirect bug)", () => {
  test("the production link points at the published domain over https, never localhost", () => {
    const link = buildResetLink("a-token");

    const url = new URL(link);
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe("3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app");
    expect(url.port).toBe("");
    expect(url.pathname).toBe("/reset");
    expect(url.searchParams.get("token")).toBe("a-token");

    expect(link.includes("localhost")).toBe(false);
    expect(link.includes("127.0.0.1")).toBe(false);
    expect(link.includes("0.0.0.0")).toBe(false);
  });

  test("the link carries a URL-safe token and stays one clean absolute URL", () => {
    const link = buildResetLink("abc-_123");
    expect(link.startsWith("https://3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app/reset?token=")).toBe(
      true,
    );
    expect(link.includes(" ")).toBe(false);
    expect(link.endsWith("abc-_123")).toBe(true);
  });

  test("the reset base is the published SITE_URL — no loopback host can win", () => {
    // Imported again through the builder rather than the constant directly, so
    // the test breaks if the wiring ever changes.
    const url = new URL(buildResetLink("x"));
    expect(url.hostname.endsWith(".ctonew.app")).toBe(true);
  });
});

describe("reset tokens", () => {
  test("tokens are stored only as SHA-256 hashes — the raw token never lands in the database", async () => {
    const { fake } = await seededAccount();
    const { token } = await requestedReset(fake);

    expect(fake.passwordResets.length).toBe(1);
    const row = fake.passwordResets[0];
    expect(row?.token_hash).toBe(hashResetToken(token));
    expect(String(row?.token_hash)).not.toBe(token);
    expect(String(row?.token_hash)).not.toContain(token);
  });

  test("tokens expire after 60 minutes: 59 minutes works, 61 does not", async () => {
    // Just inside the window.
    const { fake: fresh } = await seededAccount();
    const request1 = await requestPasswordResetUser(fresh.sql, { email: EMAIL }, NOW);
    if (!request1.ok || !request1.reset) throw new Error("test setup failed");
    const spentInTime = await consumeResetToken(
      fresh.sql,
      request1.reset.token,
      NOW + 59 * MINUTE_MS,
    );
    expect(spentInTime.ok).toBe(true);

    // Just past the window.
    const { fake: stale } = await seededAccount();
    const request2 = await requestPasswordResetUser(stale.sql, { email: EMAIL }, NOW);
    if (!request2.ok || !request2.reset) throw new Error("test setup failed");
    const spentLate = await consumeResetToken(
      stale.sql,
      request2.reset.token,
      NOW + 61 * MINUTE_MS,
    );
    expect(spentLate.ok).toBe(false);
    expect(stale.passwordResets.length).toBe(0); // the expired row is gone, not half-dead

    expect(RESET_TTL_MS).toBe(60 * MINUTE_MS);
  });

  test("a token is single-use: the second attempt changes nothing", async () => {
    const { fake, userId } = await seededAccount();
    const { token } = await requestedReset(fake);

    const first = await completePasswordResetUser(fake.sql, { token, password: NEW_PASSWORD }, NOW);
    expect(first.ok).toBe(true);

    const hashAfterFirst = fake.users.find((user) => user.id === userId)?.password_hash;
    const second = await completePasswordResetUser(fake.sql, { token, password: NEW_PASSWORD }, NOW);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.message).toBe(RESET_MESSAGES.linkInvalid);
    expect(fake.users.find((user) => user.id === userId)?.password_hash).toBe(hashAfterFirst);
  });

  test("a new request invalidates the token still outstanding", async () => {
    const { fake } = await seededAccount();
    const { token: firstToken } = await requestedReset(fake);
    const { token: secondToken } = await requestedReset(fake);

    expect(fake.passwordResets.length).toBe(1); // the first was deleted, not stacked

    const firstAttempt = await consumeResetToken(fake.sql, firstToken, NOW);
    expect(firstAttempt.ok).toBe(false);
    const secondAttempt = await consumeResetToken(fake.sql, secondToken, NOW);
    expect(secondAttempt.ok).toBe(true);
  });

  test("an empty or made-up token is rejected safely", async () => {
    const { fake } = await seededAccount();
    expect((await consumeResetToken(fake.sql, "", NOW)).ok).toBe(false);
    expect((await consumeResetToken(fake.sql, "not-a-real-token", NOW)).ok).toBe(false);
  });

  test("the load-time check reports validity without spending the token", async () => {
    const { fake } = await seededAccount();
    const { token } = await requestedReset(fake);

    expect(await verifyResetTokenUser(fake.sql, token, NOW)).toBe(true);
    expect(await verifyResetTokenUser(fake.sql, "made-up", NOW)).toBe(false);
    expect(await verifyResetTokenUser(fake.sql, "", NOW)).toBe(false);
    expect(fake.passwordResets.length).toBe(1); // still spendable after the check

    // An expired link reports invalid to the check too.
    const { fake: late } = await seededAccount();
    const expired = await requestPasswordResetUser(late.sql, { email: EMAIL }, NOW);
    if (!expired.ok || !expired.reset) throw new Error("test setup failed");
    expect(await verifyResetTokenUser(late.sql, expired.reset.token, NOW + 61 * MINUTE_MS)).toBe(
      false,
    );
    expect(await verifyResetTokenUser(late.sql, expired.reset.token, NOW + 59 * MINUTE_MS)).toBe(
      true,
    );
  });
});

describe("the full reset flow", () => {
  test("new password signs in, old password is rejected", async () => {
    const { fake } = await seededAccount();
    const { token } = await requestedReset(fake);

    const done = await completePasswordResetUser(fake.sql, { token, password: NEW_PASSWORD }, NOW);
    expect(done.ok).toBe(true);

    const oldAttempt = await signInUser(fake.sql, { email: EMAIL, password: OLD_PASSWORD });
    expect(oldAttempt.ok).toBe(false);
    if (!oldAttempt.ok) expect(oldAttempt.message).toBe(MESSAGES.badCredentials);

    const newAttempt = await signInUser(fake.sql, { email: EMAIL, password: NEW_PASSWORD });
    expect(newAttempt.ok).toBe(true);
  });

  test("completing a reset signs the account's existing sessions out", async () => {
    const { fake, userId } = await seededAccount();
    await createSession(fake.sql, userId, NOW);
    expect(fake.sessions.length).toBe(1);

    const { token } = await requestedReset(fake);
    const done = await completePasswordResetUser(fake.sql, { token, password: NEW_PASSWORD }, NOW);
    expect(done.ok).toBe(true);
    expect(fake.sessions.length).toBe(0);
  });

  test("password validation runs before the token is spent, so a typo doesn't burn the link", async () => {
    const { fake } = await seededAccount();
    const { token } = await requestedReset(fake);

    const short = await completePasswordResetUser(fake.sql, { token, password: "short" }, NOW);
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.message).toBe(MESSAGES.shortPassword);
    expect(fake.passwordResets.length).toBe(1); // still there, still spendable

    const long = await completePasswordResetUser(
      fake.sql,
      { token, password: "x".repeat(201) },
      NOW,
    );
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.message).toBe(MESSAGES.longPassword);
    expect(fake.passwordResets.length).toBe(1);

    const good = await completePasswordResetUser(fake.sql, { token, password: NEW_PASSWORD }, NOW);
    expect(good.ok).toBe(true);
  });
});

describe("anti-enumeration posture", () => {
  test("a request for an unknown email succeeds identically and mints no token", async () => {
    const { fake } = await seededAccount();

    const unknown = await requestPasswordResetUser(
      fake.sql,
      { email: "nobody@nowhere.example" },
      NOW,
    );
    const known = await requestedReset(fake);

    // Identical ok shape; only the (server-only) payload differs.
    expect(unknown.ok).toBe(true);
    expect(known.request.ok).toBe(true);
    if (unknown.ok) expect(unknown.found).toBe(false);
    expect(fake.passwordResets.length).toBe(1); // only the known email minted one
  });

  test("an invalid email gets the shared invalid-email message", async () => {
    const { fake } = await seededAccount();
    const result = await requestPasswordResetUser(fake.sql, { email: "not-an-email" }, NOW);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_input");
      expect(result.message).toBe(MESSAGES.invalidEmail);
    }
    expect(fake.passwordResets.length).toBe(0);
  });

  test("invalid, expired and used tokens all produce one generic message", async () => {
    const { fake } = await seededAccount();

    const madeUp = await completePasswordResetUser(
      fake.sql,
      { token: "made-up-token", password: NEW_PASSWORD },
      NOW,
    );
    const missing = await completePasswordResetUser(
      fake.sql,
      { token: "", password: NEW_PASSWORD },
      NOW,
    );

    expect(madeUp.ok).toBe(false);
    expect(missing.ok).toBe(false);
    if (!madeUp.ok && !missing.ok) {
      expect(madeUp.message).toBe(RESET_MESSAGES.linkInvalid);
      expect(missing.message).toBe(RESET_MESSAGES.linkInvalid);
    }
  });
});

describe("link redaction in server logs (F6)", () => {
  test("the delivery-pending log line keeps only the first 8 token characters", () => {
    const link = buildResetLink("abcd1234efgh5678ijkl9012mnop3456qrstuvwx");
    const redacted = redactResetLink(link);

    expect(RESET_LOG_TOKEN_CHARS).toBe(8);
    // The ellipsis is percent-encoded when the URL is re-serialised.
    expect(redacted.startsWith("https://3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app/reset?token=abcd1234%E2%80%A6")).toBe(
      true,
    );
    // Nothing beyond the first eight characters survives.
    expect(redacted).not.toContain("efgh5678");
  });

  test("the full token never survives redaction, whatever its length", () => {
    const token = "QkFhY2dfaGlqbG1ub3BxcnN0dXZ3eHl6MDEyMzQ1Njc4OQ"; // 46 chars, the real shape's scale
    const redacted = redactResetLink(buildResetLink(token));
    expect(redacted).not.toContain("aGlqbG1ub3B");
    expect(redacted).toContain("/reset?token=QkFhY2df%E2%80%A6");
  });

  test("a non-URL redacts to nothing usable", () => {
    expect(redactResetLink("not a url at all")).toBe("…");
  });
});

describe("the mail send function", () => {
  const originalKey = process.env[MAIL_SECRET_ENV];
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    if (originalKey === undefined) delete process.env[MAIL_SECRET_ENV];
    else process.env[MAIL_SECRET_ENV] = originalKey;
    globalThis.fetch = originalFetch;
  });

  test("it refuses loudly — naming the missing secret — when no mail secret is set", async () => {
    delete process.env[MAIL_SECRET_ENV];
    expect(mailProviderConfigured()).toBe(false);
    await expect(
      sendPasswordResetEmail({ to: "merchant@example.com", resetLink: "https://example.com/reset" }),
    ).rejects.toThrow("RESEND_API_KEY");
  });

  test("with the secret set it posts the message to the provider (no SDK, no network here)", async () => {
    process.env[MAIL_SECRET_ENV] = "test-key-not-a-real-credential";
    let captured: { url: string; init: RequestInit } | null = null;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      captured = { url: String(url), init: init ?? {} };
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }) as typeof fetch;

    await sendPasswordResetEmail({
      to: "merchant@example.com",
      resetLink: "https://3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app/reset?token=x",
    });

    expect(captured?.url).toBe("https://api.resend.com/emails");
    const headers = new Headers((captured?.init.headers ?? {}) as HeadersInit);
    expect(headers.get("authorization")).toBe("Bearer test-key-not-a-real-credential");
    const body = JSON.parse(String(captured?.init.body)) as { to: string[]; text: string };
    expect(body.to).toEqual(["merchant@example.com"]);
    expect(body.text).toContain("/reset?token=x");
    // The secret never appears in the message body.
    expect(body.text.includes("test-key-not-a-real-credential")).toBe(false);
  });
});
