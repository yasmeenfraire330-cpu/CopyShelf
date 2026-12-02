// Production server for the built site. The TanStack Start build emits a portable
// fetch handler (dist/server/server.js) plus static client assets (dist/client);
// this wraps them in a Bun server on port 3000 — static files first, SSR for the
// rest. Run `bun run build` before starting. Restart it with `bun run publish`.
//
// Starting a new instance supersedes the old one: it frees the port no matter
// which user owns the current server (provisioning starts it as `engine`; a team
// member's `bun run publish` runs as their own user), so publish never collides
// with an already-running server. Every sandbox user has passwordless sudo, so
// the takeover works across user boundaries.
import { STRIPE_WEBHOOK_PATH, handleStripeWebhookRequest, plainResponse } from "./src/lib/accounts/stripe-webhook";
import { withSecurityHeaders } from "./src/lib/security-headers";

// Pinned, NOT read from the environment. The published preview URL
// (<label>.<PUBLIC_SITE_DOMAIN>) is reverse-proxied to 0.0.0.0:3000 inside the
// sandbox, so the default site MUST bind there. Bun auto-loads .env files, so
// honouring process.env.PORT/HOST would let a stray env var or a .env in the site
// dir silently move the site off :3000 (or onto loopback) and break the public URL.
const PORT = 3000;
const HOST = "0.0.0.0";
// The port the running server actually binds. startServer() sets it before
// binding; the default stays the pinned 3000, and only an explicit in-code
// argument (the preview entrypoint) may move it — never an env var.
let activePort = PORT;
/**
 * Seconds a connection may go without bytes in either direction before Bun closes
 * it. Bun's default is 10, and it counts a request whose handler is still running
 * but has written nothing yet — so a server function waiting on an AI provider for
 * 12s dies mid-flight and the platform gateway hands the visitor an empty 502.
 * 255 is the maximum Bun accepts; handlers that regularly run long should still
 * write bytes early (stream) or split into start-then-poll.
 */
const IDLE_TIMEOUT = 255;
const CLIENT_DIR = `${import.meta.dir}/dist/client`;

/**
 * The built SSR handler (dist/server/server.js) exists only after `vite build`.
 * Imported lazily and cached: the webhook dispatch below must be importable — and
 * testable — before a build exists (the BUG-1 regression tests run against the
 * sources), and the webhook path never touches this module. In production the
 * first page request pays a one-off module load; afterwards the import cache
 * makes it free.
 */
type SsrHandler = { fetch: (r: Request) => Response | Promise<Response> };
let ssrHandler: SsrHandler | undefined;
const getSsrHandler = async (): Promise<SsrHandler> => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the built server entry default-exports a Bun fetch handler, and the dist import is untyped.
  ssrHandler ??= (await import("./dist/server/server.js")).default as SsrHandler;
  return ssrHandler;
};

// Free PORT regardless of which user owns the current listener. lsof runs under
// sudo so it can see (and the kill can signal) a process owned by another user;
// the loop waits for the socket to actually release before we bind.
const freePort =
  `for _ in $(seq 1 25); do ` +
  `pids=$(lsof -t -iTCP:${String(activePort)} -sTCP:LISTEN 2>/dev/null || true); ` +
  `if [ -z "$pids" ]; then exit 0; fi; ` +
  `kill $pids 2>/dev/null || true; sleep 0.2; ` +
  `done`;

// Every response this server returns — webhook, static asset, SSR page —
// leaves through withSecurityHeaders (audit B1): the app's serving layer is the
// one place that can stamp the whole surface.
const secure = (response: Response): Response => withSecurityHeaders(response);

/**
 * The full fetch dispatch, exported so the BUG-1 regression tests can bind it on
 * an ephemeral port and drive real HTTP requests through the exact serving code
 * production runs.
 */
export const handleRequest = async (req: Request): Promise<Response> => {
  const { pathname } = new URL(req.url);
  // Stripe's webhook is raw HTTP, outside the app: signature verification
  // needs exactly the bytes Stripe signed, and this TanStack Start build
  // has no file-based API routes. Logic lives in src/lib/accounts/stripe-webhook.ts.
  if (pathname === STRIPE_WEBHOOK_PATH) {
    if (req.method === "POST") {
      // Await BEFORE wrapping: a bare handler promise handed to secure() reads
      // as a Response with undefined .headers/.status — an empty 200 goes to
      // Stripe while the real handler keeps running detached, and when the
      // request stream is then torn down its aborted body read rejects
      // UNHANDLED and Bun exits, killing every route (pre-deployment report
      // 2026-11-14 §4, BUG-1). Awaiting restores the handler's own per-outcome
      // responses (400 signature failure, 200 applied, 500 apply failure) and
      // makes any unexpected rejection survivable: log it, answer 500, keep
      // serving.
      try {
        return secure(await handleStripeWebhookRequest(req));
      } catch (error) {
        console.error("[copyshelf] Stripe webhook handler failed unexpectedly:", error);
        return secure(plainResponse(500, "Webhook processing error."));
      }
    }
    return secure(new Response("Method not allowed", { status: 405 }));
  }
  if (pathname !== "/") {
    const file = Bun.file(CLIENT_DIR + pathname);
    if (await file.exists()) return secure(new Response(file));
  }
  const response = await (await getSsrHandler()).fetch(req);
  return secure(response);
};

// Free the port, then bind. Bun.serve throws EADDRINUSE synchronously when another
// publish grabbed the port in the gap between freeing and binding.
const takeOverPort = async (): Promise<void> => {
  await Bun.$`sudo sh -c ${freePort}`.quiet().nothrow();
  Bun.serve({
    port: activePort,
    hostname: HOST,
    idleTimeout: IDLE_TIMEOUT,
    fetch: handleRequest,
  });
};

const MAX_BIND_ATTEMPTS = 10;
const BIND_RETRY_MS = 200;

// Re-free and retry a raced bind (last publish wins); without this a raced publish
// would die while the shell already reported success.
const bindRetryingRace = async (): Promise<void> => {
  for (let attempt = 1; attempt < MAX_BIND_ATTEMPTS; attempt++) {
    try {
      return await takeOverPort();
    } catch {
      await Bun.sleep(BIND_RETRY_MS);
    }
  }
  // The last attempt is not retried, so whatever it throws is the process's.
  await takeOverPort();
};

// Start the server. Exported so the preview entrypoint (serve-preview.ts) can
// run the exact same serving code after its startup guard passes; serve.ts
// itself still binds only when it IS the entry point (`bun run start` /
// publish) — the BUG-1 regression tests import the dispatch above, and a
// top-level bind would let a test run take over port 3000 from the real server.
// `options.port` is an explicit in-code override (default: the pinned 3000);
// the preview passes its own port so a preview server can never take over the
// published site's listener.
export const startServer = async (options?: { port?: number }): Promise<void> => {
  activePort = options?.port ?? PORT;
  await bindRetryingRace();
  console.log(`team-site serving on http://${HOST}:${String(activePort)}`);
};

if (import.meta.main) {
  await startServer();
}
