import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import { resolveSessionUser } from "~/lib/accounts/server";
import { ensureSchema } from "~/lib/accounts/schema";
import { listGenerations, type SavedGeneration } from "~/lib/accounts/save";

/**
 * The saved-history endpoint: the signed-in account's own generations,
 * newest first — Pro and free alike (owner decision 2026-11-25, Variant B: a
 * free account may reopen the one result it generated).
 *
 * Lives apart from `server.ts` so the auth module keeps exactly the shape it
 * was verified with; this module owns the history read and its gating.
 *
 * The gating is real: an anonymous caller learns only which screen to show,
 * and the filter is always `user_id = session user` — the generations of one
 * account are never sent to a caller who may not see them, and no caller ever
 * sees another account's rows. Errors degrade to `unavailable` and never leak
 * database detail.
 */

/** What the saved-history view is told when it asks. */
export type SavedHistoryResult =
  | { ok: true; generations: SavedGeneration[] }
  | { ok: false; code: "signed_out" | "unavailable" };

export const listSavedGenerations = createServerFn({ method: "GET" }).handler(
  async (): Promise<SavedHistoryResult> => {
    if (!isDatabaseConfigured()) return { ok: false, code: "unavailable" };

    try {
      await ensureSchema(db);
      const user = await resolveSessionUser();
      if (!user) return { ok: false, code: "signed_out" };

      const generations = await listGenerations(db, user.id, 100);
      return { ok: true, generations };
    } catch (error) {
      console.error("[copyshelf] could not list saved generations", error);
      return { ok: false, code: "unavailable" };
    }
  },
);
