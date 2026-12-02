import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { hashPassword, PASSWORD_MIN_LENGTH, passwordHasherName, verifyPassword } from "../password";
import { PRO_DAILY_GENERATION_CAP, resolveGenerationAllowance } from "../quota";
import { claimFreeGeneration, settleFreeGeneration } from "../free-credit";
import { saveGeneration, listGenerations } from "../save";
import { ensureSchema, resetSchemaCache, SCHEMA_STATEMENTS } from "../schema";
import {
  createSession,
  deleteSession,
  deleteExpiredSessions,
  hashSessionToken,
  userForSessionToken,
} from "../sessions";
import type { AuthSuccess, PublicUser } from "../types";
import type { GenerationInput } from "~/lib/tones";
import { normalizeEmail, signInUser, signUpUser, TERMS_VERSION } from "../users";

/**
 * Accounts-core test suite. Runs with `bun test` from the site root.
 *
 * No database server, no model key, no network: every test injects FakeDb, which
 * implements the statements the modules actually issue (including the unique
 * lower(email) index and per-account counting). That keeps the production path —
 * Neon over HTTP — untouched.
 */

const PASSWORD = "Sunflower-Passw0rd!";
const EMAIL = "Merchant@Example.com";
const ISO_NOW = Date.UTC(2026, 9, 17, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

function sampleInput(): GenerationInput {
  return {
    productName: "Stoneware Coffee Mug",
    category: "Kitchen",
    rawNotes: "Hand-thrown 350ml stoneware mug, speckled glaze, dishwasher safe.",
    targetCustomer: "Home coffee drinkers",
    tone: "confident",
    includeWords: "hand-thrown",
  };
}

function sampleOutputs() {
  return {
    title: "Hand-thrown stoneware mug for slow mornings",
    bullets: ["one", "two", "three", "four", "five"],
    description: "A description that is long enough for the shape of the real thing.",
    metaDescription: "Hand-thrown stoneware mug with a speckled glaze, made for slow mornings.",
  };
}

/** Seed `count` saved generations for a user, all inside the same UTC day as `now`. */
function seedGenerations(fake: FakeDb, userId: string, count: number, now: number): void {
  for (let index = 0; index < count; index += 1) {
    fake.generations.push({
      id: `seed-${String(index)}`,
      user_id: userId,
      inputs: sampleInput(),
      outputs: sampleOutputs(),
      created_at: new Date(now).toISOString(),
    });
  }
}

let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
  resetSchemaCache();
});

describe("password hashing", () => {
  test("uses a real password hasher in this runtime", async () => {
    // Verified, not assumed: Bun.password.argon2id exists here and is used.
    expect(passwordHasherName()).toBe("argon2id");
  });

  test("hash/verify round trip succeeds and the hash is not the password", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(hash).not.toContain(PASSWORD);
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
  });

  test("the same password hashes differently every time (salted)", async () => {
    const first = await hashPassword(PASSWORD);
    const second = await hashPassword(PASSWORD);
    expect(first).not.toBe(second);
    expect(await verifyPassword(PASSWORD, second)).toBe(true);
  });

  test("a wrong password is rejected", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(await verifyPassword("something-else", hash)).toBe(false);
    expect(await verifyPassword("", hash)).toBe(false);
    expect(await verifyPassword(PASSWORD, "not-a-hash")).toBe(false);
  });
});

