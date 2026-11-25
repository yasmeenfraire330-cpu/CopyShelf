/**
 * Preview startup guard (2026-11-25).
 *
 * The app reads `DATABASE_URL` only (src/db.ts), and the platform injects the
 * owner's secrets into every environment — so a preview server started the way
 * production starts would silently run against the production database (that is
 * exactly how the preview previously reached production). The preview
 * entrypoints therefore refuse to start unless `PREVIEW_DATABASE_URL` is set
 * AND provably points at a different host + database than the production
 * `DATABASE_URL`.
 *
 * The comparison is on host + port + database name only — never on the whole
 * string: a different password or query string does not make a different
 * database, and a matching suffix does not make the same one.
 *
 * Everything here is pure: no database is contacted, no port is opened. The
 * refusals never quote the connection strings back — not even their host.
 */

export type DatabaseIdentity = {
  host: string;
  port: string;
  database: string;
};

export type PreviewGuardInput = {
  /** Value of `PREVIEW_DATABASE_URL` — the database the preview should use. */
  previewUrl?: string;
  /** Value of `DATABASE_URL` — the production reference to stay away from. */
  productionUrl?: string;
};

export type PreviewGuardResult =
  | { ok: true; databaseUrl: string; warning?: string }
  | { ok: false; reason: string };

/** Postgres (and Neon) default port when the URL carries none. */
const DEFAULT_POSTGRES_PORT = "5432";

/**
 * Parse a `postgres://` or `postgresql://` connection URL into the identity
 * that names a database: host, port, database name. Returns null for anything
 * that is not a valid URL of that scheme — callers treat null as "cannot prove
 * where this points" and refuse (fail closed).
 */
export function parseDatabaseUrl(raw: string): DatabaseIdentity | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "postgres" && scheme !== "postgresql") return null;
  if (!url.hostname) return null;
  return {
    host: url.hostname.toLowerCase(),
    port: url.port || DEFAULT_POSTGRES_PORT,
    // For non-special schemes the pathname is "/db" when a database is given
    // and "" when it is not. Normalize both to a bare database name.
    database: url.pathname.replace(/^\//, "").replace(/\/+$/, ""),
  };
}

const sameDatabase = (a: DatabaseIdentity, b: DatabaseIdentity): boolean =>
  a.host === b.host && a.port === b.port && a.database === b.database;

/**
 * Decide whether the preview may start. Refuses when `PREVIEW_DATABASE_URL` is
 * missing/blank, unparseable, or resolves to the same host + port + database as
 * the production `DATABASE_URL`; also refuses when a production reference is
 * present but unparseable (the guard cannot prove the preview is elsewhere, so
 * it fails closed). When no production reference exists at all there is nothing
 * to collide with and the preview may run — with a warning, since the
 * host+database check could not run.
 *
 * On success `databaseUrl` is the value the caller must install as
 * `DATABASE_URL` before loading any application code.
 */
export function evaluatePreviewDatabase(input: PreviewGuardInput): PreviewGuardResult {
  const previewRaw = input.previewUrl?.trim() ?? "";
  if (!previewRaw) {
    return {
      ok: false,
      reason:
        "PREVIEW_DATABASE_URL is not set — the preview server refuses to start without its own database, so it can never fall back to the production one.",
    };
  }
  const preview = parseDatabaseUrl(previewRaw);
  if (!preview) {
    return {
      ok: false,
      reason:
        "PREVIEW_DATABASE_URL is set but is not a valid postgres:// connection URL, so the guard cannot prove where it points. Fix the value; the preview will not start until then.",
    };
  }

  const productionRaw = input.productionUrl?.trim() ?? "";
  if (!productionRaw) {
    return {
      ok: true,
      databaseUrl: previewRaw,
      warning:
        "No production DATABASE_URL is present to compare against, so the host+database check was skipped. The preview runs with DATABASE_URL taken from PREVIEW_DATABASE_URL.",
    };
  }
  const production = parseDatabaseUrl(productionRaw);
  if (!production) {
    return {
      ok: false,
      reason:
        "DATABASE_URL is set but is not a valid postgres:// connection URL, so the guard cannot compare host and database against it. Refusing to start rather than risk the production database.",
    };
  }
  if (sameDatabase(preview, production)) {
    return {
      ok: false,
      reason:
        "PREVIEW_DATABASE_URL resolves to the production host and database. The preview refuses to start against production; point PREVIEW_DATABASE_URL at the preview database.",
    };
  }
  return { ok: true, databaseUrl: previewRaw };
}
