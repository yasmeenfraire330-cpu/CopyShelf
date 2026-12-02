import { beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import {
  FREE_CREDIT_BUSY_MESSAGE,
  FREE_CREDIT_RECLAIMED_MESSAGE,
  FREE_CREDIT_SPENT_MESSAGE,
  FREE_GENERATION_CAP,
  STALE_CLAIM_MS,
  claimFreeGeneration,
  inspectFreeCredit,
  settleFreeGeneration,
  spendAndSaveGeneration,
  spendClaimIfHeld,
  type FreeCreditClaim,
} from "../free-credit";
import { resolveGenerationAllowance, usageForSession } from "../quota";
import { listGenerations, saveGeneration } from "../save";
import { resetSchemaCache } from "../schema";
import { signUpUser } from "../users";
import type { CopyBlocks, GenerationInput } from "~/lib/tones";
import type { PublicUser } from "../types";

/**
 * The owner's rule of 2026-11-25: a signed-in FREE account gets exactly ONE
 * successful generation, ever — enforced server-side, atomically, and never
 * spent by a failed attempt. These are the five tests the owner named, run
 * against FakeDb (no database server, no model, no network):
 *
 *   1. first use — one generation succeeds, the second is refused;
 *   2. failed generation, then retry — the credit is still there;
 *   3. second attempt after success — refused server-side;
 *   4. concurrent requests — exactly one generation, one refusal, one row;
 *   5. existing account with a prior success — used up on first visit.
 */

const PASSWORD = "Sunflower-Passw0rd!";

let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
  resetSchemaCache();
});

let emailCounter = 0;
async function freshFreeAccount(): Promise<PublicUser> {
  emailCounter += 1;
  const result = await signUpUser(fake.sql, { acceptedTerms: true,
    email: `free-${String(emailCounter)}@example.com`,
    password: PASSWORD,
  });
  if (!result.ok) throw new Error("sign-up failed in test setup");
  return result.user;
}

const SAMPLE_INPUT: GenerationInput = {
  productName: "Stoneware Coffee Mug",
  category: "Kitchen",
  rawNotes: "Hand-thrown 350ml stoneware mug, speckled glaze, dishwasher safe.",
  targetCustomer: "Home coffee drinkers",
  tone: "confident",
  includeWords: "hand-thrown",
};

const SAMPLE_OUTPUTS: CopyBlocks = {
  title: "A stoneware mug for slow mornings",
  bullets: ["a", "b", "c", "d", "e"],
  description: "A description.",
  metaDescription: "A meta description.",
};

/** The database record a real successful generation leaves behind. */
async function recordSuccess(user: PublicUser, claim: FreeCreditClaim): Promise<void> {
  const outcome = await saveGeneration(fake.sql, user.id, SAMPLE_INPUT, SAMPLE_OUTPUTS);
  expect(outcome.saved).toBe(true);
  await settleFreeGeneration(fake.sql, claim, "success");
}

describe("1 — first use: one generation succeeds, the second is refused", () => {
  test("a fresh account claims its credit, generates, and is then used up", async () => {
    const user = await freshFreeAccount();

    const first = await claimFreeGeneration(fake.sql, user.id);
    expect(first.claimed).toBe(true);

    // The generation succeeds: one row saved, the claim marked spent.
    if (!first.claimed) return;
    await recordSuccess(user, first.claim);
    expect(fake.generations).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");

    // The second attempt is refused server-side, with honest copy.
    const second = await claimFreeGeneration(fake.sql, user.id);
    expect(second.claimed).toBe(false);
    if (second.claimed) return;
    expect(second.reason).toBe("spent");
    expect(second.message).toBe(FREE_CREDIT_SPENT_MESSAGE);
    expect(second.message).toContain("one free generation");

    // And the read-only gate the endpoint checks first says the same thing.
    const allowance = await resolveGenerationAllowance({ db: fake.sql, user });
    expect(allowance.allowed).toBe(false);
    if (allowance.allowed) return;
    expect(allowance.reason).toBe("free_credit_spent");
    expect(allowance.used).toBe(1);
    expect(allowance.cap).toBe(FREE_GENERATION_CAP);
    expect(allowance.message).toContain("one free generation");
    // Still exactly one generation row — the refusal wrote nothing.
    expect(fake.generations).toHaveLength(1);
  });
});

