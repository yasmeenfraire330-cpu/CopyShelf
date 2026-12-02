import type { RequestLogger } from "~/lib/request-log";
import type { Row, Sql } from "~/lib/accounts/types";
import type { CopyBlocks, GenerationInput } from "~/lib/tones";

/**
 * The free tier's one successful generation, enforced by the database.
 *
 * Owner rule (2026-11-25): a signed-in FREE account gets exactly one successful
 * generation, ever — not per day, not per visitor, not per device. Pro is
 * untouched (its 100/day abuse guard lives in `~/lib/accounts/quota`). The
 * limit is read from the database against the authenticated account, never
 * from a cookie or a visitor identity, so signing out, another browser and a
 * cleared cookie all land on the same used-up account.
 *
 * How it stays honest under concurrency — claim first, release on failure:
 *
 *   1. Before any model call, the account claims its credit with a single
 *      `insert ... on conflict (user_id) do nothing returning` — the primary
 *      key on `user_id` is the serialization point, so two requests in flight
 *      can never both take the one credit (no read-then-write anywhere).
 *   2. The claim is released (`delete`) when the generation does NOT ship — a
 *      model error, a timeout, or copy that failed the format/fact gates — so
 *      a failure never spends the credit. On success the claim is marked
 *      `spent` and the generation row is saved as usual; both records exist
 *      so an account is used up the moment a success happened.
 *   3. A claim left behind by a crashed process (held but neither released
 *      nor spent) is treated as stale after STALE_CLAIM_MS — far longer than
 *      the model call can legally run — and is reclaimed by the next attempt,
 *      so a crash can never eat the account's credit permanently.
 *
 * Every settle is conditional on the claim row's own id, so a stale claim
 * replaced by a newer one can never be released or spent by the request that
 * held the old one.
 */

/** The free allowance itself: one successful generation per account, ever. */
export const FREE_GENERATION_CAP = 1;

/**
 * A claim older than this is an orphan from a crashed process, not an
 * in-flight request: the model call it was taken for cannot still be running
 * (the fetch timeout is 90 s, two attempts at most). Ten minutes is a safe
 * multiple of that worst case.
 */
export const STALE_CLAIM_MS = 10 * 60 * 1000;

/** Visitor-facing copy for an account whose one free generation is used. */
export const FREE_CREDIT_SPENT_MESSAGE =
  "You've used your one free generation. New Pro purchases are paused. You can still view your saved result in History.";

/** Visitor-facing copy while this account's generation is still running. */
export const FREE_CREDIT_BUSY_MESSAGE =
  "Your 1 free generation per account is being written right now — if it doesn't produce copy, try again in a few minutes.";

/**
 * Visitor-facing copy when a request's claim was reclaimed while its model
 * call was still running and the account's credit did NOT end up spent (the
 * newer request that reclaimed it failed). When the credit did end up spent,
 * the caller reports the spent message instead — `inspectFreeCredit` decides.
 */
export const FREE_CREDIT_RECLAIMED_MESSAGE =
  "This request took too long and lost its claim on your 1 free generation per account — nothing was generated here. Please try again in a moment.";

/** Visitor-facing copy for a signed-out visitor who tried to generate. */
export const SIGNIN_REQUIRED_MESSAGE =
  "Sign in or create a free account to generate copy — 1 free generation per account.";

export type FreeCreditClaim = {
  /** The claim row's own id — every settle is conditional on exactly this row. */
  id: string;
  userId: string;
  /** When the claim was taken (informational; the id is what settles match on). */
  claimedAt: string;
};

export type FreeCreditState =
  | {
      credit: "available";
      /** Set when an orphaned stale claim can be reclaimed (its row id). */
      staleClaimId?: string;
      staleClaimedAt?: string;
    }
  | { credit: "spent"; message: string }
  | { credit: "busy"; message: string };

function claimAgeMs(value: unknown, now: number): number {
  return now - timestampMs(value, now);
}

/**
 * Read-only look at the account's credit: spent, busy (a generation is in
 * flight, or a fresh claim exists), or available (no claim, or only an
 * orphaned stale one). A successful generation row is definitive — the
 * `generations` table only ever holds successes, so any row means the credit
 * was spent. This is what makes accounts created before this change show as
 * used up with no backfill: their existing success rows are the record.
 */
