import { describe, expect, test } from "bun:test";
import { evaluatePreviewDatabase, parseDatabaseUrl } from "../guard";

/**
 * Pure-decision tests for the preview startup guard: no database is contacted,
 * nothing listens, and no connection string is printed.
 *
 * The production reference below stands in for the real `DATABASE_URL`; the
 * interesting cases differ from it only in credentials or query string — which
 * must NOT count as a different database — and the correct case differs in
 * host and database name, which must.
 */
const PRODUCTION = "postgres://prod_user:secret@ep-prod.example.aws.neon.tech/prod_db?sslmode=require";
const PRODUCTION_DIFFERENT_CREDENTIALS =
  "postgres://other_user:other-secret@ep-prod.example.aws.neon.tech/prod_db?sslmode=disable";
const PREVIEW = "postgresql://preview_user:secret@ep-preview.example.aws.neon.tech/preview_db";

describe("parseDatabaseUrl", () => {
  test("extracts host, port and database, applying the postgres default port", () => {
    expect(parseDatabaseUrl(PRODUCTION)).toEqual({
      host: "ep-prod.example.aws.neon.tech",
      port: "5432",
      database: "prod_db",
    });
    expect(parseDatabaseUrl("postgres://u:p@host.example:6543/db")).toEqual({
      host: "host.example",
      port: "6543",
      database: "db",
    });
  });

  test("rejects non-postgres schemes, hostless values and unparseable strings", () => {
    expect(parseDatabaseUrl("mysql://u:p@host/db")).toBeNull();
    expect(parseDatabaseUrl("postgres:host-only-no-slashes")).toBeNull();
    expect(parseDatabaseUrl("not a url at all")).toBeNull();
    expect(parseDatabaseUrl("postgres:///db-without-host")).toBeNull();
  });
});

describe("evaluatePreviewDatabase", () => {
  test("refuses when PREVIEW_DATABASE_URL is missing or blank", () => {
    for (const previewUrl of [undefined, "", "   "]) {
      const decision = evaluatePreviewDatabase({ previewUrl, productionUrl: PRODUCTION });
      expect(decision.ok).toBe(false);
      if (!decision.ok) expect(decision.reason).toContain("PREVIEW_DATABASE_URL is not set");
    }
  });

  test("refuses when the preview resolves to the production host+database, even with different credentials", () => {
    const decision = evaluatePreviewDatabase({
      previewUrl: PRODUCTION_DIFFERENT_CREDENTIALS,
      productionUrl: PRODUCTION,
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.reason).toContain("production host and database");
      // The refusal never quotes a connection string back.
      expect(decision.reason).not.toContain("prod_user");
      expect(decision.reason).not.toContain("ep-prod");
    }
  });

  test("refuses on an exact-port match: bare host vs host:5432 is the same database", () => {
    const decision = evaluatePreviewDatabase({
      previewUrl: "postgres://u:p@ep-prod.example.aws.neon.tech:5432/prod_db",
      productionUrl: PRODUCTION,
    });
    expect(decision.ok).toBe(false);
  });

  test("allows a different host or database, and a different port on the same host", () => {
    expect(
      evaluatePreviewDatabase({ previewUrl: PREVIEW, productionUrl: PRODUCTION }).ok,
    ).toBe(true);
    expect(
      evaluatePreviewDatabase({
        previewUrl: "postgres://u:p@ep-prod.example.aws.neon.tech:6543/prod_db",
        productionUrl: PRODUCTION,
      }).ok,
    ).toBe(true);
    expect(
      evaluatePreviewDatabase({
        previewUrl: "postgres://u:p@ep-prod.example.aws.neon.tech/other_db",
        productionUrl: PRODUCTION,
      }).ok,
    ).toBe(true);
  });

  test("on success the caller installs DATABASE_URL from PREVIEW_DATABASE_URL", () => {
    const decision = evaluatePreviewDatabase({ previewUrl: PREVIEW, productionUrl: PRODUCTION });
    expect(decision).toEqual({ ok: true, databaseUrl: PREVIEW });
  });

  test("refuses an unparseable preview value — it cannot be proven to point away from production", () => {
    const decision = evaluatePreviewDatabase({ previewUrl: "not-a-postgres-url", productionUrl: PRODUCTION });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toContain("not a valid postgres://");
  });

  test("fails closed when the production reference is present but unparseable", () => {
    const decision = evaluatePreviewDatabase({
      previewUrl: PREVIEW,
      productionUrl: "garbage-from-the-owner",
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.reason).toContain("cannot compare host and database");
  });

  test("allows startup when no production reference exists, with a warning that the check was skipped", () => {
    const decision = evaluatePreviewDatabase({ previewUrl: PREVIEW });
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.databaseUrl).toBe(PREVIEW);
      expect(decision.warning).toContain("host+database check was skipped");
    }
  });
});
