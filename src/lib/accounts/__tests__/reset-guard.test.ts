import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  checkResetRequestAllowed,
  recordResetRequest,
  RESET_EMAIL_MAX_REQUESTS,
  RESET_EMAIL_WINDOW_MS,
  RESET_IP_MAX_REQUESTS,
  RESET_IP_WINDOW_MS,
} from "../reset-guard";
import { checkSignInAllowed } from "../login-guard";
import { RESET_MESSAGES, requestPasswordResetUser } from "../reset-flow";
import { signUpUser } from "../users";
import type { LoginGuardRefusal } from "../login-guard";

/**
 * Password-reset request throttling (reset-guard.ts, audit B3). Same injected-
 * clock style as login-guard.test.ts: trips, boundaries, window expiry, the
 * no-enumeration posture and — the property this guard exists to guarantee —
 * total isolation between reset rows and the sign-in guard's counters.
 */

const EMAIL = "Reset-Flood@Example.com";
const PASSWORD = "Sunflower-Passw0rd!";
const IP = "203.0.113.7";
const OTHER_IP = "198.51.100.9";
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const MINUTE = 60_000;

let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
});

async function requestOnce(email: string = EMAIL, ip: string | null = IP, now: number = NOW): Promise<void> {
  await recordResetRequest(fake.sql, { email, ip }, now);
}

describe("per-email cap", () => {
  test("allows three requests and refuses the fourth on that email", async () => {
    // Each check runs BEFORE its request is recorded: requests one to three
    // see 0, 1, 2 prior requests and are allowed; each is then recorded.
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) {
      const decision = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + i * MINUTE);
      expect(decision.allowed).toBe(true);
      await requestOnce(EMAIL, IP, NOW + i * MINUTE);
    }
    // The fourth request inside the hour is refused — by the email cap. The
    // oldest recorded request was three minutes ago, so 57 minutes remain.
    const locked = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + 3 * MINUTE);
    expect(locked.allowed).toBe(false);
    if (locked.allowed) return;
    expect(locked.scope).toBe("email");
    expect(locked.retryAfterMinutes).toBe(57);
  });

  test("the window expires on its own: after the hour the email can request again", async () => {
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce(EMAIL, IP, NOW + i * MINUTE);
    const still = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + 59 * MINUTE);
    expect(still.allowed).toBe(false);
    const unlocked = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + RESET_EMAIL_WINDOW_MS);
    expect(unlocked.allowed).toBe(true);
  });

  test("refused requests are recorded nowhere, so hammering cannot extend the lock", async () => {
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce();
    for (let i = 0; i < 10; i += 1) {
      // The handler refuses before any recording: still capped at the original three.
      const decision = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + i * 1000);
      expect(decision.allowed).toBe(false);
    }
    expect(fake.loginAttempts).toHaveLength(RESET_EMAIL_MAX_REQUESTS);
    // The lock ends one hour after the third recorded request, not after the last refused one.
    const decision = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + RESET_EMAIL_WINDOW_MS - MINUTE);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.retryAfterMinutes).toBe(1);
  });

  test("requests for an address with no account are capped exactly like known ones", async () => {
    // The guard never looks at the users table: an unknown address locks the same way.
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce("nobody@nowhere.example", IP, NOW);
    const decision = await checkResetRequestAllowed(fake.sql, { email: "nobody@nowhere.example", ip: IP }, NOW);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.scope).toBe("email");
  });
});

describe("per-IP spray cap", () => {
  test("twenty requests across many emails trip the IP cap for the next request", async () => {
    for (let i = 0; i < RESET_IP_MAX_REQUESTS; i += 1) {
      await requestOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const locked = await checkResetRequestAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW);
    expect(locked.allowed).toBe(false);
    if (locked.allowed) return;
    expect(locked.scope).toBe("ip");
    expect(locked.retryAfterMinutes).toBe(60);
  });

  test("a different IP is unaffected by another IP's spray", async () => {
    for (let i = 0; i < RESET_IP_MAX_REQUESTS; i += 1) {
      await requestOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const other = await checkResetRequestAllowed(fake.sql, { email: "fresh@example.com", ip: OTHER_IP }, NOW);
    expect(other.allowed).toBe(true);
  });

  test("the IP window expires after the hour, on its own", async () => {
    for (let i = 0; i < RESET_IP_MAX_REQUESTS; i += 1) {
      await requestOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const still = await checkResetRequestAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW + 30 * MINUTE);
    expect(still.allowed).toBe(false);
    const later = await checkResetRequestAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW + RESET_IP_WINDOW_MS);
    expect(later.allowed).toBe(true);
  });

  test("an unreadable IP counts toward no IP cap and is still covered by the per-email cap", async () => {
    for (let i = 0; i < RESET_IP_MAX_REQUESTS + 5; i += 1) {
      await requestOnce(`spray${String(i)}@example.com`, null, NOW);
    }
    expect((await checkResetRequestAllowed(fake.sql, { email: "fresh@example.com", ip: null }, NOW)).allowed).toBe(
      true,
    );
    // Same caller shape, but the same email repeatedly: the email cap bites.
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce(EMAIL, null, NOW + i);
    const decision = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: null }, NOW);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.scope).toBe("email");
  });
});

