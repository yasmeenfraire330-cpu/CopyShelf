import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { TONES } from "~/lib/tones";

/**
 * Client-bundle guard (perf/strip-neon-client regression test).
 *
 * The Neon Postgres driver (`@neondatabase/serverless`, pulled in through
 * `~/db`) must never be statically reachable from the client bundle. The one
 * dynamic import inside `~/lib/accounts/db.ts` is the only legitimate
 * reference: it runs exclusively inside server-function handlers, which the
 * client build strips, so the driver never enters a browser chunk.
 *
 * These assertions check the source-level invariant that determines the
 * client import graph. If one fails, the ~150 KB database driver is shipping
 * to every visitor again — see PR perf/strip-neon-client for the measured
 * before/after numbers.
 */

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walk(full, files);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

describe("client bundle guard: no static database driver in the browser graph", () => {
  test("~/lib/tones is client-safe: no server-only imports", () => {
    const src = readFileSync("src/lib/tones.ts", "utf8");
    expect(src).not.toMatch(/from\s+"~\/db"/);
    expect(src).not.toMatch(/from\s+"~\/lib\/accounts\//);
    expect(src).not.toMatch(/createServerFn/);
  });

  test("~/lib/accounts/db.ts reaches the driver only through a dynamic import", () => {
    const src = readFileSync("src/lib/accounts/db.ts", "utf8");
    expect(src).toMatch(/await import\("~\/db"\)/);
    // A static edge here is what shipped Neon to every browser before the fix.
    expect(src).not.toMatch(/from\s+"~\/db"/);
  });

  test("no module in src statically imports the database helper ~/db", () => {
    const offenders: string[] = [];
    for (const file of walk("src")) {
      const src = readFileSync(file, "utf8");
      if (/from\s+"~\/db"/.test(src)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("client routes import TONES from the client-safe module, not the server graph", () => {
    for (const route of ["src/routes/history.tsx", "src/components/Generator.tsx"]) {
      const src = readFileSync(route, "utf8");
      // TONES must never come from ~/lib/generator (whose import graph pulls
      // accounts/server and the database adapter).
      expect(src).not.toMatch(/import\s+\{[^}]*TONES[^}]*\}\s+from\s+"~\/lib\/generator"/);
    }
  });

  test("the client-safe tone list stays complete (4 tones, stable ids)", () => {
    expect(TONES.map((tone) => tone.id).sort()).toEqual([
      "confident",
      "friendly",
      "playful",
      "technical",
    ]);
    for (const tone of TONES) {
      expect(tone.label.length).toBeGreaterThan(0);
      expect(tone.hint.length).toBeGreaterThan(0);
    }
  });
});
