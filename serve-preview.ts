// Preview server for the built site — the same Bun wrapper as serve.ts,
// entered only through the preview startup guard:
//
//   bun run preview
//
// The platform injects the owner's secrets into every environment, and the app
// reads `DATABASE_URL` only (src/db.ts), so a preview started the way
// production starts runs against the production database — which is exactly
// how the preview previously reached production. This entrypoint therefore
// refuses (exit 1, nothing imported, no port opened) unless
// `PREVIEW_DATABASE_URL` is set and provably points at a different host +
// database than the production `DATABASE_URL` (src/lib/preview/guard.ts). When
// the guard passes, `DATABASE_URL` is set from `PREVIEW_DATABASE_URL` before
// any server code loads; db.ts reads it lazily per query.
//
// Serves dist/client + dist/server on its own port (default 0.0.0.0:3100,
// PREVIEW_PORT overrides) — never the pinned 0.0.0.0:3000 the published site
// binds. Run `bun run build` first.
import { evaluatePreviewDatabase } from "./src/lib/preview/guard";

const decision = evaluatePreviewDatabase({
  previewUrl: process.env.PREVIEW_DATABASE_URL,
  productionUrl: process.env.DATABASE_URL,
});

// process.exit BEFORE the server module is imported: a refusal opens no port.
if (!decision.ok) {
  console.error(`[copyshelf-preview] refusing to start: ${decision.reason}`);
  process.exit(1);
}
if (decision.warning) console.warn(`[copyshelf-preview] ${decision.warning}`);

process.env.DATABASE_URL = decision.databaseUrl;

// The preview binds its OWN port, never the pinned 3000 serve.ts uses for the
// published site — a preview server must never take over (or wait on) the
// published site's listener. PREVIEW_PORT overrides the 3100 default for a run;
// an invalid value refuses to start rather than silently falling back.
const previewPort = Number(process.env.PREVIEW_PORT ?? 3100);
if (!Number.isInteger(previewPort) || previewPort < 1 || previewPort > 65535) {
  console.error(`[copyshelf-preview] refusing to start: PREVIEW_PORT is not a valid port number.`);
  process.exit(1);
}

const { startServer } = await import("./serve.ts");
await startServer({ port: previewPort });