describe("2 — failed generation, then retry: the credit is still there", () => {
  test("a model failure releases the claim and the retry succeeds", async () => {
    const user = await freshFreeAccount();

    const first = await claimFreeGeneration(fake.sql, user.id);
    expect(first.claimed).toBe(true);
    if (!first.claimed) return;

    // The model call fails (error, timeout, or rejected output): nothing is
    // saved, and the claim is released instead of marked spent.
    await settleFreeGeneration(fake.sql, first.claim, "failure");
    expect(fake.generations).toHaveLength(0);
    expect(fake.freeGenerationClaims).toHaveLength(0);

    // The retry claims again and succeeds.
    const retry = await claimFreeGeneration(fake.sql, user.id);
    expect(retry.claimed).toBe(true);
    if (!retry.claimed) return;
    await recordSuccess(user, retry.claim);
    expect(fake.generations).toHaveLength(1);

    // Only now is the account used up.
    const spent = await inspectFreeCredit(fake.sql, user.id);
    expect(spent.credit).toBe("spent");
  });

  test("a rejected-output failure (never shipped) does not spend the credit either", async () => {
    const user = await freshFreeAccount();
    const first = await claimFreeGeneration(fake.sql, user.id);
    expect(first.claimed).toBe(true);
    if (!first.claimed) return;

    await settleFreeGeneration(fake.sql, first.claim, "failure");
    const state = await inspectFreeCredit(fake.sql, user.id);
    expect(state.credit).toBe("available");
  });
});

describe("3 — second attempt after success is refused with a valid session", () => {
  test("the refusal is the server's decision, not a UI state", async () => {
    const user = await freshFreeAccount();
    const first = await claimFreeGeneration(fake.sql, user.id);
    expect(first.claimed).toBe(true);
    if (!first.claimed) return;
    await recordSuccess(user, first.claim);

    // A second request on the SAME signed-in account: the claim is the
    // server-side gate — it refuses before any model call could run.
    const second = await claimFreeGeneration(fake.sql, user.id);
    expect(second).toEqual({
      claimed: false,
      reason: "spent",
      message: FREE_CREDIT_SPENT_MESSAGE,
    });
    expect(fake.generations).toHaveLength(1);

    // The usage counter reads 1 of 1 — the generator shows the used-up state.
    const snapshot = await usageForSession(fake.sql, user);
    expect(snapshot).toEqual({ signedIn: true, isPro: false, used: 1, cap: 1 });
  });
});

describe("4 — concurrent requests: exactly one generation, one refusal, one row", () => {
  test("two simultaneous claims on a fresh account: one wins, one is refused", async () => {
    const user = await freshFreeAccount();

    // Both requests claim at the same moment. The claim is a single
    // `insert ... on conflict (user_id) do nothing returning` — the database
    // itself refuses the second, with no read-then-write anywhere.
    const [a, b] = await Promise.all([
      claimFreeGeneration(fake.sql, user.id),
      claimFreeGeneration(fake.sql, user.id),
    ]);

    const winners = [a, b].filter((outcome) => outcome.claimed);
    const refusals = [a, b].filter((outcome) => !outcome.claimed);
    expect(winners).toHaveLength(1);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ claimed: false });

    // Exactly one generation runs and lands as one row.
    const winner = winners[0];
    if (!winner || !winner.claimed) return;
    await recordSuccess(user, winner.claim);
    expect(fake.generations).toHaveLength(1);
    expect(fake.generations[0]?.user_id).toBe(user.id);

    // The refusal was the honest spent/busy story, not a silent pass.
    const loser = refusals[0];
    if (!loser || loser.claimed) return;
    expect(["spent", "busy"]).toContain(loser.reason);
  });

  test("a lost claim is still available once the winner's attempt fails", async () => {
    const user = await freshFreeAccount();
    const [a, b] = await Promise.all([
      claimFreeGeneration(fake.sql, user.id),
      claimFreeGeneration(fake.sql, user.id),
    ]);
    if (!a.claimed) {
      // b won; release b's attempt as a failure and a must be able to claim.
      if (!b.claimed) throw new Error("neither claim won");
      await settleFreeGeneration(fake.sql, b.claim, "failure");
    } else if (b.claimed) {
      throw new Error("both claims won — the atomic gate failed");
    } else {
      await settleFreeGeneration(fake.sql, a.claim, "failure");
    }
    const retry = await claimFreeGeneration(fake.sql, user.id);
    expect(retry.claimed).toBe(true);
  });
});