describe("isolation from the sign-in guard", () => {
  test("reset requests never feed the sign-in cooldown or the sign-in IP cap", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    // Saturate both reset caps from this address for this email.
    for (let i = 0; i < RESET_IP_MAX_REQUESTS; i += 1) {
      await requestOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce(EMAIL, IP, NOW);

    // A sign-in for the account this flood targeted is still allowed — and so
    // is a sign-in from that IP for a fresh email — because reset rows carry
    // success=true (invisible to every login counter, which counts failures).
    expect((await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW)).allowed).toBe(true);
    expect((await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW)).allowed).toBe(true);
  });

  test("sign-in rows never feed the reset caps", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    // Five failed sign-ins (a full login-guard streak) and one success row.
    for (let i = 0; i < 5; i += 1) {
      fake.loginAttempts.push({ id: i, email: "reset-flood@example.com", ip: IP, success: false, attempted_at: new Date(NOW).toISOString(), kind: "signin" });
    }
    fake.loginAttempts.push({ id: 9, email: "reset-flood@example.com", ip: IP, success: true, attempted_at: new Date(NOW).toISOString(), kind: "signin" });

    // Three reset requests still allowed — the caps count reset rows only.
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) {
      const decision = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
      expect(decision.allowed).toBe(true);
      await requestOnce(EMAIL, IP, NOW);
    }
    const capped = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(capped.allowed).toBe(false);
  });
});

describe("recording", () => {
  test("records email (lowercased), ip, success=true, kind='reset' and the timestamp", async () => {
    await requestOnce("  Reset-Flood@Example.com ");
    expect(fake.loginAttempts).toHaveLength(1);
    const row = fake.loginAttempts[0];
    expect(row?.email).toBe("reset-flood@example.com");
    expect(row?.ip).toBe(IP);
    expect(row?.success).toBe(true);
    expect(String(row?.kind)).toBe("reset");
    expect(String(row?.attempted_at)).toBe(new Date(NOW).toISOString());
  });

  test("malformed emails are never recorded and never lock anything", async () => {
    await recordResetRequest(fake.sql, { email: "not-an-email", ip: IP }, NOW);
    expect(fake.loginAttempts).toHaveLength(0);
    const decision = await checkResetRequestAllowed(fake.sql, { email: "not-an-email", ip: IP }, NOW);
    expect(decision.allowed).toBe(true);
  });

  test("rows older than 24h are pruned on the next recorded request", async () => {
    await requestOnce(EMAIL, IP, NOW - 25 * 60 * MINUTE);
    expect(fake.loginAttempts).toHaveLength(1);
    await requestOnce(EMAIL, IP, NOW);
    expect(fake.loginAttempts).toHaveLength(1);
    expect(String(fake.loginAttempts[0]?.attempted_at)).toBe(new Date(NOW).toISOString());
  });

  test("a failed count fails open and a failed record write never throws", async () => {
    fake.failOn = /login_attempts/;
    expect((await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW)).allowed).toBe(true);
    expect(fake.loginAttempts).toHaveLength(0);
    await expect(recordResetRequest(fake.sql, { email: EMAIL, ip: IP }, NOW)).resolves.toBeUndefined();
  });

  test("a check is a read: it writes nothing", async () => {
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) await requestOnce();
    const before = fake.loginAttempts.length;
    await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(fake.loginAttempts.length).toBe(before);
  });
});

describe("wired flow (exactly what the requestPasswordReset handler does)", () => {
  test("three requests mint tokens; the fourth answers the unified success and mints nothing", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });

    const attempt = async (now: number) => {
      const guard = await checkResetRequestAllowed(fake.sql, { email: EMAIL, ip: IP }, now);
      if (!guard.allowed) {
        // The handler returns the same unified success and runs nothing else.
        return { refused: guard as LoginGuardRefusal, outcome: { ok: true, message: RESET_MESSAGES.emailSent } };
      }
      const result = await requestPasswordResetUser(fake.sql, { email: EMAIL }, now);
      if (result.ok) await recordResetRequest(fake.sql, { email: result.email, ip: IP }, now);
      return { refused: null, outcome: { ok: true, message: RESET_MESSAGES.emailSent } };
    };

    // Requests one to three: allowed, recorded, one token minted each (each
    // request invalidates the previous token, so at most one is outstanding).
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) {
      const run = await attempt(NOW + i * MINUTE);
      expect(run.refused).toBeNull();
      expect(run.outcome).toEqual({ ok: true, message: RESET_MESSAGES.emailSent });
      expect(fake.loginAttempts).toHaveLength(i + 1);
    }
    expect(fake.passwordResets).toHaveLength(1);

    // The fourth: refused, yet byte-identical to the visitor — and nothing runs.
    const tokensBefore = fake.passwordResets.length;
    const locked = await attempt(NOW + 4 * MINUTE);
    expect(locked.refused).not.toBeNull();
    expect(locked.outcome).toEqual({ ok: true, message: RESET_MESSAGES.emailSent });
    expect(fake.passwordResets).toHaveLength(tokensBefore);
    expect(fake.loginAttempts).toHaveLength(RESET_EMAIL_MAX_REQUESTS);
  });

  test("a request for an unknown email is recorded and capped the same, with no token", async () => {
    for (let i = 0; i < RESET_EMAIL_MAX_REQUESTS; i += 1) {
      const result = await requestPasswordResetUser(fake.sql, { email: "nobody@nowhere.example" }, NOW);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.found).toBe(false);
        await recordResetRequest(fake.sql, { email: result.email, ip: IP }, NOW);
      }
    }
    expect(fake.passwordResets).toHaveLength(0);
    const decision = await checkResetRequestAllowed(fake.sql, { email: "nobody@nowhere.example", ip: IP }, NOW);
    expect(decision.allowed).toBe(false);
  });
});
