import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  PRO_DAILY_GENERATION_CAP,
  accountCapFailure,
  resolveGenerationAllowance,
  usageForSession,
} from "../quota";
import { FREE_CREDIT_SPENT_MESSAGE, FREE_GENERATION_CAP } from "../free-credit";
import { resetSchemaCache } from "../schema";
import { signUpUser } from "../users";
import type { PublicUser } from "../types";

/**
 * Cap-messaging and usage-count tests: what an account at its allowance is
 * told (the free one-generation credit, Pro's 100/day guard), what the
 * generate endpoint's account-cap refusal carries on the wire, and what the
 * generator's usage counter is allowed to show. Runs against FakeDb — no
 * database server, no model, no network.
 */

const PASSWORD = "Sunflower-Passw0rd!";
const EMAIL = "Usage@Example.com";
/** Fixed mid-day instant so "hours until reset" arithmetic is deterministic. */
const NOW = Date.UTC(2026, 9, 17, 12, 0, 0);

let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
  resetSchemaCache();
});

async function signedUpUser(): Promise<PublicUser> {
  const result = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
  if (!result.ok) throw new Error("sign-up failed in test setup");
  return result.user;
}

/**
 * Seed `count` generation rows for `userId` inside the same UTC day the real
 * counter reads against (`usageForSession` has no injectable clock on purpose —
 * the endpoint's allowance check is the one that takes `now`).
 *
 * Every row is clamped to today: a plain backwards spread from now crosses UTC
 * midnight whenever the suite runs in the first hour of the UTC day (60 rows at
 * one-minute spacing), and the counter would then honestly not count the rows
 * that fell before midnight. The fixture only promises "inside today".
 */
function seedGenerations(userId: string, count: number): void {
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayStartMs = dayStart.getTime();
  for (let index = 0; index < count; index += 1) {
    const createdAt = Math.max(dayStartMs, Date.now() - index * 60_000);
    fake.generations.push({
      id: `seed-${String(index)}`,
      user_id: userId,
      inputs: {},
      outputs: {},
      created_at: new Date(createdAt).toISOString(),
    });
  }
}

describe("usageForSession (the generator's counter data)", () => {
  test("a free account with any successful generation reads 1 of 1", async () => {
    const user = await signedUpUser();
    seedGenerations(user.id, 7); // e.g. an account created before the one-generation rule

    const snapshot = await usageForSession(fake.sql, user);
    expect(snapshot).toEqual({ signedIn: true, isPro: false, used: 1, cap: FREE_GENERATION_CAP });
  });

  test("a free account with no generation reads 0 of 1", async () => {
    const user = await signedUpUser();
    const snapshot = await usageForSession(fake.sql, user);
    expect(snapshot).toEqual({ signedIn: true, isPro: false, used: 0, cap: FREE_GENERATION_CAP });
  });

  test("a Pro account's counter reads against the Pro cap, not the free one", async () => {
    const user = await signedUpUser();
    const proUser: PublicUser = { ...user, isPro: true };
    seedGenerations(user.id, 60);

    const snapshot = await usageForSession(fake.sql, proUser);
    expect(snapshot).toEqual({
      signedIn: true,
      isPro: true,
      used: 60,
      cap: PRO_DAILY_GENERATION_CAP,
    });
  });

  test("a free account's credit counts every success, including before today", async () => {
    const user = await signedUpUser();
    fake.generations.push({
      id: "yesterday",
      user_id: user.id,
      inputs: {},
      outputs: {},
      created_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    });

    const snapshot = await usageForSession(fake.sql, user);
    expect(snapshot.signedIn && snapshot.used).toBe(1);
  });

  test("a Pro account counts only today's generations", async () => {
    const user = await signedUpUser();
    const proUser: PublicUser = { ...user, isPro: true };
    fake.generations.push({
      id: "yesterday",
      user_id: user.id,
      inputs: {},
      outputs: {},
      created_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    });

    const snapshot = await usageForSession(fake.sql, proUser);
    expect(snapshot.signedIn && snapshot.used).toBe(0);
  });

  test("a signed-out caller reports signedIn false — the counter shows nothing", async () => {
    const snapshot = await usageForSession(fake.sql, null);
    expect(snapshot).toEqual({ signedIn: false });
  });

  test("a signed-in caller with no usable database reports signedIn false, never a fabricated count", async () => {
    const user = await signedUpUser();
    const snapshot = await usageForSession(null, user);
    expect(snapshot).toEqual({ signedIn: false });
  });

  test("a database failure reports signedIn false rather than '0 used'", async () => {
    const user = await signedUpUser();
    fake.failOn = /from generations/;
    const snapshot = await usageForSession(fake.sql, user);
    expect(snapshot).toEqual({ signedIn: false });
  });
});