export async function inspectFreeCredit(
  db: Sql,
  userId: string,
  now: number = Date.now(),
): Promise<FreeCreditState> {
  const countRows = await db<Row>`
    select count(*)::int as used from generations
    where user_id = ${userId}
  `;
  if (Number(countRows[0]?.used ?? 0) >= FREE_GENERATION_CAP) {
    return { credit: "spent", message: FREE_CREDIT_SPENT_MESSAGE };
  }

  const claimRows = await db<Row>`
    select id, state, claimed_at from free_generation_claims
    where user_id = ${userId}
  `;
  const claim = claimRows[0];
  if (!claim) return { credit: "available" };
  if (claim.state === "spent") {
    return { credit: "spent", message: FREE_CREDIT_SPENT_MESSAGE };
  }
  if (claimAgeMs(claim.claimed_at, now) > STALE_CLAIM_MS) {
    return {
      credit: "available",
      staleClaimId: String(claim.id),
      staleClaimedAt: toClaimedAt(claim.claimed_at),
    };
  }
  return { credit: "busy", message: FREE_CREDIT_BUSY_MESSAGE };
}

/** A timestamp column as milliseconds, whatever shape the driver returned. */
function timestampMs(value: unknown, fallback: number): number {
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? fallback : parsed;
}

/** A timestamp column as the ISO string the claim record carries. */
function toClaimedAt(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Take the account's one credit atomically, or say why it cannot be taken.
 * The single conditional insert is the whole concurrency story: the database
 * refuses the second claim, always.
 */
export async function claimFreeGeneration(
  db: Sql,
  userId: string,
  now: number = Date.now(),
): Promise<{ claimed: true; claim: FreeCreditClaim } | { claimed: false; reason: "spent" | "busy"; message: string }> {
  // A success row is the definitive spend record (the `generations` table only
  // holds successes), so an account with one — including every account created
  // before this rule, with no backfill — is used up before any claim attempt.
  // The read is only a pre-filter: the conditional insert below remains the
  // serialization point for two concurrent fresh requests.
  const priorRows = await db<Row>`
    select count(*)::int as used from generations
    where user_id = ${userId}
  `;
  if (Number(priorRows[0]?.used ?? 0) >= FREE_GENERATION_CAP) {
    return { claimed: false, reason: "spent", message: FREE_CREDIT_SPENT_MESSAGE };
  }

  const claim = await insertClaim(db, userId);
  if (claim) return { claimed: true, claim };

  // The insert was refused: spent, in-flight, or a stale orphan to reclaim.
  const state = await inspectFreeCredit(db, userId, now);
  if (state.credit === "spent") {
    return { claimed: false, reason: "spent", message: state.message };
  }
  if (state.credit === "busy") {
    return { claimed: false, reason: "busy", message: state.message };
  }
  if (state.staleClaimId === undefined) {
    // Available with no stale row is a race that lost twice; treat as busy.
    return { claimed: false, reason: "busy", message: FREE_CREDIT_BUSY_MESSAGE };
  }

  // Reclaim the orphan by its row id — a claim another request re-took
  // meanwhile has a different id and is never deleted.
  await db<Row>`
    delete from free_generation_claims
    where id = ${state.staleClaimId}
  `;
  const retried = await insertClaim(db, userId);
  if (retried) return { claimed: true, claim: retried };
  return { claimed: false, reason: "busy", message: FREE_CREDIT_BUSY_MESSAGE };
}

/** One conditional insert — wins exactly once per account, ever. */
async function insertClaim(db: Sql, userId: string): Promise<FreeCreditClaim | null> {
  const rows = await db<Row>`
    insert into free_generation_claims (user_id)
    values (${userId})
    on conflict (user_id) do nothing
    returning id, user_id, claimed_at
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    claimedAt: toClaimedAt(row.claimed_at),
  };
}

/**
 * Close out a claim this request holds. Success marks it spent (the copy was
 * delivered, whether or not the history save also succeeded); failure deletes
 * it so the credit is still there. Both are conditional on the claim row's own
 * id, so a late settle can never touch a claim the stale-reclaim handed to a
 * newer request — and unlike a timestamp comparison, an id matches exactly
 * however the driver renders timestamps.
 *
 * Returns whether the settle statement actually ran. `false` (a database
 * error) means the caller cannot know the claim's fate, so a failure settle
 * must never be reported as "the credit is still there" on that strength —
 * the caller reports the credit as unknown instead (fail closed).
 */
export async function settleFreeGeneration(
  db: Sql,
  claim: FreeCreditClaim,
  outcome: "success" | "failure",
  log?: RequestLogger,
): Promise<boolean> {
  try {
    if (outcome === "success") {
      await db<Row>`
        update free_generation_claims
        set state = 'spent', spent_at = ${new Date().toISOString()}
        where id = ${claim.id}
      `;
    } else {
      await db<Row>`
        delete from free_generation_claims
        where id = ${claim.id}
      `;
    }
    return true;
  } catch (error) {
    // Never turn a settle problem into a visitor-facing error: on failure the
    // claim surfaces as busy until the stale window reclaims it; on success
    // the saved generation row already records the spend.
    if (log) log.error("could not settle the free-generation claim", error);
    else console.error("[copyshelf] could not settle the free-generation claim", error);
    return false;
  }
}

/**
 * Spend the credit atomically — but only if THIS request still holds its
 * claim. The single conditional update (`where id = ? and state = 'claimed'`
 * `returning id`) is both the spend and the answer: a row comes back only
 * when the claim was still there to spend.
 *
 * This is the guard that closes the late-settlement race: a request whose
 * claim was reclaimed as stale while its model call ran loses here, so its
 * late success can never save a second generation row or double-spend the
 * account's one credit — the newer request that reclaimed the claim owns the
 * spend. A database error also reports "not held" (fail closed): the claim is
 * left for the stale window or the failure release, never silently spent.
 */
export async function spendClaimIfHeld(
  db: Sql,
  claim: FreeCreditClaim,
  log?: RequestLogger,
): Promise<boolean> {
  try {
    const rows = await db<Row>`
      update free_generation_claims
      set state = 'spent', spent_at = ${new Date().toISOString()}
      where id = ${claim.id} and state = 'claimed'
      returning id
    `;
    return rows.length > 0;
  } catch (error) {
    if (log) log.error("could not spend the free-generation claim", error);
    else console.error("[copyshelf] could not spend the free-generation claim", error);
    return false;
  }
}

/** What the one-statement spend-and-save reports to the endpoint. */
export type SpendAndSaveResult =
  | { held: true; id: string | null }
  | { held: false };

/**
 * Spend the credit AND save the result in ONE statement — the owner's merge
 * blocker for this PR (2026-11-25). Until now the endpoint spent the claim and
 * then saved the generation as a second statement: a process dying in that gap
 * left the claim `spent` with no `generations` row, so the customer lost their
 * one free credit and got nothing. One statement has no gap.
 *
 * The statement is its own transaction: the conditional spend (`where id = ?
 * and state = 'claimed' returning id`) and the generations insert — which
 * reads FROM the spend, so it runs only for the rows the spend returned —
 * commit both or neither. A claim reclaimed while the model ran matches zero
 * rows here: nothing is committed, no second result is saved, and the newer
 * claim is not touched. A failure anywhere is one statement's rollback, so the
 * credit is left exactly as it was — retryable.
 *
 * Fail closed on an error, like `spendClaimIfHeld`: the caller cannot know
 * whether a dropped connection committed, so a throw reports "not held" and
 * the endpoint's finally releases the claim; if the commit did land, the
 * `generations` row itself still marks the account spent (`inspectFreeCredit`
 * counts any row, so the customer is never charged their credit twice).
 */
export async function spendAndSaveGeneration(
  db: Sql,
  claim: FreeCreditClaim,
  userId: string,
  inputs: GenerationInput,
  outputs: CopyBlocks,
  log?: RequestLogger,
): Promise<SpendAndSaveResult> {
  try {
    const rows = await db<Row>`
      with spend as (
        update free_generation_claims
        set state = 'spent', spent_at = ${new Date().toISOString()}
        where id = ${claim.id} and state = 'claimed'
        returning id
      )
      insert into generations (user_id, inputs, outputs)
      select ${userId}, ${JSON.stringify(inputs)}::jsonb, ${JSON.stringify(outputs)}::jsonb
      from spend
      returning id
    `;
    const id = rows[0]?.id;
    // An empty result is the not-held answer (the spend matched no rows), not
    // an error — only a returned row means this request spent and saved.
    return rows.length > 0
      ? { held: true, id: id === undefined ? null : String(id) }
      : { held: false };
  } catch (error) {
    if (log) log.error("could not spend the free credit and save the generation", error);
    else console.error(
      "[copyshelf] could not spend the free credit and save the generation",
      error,
    );
    return { held: false };
  }
}