describe("5 — existing account with a prior successful generation is used up", () => {
  test("no backfill: the existing generations row is the spend record", async () => {
    const user = await freshFreeAccount();
    // An account created before the change: one successful generation saved
    // by the old daily-cap code, no claim row anywhere.
    await saveGeneration(fake.sql, user.id, SAMPLE_INPUT, SAMPLE_OUTPUTS);
    expect(fake.freeGenerationClaims).toHaveLength(0);

    const firstVisit = await claimFreeGeneration(fake.sql, user.id);
    expect(firstVisit.claimed).toBe(false);
    if (firstVisit.claimed) return;
    expect(firstVisit.reason).toBe("spent");
    expect(firstVisit.message).toContain("one free generation");

    const state = await inspectFreeCredit(fake.sql, user.id);
    expect(state.credit).toBe("spent");
    // No new claim row was created for the used-up account.
    expect(fake.freeGenerationClaims).toHaveLength(0);
  });
});

describe("the gate's edges", () => {
  test("an in-flight claim refuses a parallel request as busy, not spent", async () => {
    const user = await freshFreeAccount();
    const first = await claimFreeGeneration(fake.sql, user.id);
    expect(first.claimed).toBe(true);

    // A second request while the first is still generating (fresh claim, no
    // success row yet): refused as busy — nothing is spent, so the message
    // must not claim otherwise.
    const parallel = await claimFreeGeneration(fake.sql, user.id);
    expect(parallel).toEqual({
      claimed: false,
      reason: "busy",
      message: FREE_CREDIT_BUSY_MESSAGE,
    });

    // And the read-only gate reports the same busy state with used: 0.
    const allowance = await resolveGenerationAllowance({ db: fake.sql, user });
    expect(allowance.allowed).toBe(false);
    if (allowance.allowed) return;
    expect(allowance.reason).toBe("free_credit_busy");
    expect(allowance.used).toBe(0);
  });

  test("a claim orphaned by a crashed process is reclaimed after the stale window", async () => {
    const user = await freshFreeAccount();
    const orphanId = "00000000-0000-4000-8000-dddddddd-000000000001";
    const orphanAt = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();
    fake.freeGenerationClaims.push({
      id: orphanId,
      user_id: user.id,
      state: "claimed",
      claimed_at: orphanAt,
      spent_at: null,
    });

    const claim = await claimFreeGeneration(fake.sql, user.id);
    expect(claim.claimed).toBe(true);
    // The orphan's row is gone and exactly one fresh claim exists.
    expect(fake.freeGenerationClaims).toHaveLength(1);
    if (!claim.claimed) return;
    expect(claim.claim.claimedAt).not.toBe(orphanAt);
    expect(claim.claim.id).not.toBe(orphanId);

    // A settle from the OLD request cannot release the NEW claim: every
    // settle is conditional on the claim row's own id.
    await settleFreeGeneration(
      fake.sql,
      { id: orphanId, userId: user.id, claimedAt: orphanAt },
      "failure",
    );
    expect(fake.freeGenerationClaims).toHaveLength(1);
  });

  test("a spent claim with no saved row is still used up (the save failed)", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");
    await settleFreeGeneration(fake.sql, claim.claim, "success");
    // The copy was delivered even though the history save failed, so the
    // spend stands with no generations row.
    const state = await inspectFreeCredit(fake.sql, user.id);
    expect(state.credit).toBe("spent");
  });

  test("a database failure at claim time is an error, never a silent pass", async () => {
    const user = await freshFreeAccount();
    fake.failOn = /free_generation_claims/;
    await expect(claimFreeGeneration(fake.sql, user.id)).rejects.toThrow();
  });
});

