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
// Serves dist/client + dist/server on the same pinned 0.0.0.0:3000 as serve.ts
// (last start wins, per the takeover logic there). Run `bun run build` first.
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

const { startServer } = await import("./serve.ts");
await startServer();