describe("accountCapFailure (the account-cap refusal on the wire)", () => {
  test("the free credit's spent refusal carries the caller's numbers and the upgrade flag", () => {
    const refusal = accountCapFailure(
      {
        allowed: false,
        mode: "account",
        used: 1,
        cap: 1,
        message: FREE_CREDIT_SPENT_MESSAGE,
        reason: "free_credit_spent",
      },
      false,
    );

    expect(refusal.ok).toBe(false);
    expect(refusal.code).toBe("account_cap");
    expect(refusal.isPro).toBe(false);
    expect(refusal.used).toBe(1);
    expect(refusal.cap).toBe(FREE_GENERATION_CAP);
    expect(refusal.message).toContain("one free generation");
  });

  test("a Pro account's refusal is marked isPro so the UI shows no upgrade panel", () => {
    const refusal = accountCapFailure(
      {
        allowed: false,
        mode: "account",
        used: 100,
        cap: 100,
        hoursUntilReset: 3,
        message: "You've used all 100 generations your account gets today. Your allowance resets in about 3 hours.",
      },
      true,
    );

    expect(refusal.isPro).toBe(true);
    expect(refusal.cap).toBe(PRO_DAILY_GENERATION_CAP);
  });
});

describe("the allowance check the endpoint runs first", () => {
  test("a free account whose one generation is spent is refused, with no reset time", async () => {
    const user = await signedUpUser();
    seedGenerations(user.id, 1);

    const allowance = await resolveGenerationAllowance({ db: fake.sql, user, now: NOW });
    expect(allowance.allowed).toBe(false);
    if (allowance.allowed) return;
    expect(allowance.used).toBe(1);
    expect(allowance.cap).toBe(FREE_GENERATION_CAP);
    expect(allowance.reason).toBe("free_credit_spent");
    expect(allowance.message).toContain("one free generation");
    // A spent credit never resets, so no "resets in" promise is made.
    expect(allowance.hoursUntilReset).toBeUndefined();
    expect(allowance.message).not.toContain("resets in");
  });

  test("a fresh free account is allowed, with its one credit still to spend", async () => {
    const user = await signedUpUser();

    const allowance = await resolveGenerationAllowance({ db: fake.sql, user, now: NOW });
    expect(allowance).toMatchObject({
      allowed: true,
      mode: "account",
      used: 0,
      cap: 1,
      remaining: 1,
    });
  });

  test("a Pro account is still refused at its own 100/day abuse guard with the plain message", async () => {
    const user = await signedUpUser();
    const proUser: PublicUser = { ...user, isPro: true };
    seedGenerations(user.id, PRO_DAILY_GENERATION_CAP);

    const allowance = await resolveGenerationAllowance({ db: fake.sql, user: proUser, now: NOW });
    expect(allowance.allowed).toBe(false);
    if (allowance.allowed) return;
    expect(allowance.used).toBe(PRO_DAILY_GENERATION_CAP);
    expect(allowance.cap).toBe(PRO_DAILY_GENERATION_CAP);
    expect(allowance.message).toContain("100");
  });

  test("an anonymous caller is passed through, untouched", async () => {
    const allowance = await resolveGenerationAllowance({ db: fake.sql, user: null, now: NOW });
    expect(allowance).toEqual({ allowed: true, mode: "anonymous" });
  });
});