describe("the late-settlement race — a success arriving after its claim was reclaimed", () => {
  test("the held claim spends and reports it held", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");
    expect(await spendClaimIfHeld(fake.sql, claim.claim)).toBe(true);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");
    // Already spent: a second spend of the same claim reports not held.
    expect(await spendClaimIfHeld(fake.sql, claim.claim)).toBe(false);
  });

  test("the late success spends nothing and saves nothing — one generation stands", async () => {
    const user = await freshFreeAccount();

    // Request A claims the credit, then its model call keeps running while
    // the claim ages past the stale window.
    const a = await claimFreeGeneration(fake.sql, user.id);
    if (!a.claimed) throw new Error("request A must claim");
    const orphanRow = fake.freeGenerationClaims.find((row) => row.id === a.claim.id);
    if (!orphanRow) throw new Error("claim row missing");
    orphanRow.claimed_at = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();

    // Request B reclaims the orphan and completes the account's one
    // generation: one saved row, B's claim spent.
    const b = await claimFreeGeneration(fake.sql, user.id);
    if (!b.claimed) throw new Error("request B must reclaim the stale claim");
    expect(b.claim.id).not.toBe(a.claim.id);
    await recordSuccess(user, b.claim);
    expect(fake.generations).toHaveLength(1);

    // Request A's model call finally SUCCEEDS. The generator spends the
    // credit only if the claim is still held — it is not, so nothing more is
    // saved and the account shows exactly the one generation B completed.
    expect(await spendClaimIfHeld(fake.sql, a.claim)).toBe(false);
    expect(fake.generations).toHaveLength(1);
    expect(fake.generations[0]?.user_id).toBe(user.id);

    // The account is used up — by B's success, not by A's late arrival.
    const spent = await inspectFreeCredit(fake.sql, user.id);
    expect(spent.credit).toBe("spent");
    const again = await claimFreeGeneration(fake.sql, user.id);
    expect(again.claimed).toBe(false);
    if (!again.claimed) expect(again.reason).toBe("spent");
    expect(fake.generations).toHaveLength(1);
  });
});

/**
 * The owner's remaining claim-expiry cases (brief 2026-11-25): case 1 in BOTH
 * completion orders, and the two crash windows the brief names. Same rules as
 * the tests above — FakeDb, no database server, no model, no network — and
 * each test mirrors the endpoint's real statement order: spend first, then
 * save, then the settle in the handler's finally.
 */
describe("case 1 — A expires, B reclaims, both finish: each completion order", () => {
  /** Backdate A's claim so it reads as stale while A's model call still runs. */
  function agePastStale(claimId: string): void {
    const row = fake.freeGenerationClaims.find((candidate) => candidate.id === claimId);
    if (!row) throw new Error("claim row missing");
    row.claimed_at = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();
  }

  test("order A-then-B: A finishes first, saves nothing, and B's copy is the one result", async () => {
    const user = await freshFreeAccount();

    // A claims, then its claim ages past the stale window while it still runs.
    const a = await claimFreeGeneration(fake.sql, user.id);
    if (!a.claimed) throw new Error("request A must claim");
    agePastStale(a.claim.id);

    // B reclaims the orphan; its model call starts on a fresh claim row.
    const b = await claimFreeGeneration(fake.sql, user.id);
    if (!b.claimed) throw new Error("request B must reclaim the stale claim");
    expect(b.claim.id).not.toBe(a.claim.id);

    // A finishes FIRST. The late-settlement guard refuses: A's claim id is
    // gone, so A spends nothing, saves nothing, and its failure release
    // cannot touch B's row.
    expect(await spendClaimIfHeld(fake.sql, a.claim)).toBe(false);
    await settleFreeGeneration(fake.sql, a.claim, "failure");
    expect(fake.generations).toHaveLength(0);
    expect(fake.freeGenerationClaims).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.id).toBe(b.claim.id);
    expect(fake.freeGenerationClaims[0]?.state).toBe("claimed");

    // What A's user sees at this moment: the credit is not spent yet (B is
    // still running), so the handler's decision shows the reclaimed message —
    // no copy, and no claim that anything was generated.
    const stateForA = await inspectFreeCredit(fake.sql, user.id);
    expect(stateForA.credit).toBe("busy");
    const messageForA =
      stateForA.credit === "spent" ? stateForA.message : FREE_CREDIT_RECLAIMED_MESSAGE;
    expect(messageForA).toBe(FREE_CREDIT_RECLAIMED_MESSAGE);

    // B finishes second: its claim is still held, so B spends, saves and
    // delivers the account's one copy — the only successful result.
    expect(await spendClaimIfHeld(fake.sql, b.claim)).toBe(true);
    await saveGeneration(fake.sql, user.id, SAMPLE_INPUT, SAMPLE_OUTPUTS);
    await settleFreeGeneration(fake.sql, b.claim, "success");

    expect(fake.generations).toHaveLength(1);
    expect(fake.freeGenerationClaims).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");
    const state = await inspectFreeCredit(fake.sql, user.id);
    expect(state.credit).toBe("spent");
  });

  test("order B-then-A: B's copy stands, and A's late success reports the spent message", async () => {
    const user = await freshFreeAccount();

    const a = await claimFreeGeneration(fake.sql, user.id);
    if (!a.claimed) throw new Error("request A must claim");
    agePastStale(a.claim.id);

    const b = await claimFreeGeneration(fake.sql, user.id);
    if (!b.claimed) throw new Error("request B must reclaim the stale claim");

    // B finishes FIRST: spends, saves, delivers the one generation.
    expect(await spendClaimIfHeld(fake.sql, b.claim)).toBe(true);
    await saveGeneration(fake.sql, user.id, SAMPLE_INPUT, SAMPLE_OUTPUTS);
    await settleFreeGeneration(fake.sql, b.claim, "success");
    expect(fake.generations).toHaveLength(1);

    // A finishes LAST: the guard refuses, nothing more is saved, and the
    // account is used up by B's success — so A's user sees the spent message.
    expect(await spendClaimIfHeld(fake.sql, a.claim)).toBe(false);
    await settleFreeGeneration(fake.sql, a.claim, "failure");
    expect(fake.generations).toHaveLength(1);
    expect(fake.freeGenerationClaims).toHaveLength(1);

    const stateForA = await inspectFreeCredit(fake.sql, user.id);
    expect(stateForA.credit).toBe("spent");
    const messageForA =
      stateForA.credit === "spent" ? stateForA.message : FREE_CREDIT_RECLAIMED_MESSAGE;
    expect(messageForA).toBe(FREE_CREDIT_SPENT_MESSAGE);
  });
});

