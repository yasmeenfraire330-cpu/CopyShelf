import type { CopyBlocks, GenerationInput } from "~/lib/tones";
import type { RequestLogger } from "~/lib/request-log";
import type { Row, Sql } from "~/lib/accounts/types";
import { toIso } from "~/lib/accounts/types";

/**
 * Saved generations for signed-in accounts.
 *
 * Saving is best-effort by design: the merchant already has their copy on screen
 * when this runs, so a database problem must never turn a successful generation
 * into an error, lose the copy or block the response. Failures are logged on the
 * server and reported to the caller as `saved: false` — that flag is for logs,
 * not for a browser error state.
 *
 * Nothing is saved when generation fails: the caller only reaches this after a
 * validated success.
 */

export type SaveOutcome = { saved: true; id: string | null } | { saved: false };

export type GenerationInputs = GenerationInput;
export type GenerationOutputs = CopyBlocks;

export async function saveGeneration(
  db: Sql,
  userId: string,
  inputs: GenerationInputs,
  outputs: GenerationOutputs,
  log?: RequestLogger,
): Promise<SaveOutcome> {
  try {
    const rows = await db<Row>`
      insert into generations (user_id, inputs, outputs)
      values (
        ${userId},
        ${JSON.stringify(inputs)}::jsonb,
        ${JSON.stringify(outputs)}::jsonb
      )
      returning id
    `;
    const id = rows[0]?.id;
    return { saved: true, id: id === undefined ? null : String(id) };
  } catch (error) {
    // Server-side only. The merchant keeps their copy either way.
    if (log) log.error("could not save generation for signed-in user", error, { userId });
    else console.error("[copyshelf] could not save generation for signed-in user", error);
    return { saved: false };
  }
}

export type SavedGeneration = {
  id: string;
  inputs: GenerationInputs;
  outputs: GenerationOutputs;
  createdAt: string;
};

function parseJson<T>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  if (typeof value === "object") return value as T;
  return null;
}

/** Newest-first saved history for one account. Used by the (not yet built) history view. */
export async function listGenerations(
  db: Sql,
  userId: string,
  limit = 50,
): Promise<SavedGeneration[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
  const rows = await db<Row>`
    select id, inputs, outputs, created_at from generations
    where user_id = ${userId}
    order by created_at desc
    limit ${safeLimit}
  `;

  return rows.flatMap((row) => {
    const inputs = parseJson<GenerationInputs>(row.inputs);
    const outputs = parseJson<GenerationOutputs>(row.outputs);
    if (!inputs || !outputs) return [];
    return [
      {
        id: String(row.id),
        inputs,
        outputs,
        createdAt: toIso(row.created_at),
      },
    ];
  });
}