describe("sign-up", () => {
  test("creates an account with a lowercase email and no plaintext password stored", async () => {
    const result = await signUpUser(fake.sql, { acceptedTerms: true, email: `  ${EMAIL}  `, password: PASSWORD });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.user.email).toBe("merchant@example.com");
    expect(fake.users).toHaveLength(1);
    expect(String(fake.users[0]?.email)).toBe("merchant@example.com");
    expect(String(fake.users[0]?.password_hash)).not.toContain(PASSWORD);
    // Nothing stored and nothing returned may contain the plaintext.
    expect(JSON.stringify(fake.users)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(JSON.stringify(result)).not.toContain("password_hash");
    expect(fake.users[0]?.terms_version).toBe(TERMS_VERSION);
    expect(Number.isNaN(Date.parse(String(fake.users[0]?.terms_accepted_at)))).toBe(false);
  });

  test("refuses to create an account without terms acknowledgement", async () => {
    const result = await signUpUser(fake.sql, { email: EMAIL, password: PASSWORD });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("invalid_input");
      expect(result.message).toContain("Terms and Privacy Policy");
    }
    expect(fake.users).toHaveLength(0);
  });

  test("rejects a duplicate email with a clear message", async () => {
    const first = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    expect(first.ok).toBe(true);

    const second = await signUpUser(fake.sql, { acceptedTerms: true, email: "merchant@example.com", password: "Another-Passw0rd" });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.code).toBe("email_taken");
    expect(second.message.toLowerCase()).toContain("already an account");
    expect(fake.users).toHaveLength(1);
  });

  test("rejects a case-variant of an existing email", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: "Merchant@Example.com", password: PASSWORD });
    const variant = await signUpUser(fake.sql, { acceptedTerms: true, email: "MERCHANT@example.COM", password: PASSWORD });
    expect(variant.ok).toBe(false);
    if (variant.ok) return;
    expect(variant.code).toBe("email_taken");
    expect(fake.users).toHaveLength(1);
  });

  test("rejects a malformed email and a short password", async () => {
    const badEmail = await signUpUser(fake.sql, { acceptedTerms: true, email: "not-an-email", password: PASSWORD });
    expect(badEmail.ok).toBe(false);
    if (!badEmail.ok) expect(badEmail.code).toBe("invalid_input");

    const shortPassword = await signUpUser(fake.sql, { acceptedTerms: true,
      email: EMAIL,
      password: "x".repeat(PASSWORD_MIN_LENGTH - 1),
    });
    expect(shortPassword.ok).toBe(false);
    if (!shortPassword.ok) expect(shortPassword.message).toContain(String(PASSWORD_MIN_LENGTH));

    expect(fake.users).toHaveLength(0);
  });
});

describe("sign-in", () => {
  test("accepts the right password and hides the hash from the caller", async () => {
    const created = (await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD })) as AuthSuccess;
    expect(created.ok).toBe(true);

    const result = await signInUser(fake.sql, { email: "  MERCHANT@example.COM ", password: PASSWORD });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.user.id).toBe(created.user.id);
    expect(Object.keys(result.user).sort()).toEqual(["createdAt", "email", "id", "isPro"]);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  test("rejects a wrong password with the same message as an unknown email", async () => {
    await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });

    const wrongPassword = await signInUser(fake.sql, { email: EMAIL, password: "Wrong-Passw0rd!" });
    const unknownEmail = await signInUser(fake.sql, { email: "nobody@example.com", password: PASSWORD });

    expect(wrongPassword.ok).toBe(false);
    expect(unknownEmail.ok).toBe(false);
    if (wrongPassword.ok || unknownEmail.ok) return;
    expect(wrongPassword.code).toBe("invalid_credentials");
    expect(unknownEmail.code).toBe("invalid_credentials");
    expect(wrongPassword.message).toBe(unknownEmail.message);
  });
});

describe("sessions", () => {
  test("stores only a hash of the token, never the token itself", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const session = await createSession(fake.sql, created.user.id, ISO_NOW);
    expect(session.token).toHaveLength(43); // 32 random bytes, base64url
    expect(fake.sessions).toHaveLength(1);
    expect(String(fake.sessions[0]?.token_hash)).toBe(hashSessionToken(session.token));
    expect(String(fake.sessions[0]?.token_hash)).not.toBe(session.token);
    expect(JSON.stringify(fake.sessions)).not.toContain(session.token);
  });

  test("resolves the signed-in user for a live session", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");

    const session = await createSession(fake.sql, created.user.id, ISO_NOW);
    const user = await userForSessionToken(fake.sql, session.token, ISO_NOW + DAY_MS);
    expect(user?.id).toBe(created.user.id);
    expect(user?.email).toBe("merchant@example.com");
  });

  test("rejects an expired session and deletes it", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");

    const session = await createSession(fake.sql, created.user.id, ISO_NOW);
    const afterExpiry = ISO_NOW + 31 * DAY_MS;

    const user = await userForSessionToken(fake.sql, session.token, afterExpiry);
    expect(user).toBeNull();
    expect(fake.sessions).toHaveLength(0);
  });

  test("sign-out invalidates the session immediately", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");

    const session = await createSession(fake.sql, created.user.id, ISO_NOW);
    expect(await userForSessionToken(fake.sql, session.token, ISO_NOW)).not.toBeNull();

    await deleteSession(fake.sql, session.token);
    expect(fake.sessions).toHaveLength(0);
    expect(await userForSessionToken(fake.sql, session.token, ISO_NOW)).toBeNull();
  });

  test("an unknown or absent token resolves to signed out", async () => {
    expect(await userForSessionToken(fake.sql, null, ISO_NOW)).toBeNull();
    expect(await userForSessionToken(fake.sql, "not-a-session", ISO_NOW)).toBeNull();
  });

  test("cleans up every expired session in one pass", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");

    await createSession(fake.sql, created.user.id, ISO_NOW);
    await createSession(fake.sql, created.user.id, ISO_NOW + 20 * DAY_MS);
    const removed = await deleteExpiredSessions(fake.sql, ISO_NOW + 31 * DAY_MS);
    expect(removed).toBe(1);
    expect(fake.sessions).toHaveLength(1);
  });
});

