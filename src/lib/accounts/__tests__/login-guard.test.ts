import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  ATTEMPT_TTL_MS,
  checkSignInAllowed,
  checkSignupIpAllowed,
  EMAIL_COOLDOWN_MS,
  EMAIL_MAX_FAILURES,
  IP_MAX_FAILURES,
  IP_WINDOW_MS,
  loginLockMessage,
  recordSignInAttempt,
  recordSignupFailure,
  type LoginGuardRefusal,
} from "../login-guard";
import { signInUser, signUpUser } from "../users";

/**
 * Login rate limiting (login-guard.ts). Everything runs against the fake
 * database with an injected clock, so trips, cooldowns, expiry and pruning are
 * all exercised without a database server and without waiting real time.
 */

const PASSWORD = "Sunflower-Passw0rd!";
const EMAIL = "Merchant@Example.com";
const IP = "203.0.113.7";
const OTHER_IP = "198.51.100.9";
const NOW = Date.UTC(2026, 10, 12, 12, 0, 0);
const MINUTE = 60_000;

let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
});

async function failOnce(email: string = EMAIL, ip: string | null = IP, now: number = NOW): Promise<void> {
  await recordSignInAttempt(fake.sql, { email, ip, success: false }, now);
}

describe("per-email cooldown", () => {
  test("allows five failures and refuses the next attempt on that email", async () => {
    // Failures one to four: the next attempt is still allowed.
    for (let i = 0; i < EMAIL_MAX_FAILURES - 1; i += 1) {
      await failOnce();
      const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
      expect(decision.allowed).toBe(true);
    }
    // The fifth failure trips the cooldown — the next attempt is refused.
    await failOnce();
    const locked = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(locked.allowed).toBe(false);
    if (locked.allowed) return;
    expect(locked.scope).toBe("email");
    expect(locked.retryAfterMinutes).toBe(15);
  });

  test("the refusal is identical for an address with an account and one without", async () => {
    // The guard never looks at the users table: even with every users query
    // failing, an account-holding address and an invented one lock the same way.
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    fake.failOn = /from users/;
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce();
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce("nobody@example.com");
    const known = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    const unknown = await checkSignInAllowed(fake.sql, { email: "nobody@example.com", ip: IP }, NOW);
    expect(known.allowed).toBe(false);
    expect(unknown.allowed).toBe(false);
    if (known.allowed || unknown.allowed) return;
    expect(loginLockMessage(known)).toBe(loginLockMessage(unknown));
    expect(known.scope).toBe("email");
  });

  test("locked attempts are recorded nowhere, so hammering cannot extend the lock", async () => {
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce();
    // Twenty more attempts arrive while locked — the handler refuses them
    // before any recording, so nothing new is written.
    for (let i = 0; i < 20; i += 1) {
      const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + i * 1000);
      expect(decision.allowed).toBe(false);
    }
    // Failure count is unchanged and the lock still ends 15 minutes after the
    // fifth failure — not after the last refused attempt.
    const after = NOW + EMAIL_COOLDOWN_MS - MINUTE;
    const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, after);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.retryAfterMinutes).toBe(1);
    expect(fake.loginAttempts).toHaveLength(EMAIL_MAX_FAILURES);
  });

  test("the cooldown expires on its own: after the window the email can sign in again", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce();

    const stillLocked = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + 10 * MINUTE);
    expect(stillLocked.allowed).toBe(false);

    const unlocked = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + EMAIL_COOLDOWN_MS);
    expect(unlocked.allowed).toBe(true);

    // And the real sign-in works again once the window has passed.
    const result = await signInUser(fake.sql, { email: EMAIL, password: PASSWORD });
    expect(result.ok).toBe(true);
  });

  test("a successful sign-in clears that email's failure counter", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    for (let i = 0; i < EMAIL_MAX_FAILURES - 1; i += 1) await failOnce();

    // Success: the failure rows for this email are removed and a success row recorded.
    await recordSignInAttempt(fake.sql, { email: EMAIL, ip: IP, success: true }, NOW);
    const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(decision.allowed).toBe(true);
    const failuresNow = fake.loginAttempts.filter((row) => !row.success && String(row.email) === "merchant@example.com");
    expect(failuresNow).toHaveLength(0);
    expect(fake.loginAttempts).toHaveLength(1);

    // It takes a fresh full streak to lock again — the old failures are gone.
    for (let i = 0; i < EMAIL_MAX_FAILURES - 1; i += 1) await failOnce(EMAIL, IP, NOW + MINUTE);
    const stillAllowed = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + MINUTE);
    expect(stillAllowed.allowed).toBe(true);
    await failOnce(EMAIL, IP, NOW + MINUTE);
    const lockedAgain = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW + MINUTE);
    expect(lockedAgain.allowed).toBe(false);
  });
});