describe("case 3 — the generation row is written, then the process dies before the claim is marked spent", () => {
  test("the saved row alone makes the account used up — no later request gets a second credit", async () => {
    const user = await freshFreeAccount();

    // The success row lands, the process dies before any claim finalize:
    // the claim is left behind in 'claimed', spent_at null.
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");
    await saveGeneration(fake.sql, user.id, SAMPLE_INPUT, SAMPLE_OUTPUTS);
    expect(fake.generations).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.state).toBe("claimed");
    expect(fake.freeGenerationClaims[0]?.spent_at).toBeNull();

    // The next request is refused as spent by the saved row alone.
    const next = await claimFreeGeneration(fake.sql, user.id);
    expect(next).toEqual({
      claimed: false,
      reason: "spent",
      message: FREE_CREDIT_SPENT_MESSAGE,
    });

    // Even once the orphan claim ages past the stale window, the reclaim
    // never resurrects the credit: the saved row refuses first, and no
    // second generation is ever written.
    const orphanRow = fake.freeGenerationClaims[0];
    if (!orphanRow) throw new Error("claim row missing");
    orphanRow.claimed_at = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();
    const muchLater = await claimFreeGeneration(fake.sql, user.id);
    expect(muchLater.claimed).toBe(false);
    if (!muchLater.claimed) expect(muchLater.reason).toBe("spent");
    expect(fake.generations).toHaveLength(1);
    const state = await inspectFreeCredit(fake.sql, user.id);
    expect(state.credit).toBe("spent");
  });
});

describe("the old crash window — spend wins, then the process dies before the save — is closed", () => {
  test("a crash BEFORE the statement: the claim is untouched and the credit stays retryable", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");

    // The process dies before the one-statement spend-and-save runs (the
    // dropped-connection shape): the claim is left in 'claimed' and nothing
    // is saved — the endpoint's finally, or the stale window, releases it.
    expect(fake.freeGenerationClaims[0]?.state).toBe("claimed");
    expect(fake.generations).toHaveLength(0);

    // After the stale window a new request reclaims the orphan and generates:
    // the customer is never told the credit is used.
    const orphanRow = fake.freeGenerationClaims[0];
    if (!orphanRow) throw new Error("claim row missing");
    orphanRow.claimed_at = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();
    const retry = await claimFreeGeneration(fake.sql, user.id);
    expect(retry.claimed).toBe(true);
    if (!retry.claimed) throw new Error("retry must reclaim the orphan");
    const spent = await spendAndSaveGeneration(
      fake.sql,
      retry.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(spent.held).toBe(true);
    expect(fake.generations).toHaveLength(1);
  });

  test("a crash AFTER the statement: the spend and its saved result stand together", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw Error("fresh account must claim");

    // The one statement commits (claim spent AND the row saved), then the
    // process dies before responding. Both records exist — nothing to lose.
    const spent = await spendAndSaveGeneration(
      fake.sql,
      claim.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(spent.held).toBe(true);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");
    expect(fake.generations).toHaveLength(1);

    // The account is used up, and there IS something to show for it: the
    // saved row is what History lists for the account.
    const next = await claimFreeGeneration(fake.sql, user.id);
    expect(next.claimed).toBe(false);
    if (!next.claimed) expect(next.reason).toBe("spent");
    expect((await listGenerations(fake.sql, user.id)).length).toBe(1);
  });
});