describe("free generation credit (read-only allowance)", () => {
  test("the Pro guard's named constant is 100", () => {
    expect(PRO_DAILY_GENERATION_CAP).toBe(100);
  });

  test("a fresh free account is allowed its one credit; once a success exists it is used up", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");
    const userId = created.user.id;

    const fresh = await resolveGenerationAllowance({
      db: fake.sql,
      user: created.user,
      now: ISO_NOW,
    });
    expect(fresh.allowed).toBe(true);
    if (!fresh.allowed || fresh.mode !== "account") return;
    expect(fresh.used).toBe(0);
    expect(fresh.remaining).toBe(1);

    // The claim succeeds, the generation succeeds, and the claim is spent.
    const claim = await claimFreeGeneration(fake.sql, userId);
    if (!claim.claimed) throw new Error("fresh account must claim");
    seedGenerations(fake, userId, 1, ISO_NOW);
    await settleFreeGeneration(fake.sql, claim.claim, "success");

    const spent = await resolveGenerationAllowance({
      db: fake.sql,
      user: created.user,
      now: ISO_NOW,
    });
    expect(spent.allowed).toBe(false);
    if (spent.allowed) return;
    expect(spent.used).toBe(1);
    expect(spent.cap).toBe(1);
    expect(spent.message).toContain("one free generation");
  });

  test("a free account's credit counts generations ever, not per UTC day", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");
    seedGenerations(fake, created.user.id, 1, ISO_NOW - DAY_MS);

    const allowance = await resolveGenerationAllowance({
      db: fake.sql,
      user: created.user,
      now: ISO_NOW,
    });
    expect(allowance.allowed).toBe(false);
    if (allowance.allowed || allowance.mode !== "account") return;
    expect(allowance.used).toBe(1);
  });

  test("one account's usage does not count against another account", async () => {
    const first = await signUpUser(fake.sql, { acceptedTerms: true, email: "a@example.com", password: PASSWORD });
    const second = await signUpUser(fake.sql, { acceptedTerms: true, email: "b@example.com", password: PASSWORD });
    if (!first.ok || !second.ok) throw new Error("setup failed");

    seedGenerations(fake, first.user.id, 1, ISO_NOW);
    const capped = await resolveGenerationAllowance({ db: fake.sql, user: first.user, now: ISO_NOW });
    const free = await resolveGenerationAllowance({ db: fake.sql, user: second.user, now: ISO_NOW });

    expect(capped.allowed).toBe(false);
    expect(free.allowed).toBe(true);
  });

  test("an anonymous request is unaffected by the per-account allowance", async () => {
    // Every statement throws: if the anonymous path touched the database at all,
    // this would fail.
    fake.failOn = /.*/;
    const allowance = await resolveGenerationAllowance({ db: fake.sql, user: null, now: ISO_NOW });
    expect(allowance.allowed).toBe(true);
    expect(allowance.mode).toBe("anonymous");
    expect(fake.statements).toHaveLength(0);
  });
});

describe("saving generations", () => {
  test("records inputs and outputs for the signed-in account", async () => {
    const created = await signUpUser(fake.sql, { acceptedTerms: true, email: EMAIL, password: PASSWORD });
    if (!created.ok) throw new Error("setup failed");

    const outcome = await saveGeneration(fake.sql, created.user.id, sampleInput(), sampleOutputs());
    expect(outcome.saved).toBe(true);
    expect(fake.generations).toHaveLength(1);

    const history = await listGenerations(fake.sql, created.user.id);
    expect(history).toHaveLength(1);
    expect(history[0]?.inputs.productName).toBe("Stoneware Coffee Mug");
    expect(history[0]?.outputs.bullets).toHaveLength(5);
  });

  test("a storage failure never throws and never reaches the merchant as an error", async () => {
    fake.failOn = /insert into generations/;
    const outcome = await saveGeneration(fake.sql, "00000000-0000-4000-8000-000000000001", sampleInput(), sampleOutputs());
    expect(outcome.saved).toBe(false);
  });

  test("history is scoped to one account", async () => {
    const first = await signUpUser(fake.sql, { acceptedTerms: true, email: "a@example.com", password: PASSWORD });
    const second = await signUpUser(fake.sql, { acceptedTerms: true, email: "b@example.com", password: PASSWORD });
    if (!first.ok || !second.ok) throw new Error("setup failed");

    await saveGeneration(fake.sql, first.user.id, sampleInput(), sampleOutputs());
    expect(await listGenerations(fake.sql, second.user.id)).toHaveLength(0);
    expect(await listGenerations(fake.sql, first.user.id)).toHaveLength(1);
  });
});

