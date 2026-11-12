import { createServerFn } from "@tanstack/react-start";

import { db, isDatabaseConfigured } from "~/lib/accounts/db";
import { resolveSessionUser } from "~/lib/accounts/server";
import { ensureSchema } from "~/lib/accounts/schema";
import { listGenerations, type SavedGeneration } from "~/lib/accounts/save";

/**
 * The saved-history endpoint: the signed-in Pro account's generations, newest
 * first.
 *
 * Lives apart from `server.ts` so the auth module keeps exactly the shape it
 * was verified with; this module owns the history read and its gating.
 *
 * The gating is real: an anonymous caller and a signed-in non-Pro caller both
 * learn only which screen to show — the generations of one account are never
 * sent to a caller who may not see them. Errors degrade to `unavailable` and
 * never leak database detail.
 */

/** What the saved-history view is told when it asks. */
export type SavedHistoryResult =
  | { ok: true; generations: SavedGeneration[] }
  | { ok: false; code: "signed_out" | "pro_required" | "unavailable" };

export const listSavedGenerations = createServerFn({ method: "GET" }).handler(
  async (): Promise<SavedHistoryResult> => {
    if (!isDatabaseConfigured()) return { ok: false, code: "unavailable" };

    try {
      await ensureSchema(db);
      const user = await resolveSessionUser();
      if (!user) return { ok: false, code: "signed_out" };
      if (!user.isPro) return { ok: false, code: "pro_required" };

      const generations = await listGenerations(db, user.id, 100);
      return { ok: true, generations };
    } catch (error) {
      console.error("[copyshelf] could not list saved generations", error);
      return { ok: false, code: "unavailable" };
    }
  },
);