describe("spendAndSaveGeneration — the one-statement spend-and-save (owner merge blocker 2026-11-25)", () => {
  test("a held claim commits the spend and the save together", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");

    const spent = await spendAndSaveGeneration(
      fake.sql,
      claim.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(spent.held).toBe(true);
    if (!spent.held) throw new Error("held claim must spend");
    expect(spent.id).toBe(fake.generations[0]?.id);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");
    expect(fake.generations).toHaveLength(1);

    // A second call for the same claim affects zero rows: the claim is
    // already spent, so the statement saves nothing and reports not held.
    const again = await spendAndSaveGeneration(
      fake.sql,
      claim.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(again.held).toBe(false);
    expect(fake.generations).toHaveLength(1);
  });

  test("a reclaimed claim affects zero rows and never touches the newer claim", async () => {
    const user = await freshFreeAccount();

    // A's claim ages past the stale window while its model call runs; B
    // reclaims and completes the account's one generation.
    const a = await claimFreeGeneration(fake.sql, user.id);
    if (!a.claimed) throw new Error("request A must claim");
    const orphanRow = fake.freeGenerationClaims.find((row) => row.id === a.claim.id);
    if (!orphanRow) throw new Error("claim row missing");
    orphanRow.claimed_at = new Date(Date.now() - (STALE_CLAIM_MS + 60_000)).toISOString();
    const b = await claimFreeGeneration(fake.sql, user.id);
    if (!b.claimed) throw new Error("request B must reclaim the stale claim");
    expect(b.claim.id).not.toBe(a.claim.id);
    const bSpent = await spendAndSaveGeneration(
      fake.sql,
      b.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(bSpent.held).toBe(true);
    expect(fake.generations).toHaveLength(1);

    // A's late success: the statement affects zero rows — no second result,
    // and B's newer claim is untouched (A's failure release matches nothing).
    const late = await spendAndSaveGeneration(
      fake.sql,
      a.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(late.held).toBe(false);
    expect(fake.generations).toHaveLength(1);
    expect(fake.generations[0]?.user_id).toBe(user.id);
    expect(fake.freeGenerationClaims).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.id).toBe(b.claim.id);
    expect(fake.freeGenerationClaims[0]?.state).toBe("spent");
    await settleFreeGeneration(fake.sql, a.claim, "failure");
    expect(fake.freeGenerationClaims).toHaveLength(1);
    expect(fake.freeGenerationClaims[0]?.id).toBe(b.claim.id);
  });

  test("a failed statement commits nothing and the credit stays retryable", async () => {
    const user = await freshFreeAccount();
    const claim = await claimFreeGeneration(fake.sql, user.id);
    if (!claim.claimed) throw new Error("fresh account must claim");

    // The statement itself fails before commit (simulated storage failure):
    // zero rows, and the claim is exactly as it was.
    fake.failOn = /with spend as \( update free_generation_claims/;
    const spent = await spendAndSaveGeneration(
      fake.sql,
      claim.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(spent.held).toBe(false);
    expect(fake.generations).toHaveLength(0);
    expect(fake.freeGenerationClaims[0]?.state).toBe("claimed");

    // The endpoint's finally releases the claim on the failure, and an
    // immediate retry generates successfully.
    fake.failOn = null;
    await settleFreeGeneration(fake.sql, claim.claim, "failure");
    expect(fake.freeGenerationClaims).toHaveLength(0);
    const retry = await claimFreeGeneration(fake.sql, user.id);
    expect(retry.claimed).toBe(true);
    if (!retry.claimed) throw new Error("retry must claim");
    const retrySpent = await spendAndSaveGeneration(
      fake.sql,
      retry.claim,
      user.id,
      SAMPLE_INPUT,
      SAMPLE_OUTPUTS,
    );
    expect(retrySpent.held).toBe(true);
    expect(fake.generations).toHaveLength(1);
  });
});