describe("per-IP spray cap", () => {
  test("thirty failures across many emails trip the IP cap for the next attempt", async () => {
    for (let i = 0; i < IP_MAX_FAILURES; i += 1) {
      await failOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const locked = await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW);
    expect(locked.allowed).toBe(false);
    if (locked.allowed) return;
    expect(locked.scope).toBe("ip");
    expect(locked.retryAfterMinutes).toBe(60);
  });

  test("a different IP is unaffected by another IP's spray", async () => {
    for (let i = 0; i < IP_MAX_FAILURES; i += 1) {
      await failOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const other = await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: OTHER_IP }, NOW);
    expect(other.allowed).toBe(true);
  });

  test("the IP window expires after the hour, on its own", async () => {
    for (let i = 0; i < IP_MAX_FAILURES; i += 1) {
      await failOnce(`spray${String(i)}@example.com`, IP, NOW);
    }
    const still = await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW + 30 * MINUTE);
    expect(still.allowed).toBe(false);
    const later = await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: IP }, NOW + IP_WINDOW_MS);
    expect(later.allowed).toBe(true);
  });

  test("an unreadable IP counts toward no IP cap at all", async () => {
    for (let i = 0; i < IP_MAX_FAILURES + 5; i += 1) {
      await failOnce(`spray${String(i)}@example.com`, null, NOW);
    }
    const decision = await checkSignInAllowed(fake.sql, { email: "fresh@example.com", ip: null }, NOW);
    expect(decision.allowed).toBe(true);
  });

  test("a caller with an unreadable IP is still covered by the per-email cap", async () => {
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce(EMAIL, null, NOW);
    const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: null }, NOW);
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.scope).toBe("email");
  });
});

describe("sign-up IP cap", () => {
  test("thirty failed sign-ups from one IP pause sign-up from that IP", async () => {
    for (let i = 0; i < IP_MAX_FAILURES; i += 1) {
      await recordSignupFailure(fake.sql, { ip: IP }, NOW);
    }
    const locked = await checkSignupIpAllowed(fake.sql, { ip: IP }, NOW);
    expect(locked.allowed).toBe(false);
    if (locked.allowed) return;
    expect(locked.scope).toBe("ip");

    // Other addresses still sign up.
    const other = await checkSignupIpAllowed(fake.sql, { ip: OTHER_IP }, NOW);
    expect(other.allowed).toBe(true);
  });

  test("sign-up failure rows never count toward a sign-in lockout for the email they named", async () => {
    for (let i = 0; i < IP_MAX_FAILURES; i += 1) {
      // The attacker hammers sign-up with a victim's address.
      await recordSignupFailure(fake.sql, { ip: IP }, NOW);
    }
    // The victim tries to sign in from a normal IP: still allowed.
    const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: OTHER_IP }, NOW);
    expect(decision.allowed).toBe(true);
  });
});