describe("schema migration", () => {
  // Every DDL statement the fake no-ops: create-tables, indexes and the
  // add-column migrations together.
  const isDdl = (statement: string): boolean =>
    statement.startsWith("create ") || statement.startsWith("alter ");

  test("runs at most once per process per database handle", async () => {
    await ensureSchema(fake.sql);
    await ensureSchema(fake.sql);
    await ensureSchema(fake.sql);

    const ddl = fake.statements.filter(isDdl);
    expect(ddl).toHaveLength(SCHEMA_STATEMENTS.length);
    expect(ddl.some((statement) => statement.includes("create table if not exists users"))).toBe(true);
    expect(ddl.some((statement) => statement.includes("create table if not exists sessions"))).toBe(true);
    expect(ddl.some((statement) => statement.includes("create table if not exists generations"))).toBe(true);
  });

  test("adds nullable consent columns without changing existing users", () => {
    expect(
      SCHEMA_STATEMENTS.some((statement) =>
        statement.includes("add column if not exists terms_accepted_at timestamptz"),
      ),
    ).toBe(true);
    expect(
      SCHEMA_STATEMENTS.some((statement) =>
        statement.includes("add column if not exists terms_version text"),
      ),
    ).toBe(true);
  });

  test("the users table gains the Pro flag with a false default", () => {
    expect(
      SCHEMA_STATEMENTS.some(
        (statement) =>
          statement.includes("add column if not exists is_pro") && statement.includes("default false"),
      ),
    ).toBe(true);
  });

  test("reruns for a different database handle and retries after a failure", async () => {
    const first = fake;
    await ensureSchema(first.sql);

    const second = new FakeDb();
    await ensureSchema(second.sql);
    expect(second.statements.filter(isDdl)).toHaveLength(SCHEMA_STATEMENTS.length);

    const flaky = new FakeDb();
    flaky.failOn = /create table if not exists users/;
    await expect(ensureSchema(flaky.sql)).rejects.toThrow();
    flaky.failOn = null;
    await ensureSchema(flaky.sql); // retried, not stuck on the rejected promise
    expect(flaky.statements.filter((s) => s.startsWith("create table"))).toHaveLength(
      SCHEMA_STATEMENTS.filter((s) => s.startsWith("create table")).length + 1,
    );
  });
});

describe("email normalisation", () => {
  test("trims and lowercases", () => {
    expect(normalizeEmail("  Ada@Example.COM ")).toBe("ada@example.com");
    expect(normalizeEmail(undefined)).toBe("");
    expect(normalizeEmail(42)).toBe("");
  });
});

describe("pro allowance", () => {
  const proUser = (): PublicUser => ({
    id: "00000000-0000-4000-8000-0000000000aa",
    email: "pro@example.com",
    isPro: true,
    createdAt: new Date(ISO_NOW).toISOString(),
  });
  const freeUser = (): PublicUser => ({ ...proUser(), isPro: false, email: "free@example.com" });

  test("a pro account may generate well past the free credit", async () => {
    seedGenerations(fake, proUser().id, 20, ISO_NOW);
    const allowance = await resolveGenerationAllowance({ db: fake.sql, user: proUser(), now: ISO_NOW });
    expect(allowance.allowed).toBe(true);
    if (!allowance.allowed || allowance.mode !== "account") return;
    expect(allowance.used).toBe(20);
    expect(allowance.cap).toBe(100);
  });

  test("the pro abuse guard refuses at 100 with the real reset time", async () => {
    seedGenerations(fake, proUser().id, 100, ISO_NOW);
    const refusal = await resolveGenerationAllowance({ db: fake.sql, user: proUser(), now: ISO_NOW });
    expect(refusal.allowed).toBe(false);
    if (refusal.allowed) return;
    expect(refusal.message).toContain("100");
    expect(refusal.hoursUntilReset).toBe(12);
    expect(refusal.message).toContain("resets in");
  });

  test("a free account is refused once it has one successful generation", async () => {
    seedGenerations(fake, freeUser().id, 1, ISO_NOW);
    const refusal = await resolveGenerationAllowance({ db: fake.sql, user: freeUser(), now: ISO_NOW });
    expect(refusal.allowed).toBe(false);
    if (refusal.allowed) return;
    expect(refusal.cap).toBe(1);
    expect(refusal.message).toContain("one free generation");
  });
});