describe("recording", () => {
  test("records email, ip, success flag and timestamp; the failure is lowercase", async () => {
    await failOnce("  Merchant@Example.com ");
    expect(fake.loginAttempts).toHaveLength(1);
    const row = fake.loginAttempts[0];
    expect(row?.email).toBe("merchant@example.com");
    expect(row?.ip).toBe(IP);
    expect(row?.success).toBe(false);
    expect(String(row?.attempted_at)).toBe(new Date(NOW).toISOString());
  });

  test("malformed emails are never recorded and never lock anything", async () => {
    await recordSignInAttempt(fake.sql, { email: "not-an-email", ip: IP, success: false }, NOW);
    expect(fake.loginAttempts).toHaveLength(0);
    const decision = await checkSignInAllowed(fake.sql, { email: "not-an-email", ip: IP }, NOW);
    expect(decision.allowed).toBe(true);
  });

  test("rows older than 24h are pruned on the next recorded attempt", async () => {
    await failOnce(EMAIL, IP, NOW - ATTEMPT_TTL_MS - MINUTE);
    expect(fake.loginAttempts).toHaveLength(1);
    await failOnce(EMAIL, IP, NOW);
    // The ancient row is gone; only the fresh failure remains.
    expect(fake.loginAttempts).toHaveLength(1);
    expect(String(fake.loginAttempts[0]?.attempted_at)).toBe(new Date(NOW).toISOString());
  });

  test("a recording failure never breaks sign-in", async () => {
    fake.failOn = /login_attempts/;
    await expect(recordSignInAttempt(fake.sql, { email: EMAIL, ip: IP, success: true }, NOW)).resolves.toBeUndefined();
  });

  test("a failed guard check fails open and never writes", async () => {
    fake.failOn = /login_attempts/;
    const decision = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(decision.allowed).toBe(true);
    expect(fake.loginAttempts).toHaveLength(0);
  });

  test("a check is a read: it writes nothing", async () => {
    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) await failOnce();
    const writesBefore = fake.loginAttempts.length;
    await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, NOW);
    expect(fake.loginAttempts.length).toBe(writesBefore);
  });
});

describe("wired flow", () => {
  test("five wrong passwords lock the email; the right password is refused until the window passes", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });

    // Exactly what the signIn handler does: guard, credential check, record.
    const attempt = async (password: string, now: number) => {
      const guard = await checkSignInAllowed(fake.sql, { email: EMAIL, ip: IP }, now);
      if (!guard.allowed) return { locked: guard as LoginGuardRefusal };
      const result = await signInUser(fake.sql, { email: EMAIL, password });
      if (result.ok) {
        await recordSignInAttempt(fake.sql, { email: EMAIL, ip: IP, success: true }, now);
      } else if (result.code === "invalid_credentials") {
        await recordSignInAttempt(fake.sql, { email: EMAIL, ip: IP, success: false }, now);
      }
      return { result };
    };

    for (let i = 0; i < EMAIL_MAX_FAILURES; i += 1) {
      const outcome = await attempt("Wrong-Passw0rd!", NOW + i * MINUTE);
      expect(outcome.locked).toBeUndefined();
    }
    // The correct password is also refused while the cooldown runs.
    const lockedOutcome = await attempt(PASSWORD, NOW + EMAIL_MAX_FAILURES * MINUTE);
    expect(lockedOutcome.locked).toBeDefined();
    expect(fake.loginAttempts).toHaveLength(EMAIL_MAX_FAILURES);

    // After the window the correct password signs in.
    const outcome = await attempt(PASSWORD, NOW + EMAIL_COOLDOWN_MS);
    expect(outcome.result?.ok).toBe(true);
  });

  test("the visitor-facing refusal names no account and no internal detail", () => {
    const emailLock: LoginGuardRefusal = { allowed: false, scope: "email", retryAfterMinutes: 15 };
    const ipLock: LoginGuardRefusal = { allowed: false, scope: "ip", retryAfterMinutes: 60 };
    const oneMinute: LoginGuardRefusal = { allowed: false, scope: "email", retryAfterMinutes: 1 };

    expect(loginLockMessage(emailLock)).toBe(
      "Too many failed sign-in attempts for this email. For safety, sign-in is paused — try again in about 15 minutes.",
    );
    expect(loginLockMessage(ipLock)).toBe(
      "Too many failed sign-in attempts from this network. For safety, sign-in is paused — try again in about 60 minutes.",
    );
    expect(loginLockMessage(oneMinute)).toContain("about a minute");
    expect(loginLockMessage(emailLock).toLowerCase()).not.toContain("account");
  });
});
