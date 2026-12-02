/**
 * Security-transport regression tests — preserved from the 2026-11-25/27 audit.
 *
 * These are the 8 targeted security regression tests written for the security-patch
 * audit (`reviews/audit-2026-11-25/S-security-patch.md` §3.2), where they ran as
 * untracked scratch files. They are committed in this dot-directory on purpose:
 * they drive the REAL serving dispatch (`handleRequest` from `serve.ts`), so —
 * unlike the unit suite — they need a production build (`bun run build`, which
 * emits `dist/server/server.js` that the SSR paths import) and a reachable
 * DATABASE_URL. Kept out of the default `bun test` run; run explicitly:
 *
 *   bun run build
 *   DATABASE_URL=<database> bun test .proof/security-transport.test.ts
 *
 * Expected: 8 pass / 0 fail, 14 assertions (the audit's recorded result).
 *
 * What each test pins (attack surface: the server-function request/response
 * transport and the webhook endpoint — the only surfaces a production attacker
 * can reach):
 *   1. A malformed, script-bearing `_serverFn` payload is refused 403 with the
 *      input NOT reflected (the reflected-XSS class fixed by the patch).
 *   2. A 60 KB garbage body is refused, not parsed into a page.
 *   3. GET on the `_serverFn` endpoint is not a page render.
 *   4. An unsigned Stripe webhook POST is refused 400 "Signature check failed."
 *   5. A webhook GET is 405.
 *   6. `/` renders with the www canonical (no cto.site regression).
 *   7. An unknown route is 404 (not a silent 200 shell).
 *   8. The security headers ride every response: X-Frame-Options DENY,
 *      X-Content-Type-Options nosniff, CSP frame-ancestors 'none'.
 */
import { afterAll, describe, expect, test } from "bun:test";

import { STRIPE_WEBHOOK_PATH } from "../src/lib/accounts/stripe-webhook";
// The real serving-layer dispatch. serve.ts only binds port 3000 when it is the
// entry point (import.meta.main), so importing it here starts no server — these
// tests bind the same exported `handleRequest` on their own ephemeral port.
import { handleRequest } from "../serve";

const server = Bun.serve({
  port: 0,
  idleTimeout: 255,
  fetch: handleRequest,
});

const base = `http://127.0.0.1:${server.port}`;

afterAll(() => {
  server.stop(true);
});

describe("security transport regression (audit 2026-11-25 §3.2)", () => {
  test("a malformed, script-bearing _serverFn payload is refused 403 and not reflected", async () => {
    const payload = '{"functionId":"does-not-exist","data":"<script>alert(\\"xss\\")</script> -- &&"}';
    const response = await fetch(`${base}/_serverFn/does-not-exist`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: payload,
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("Forbidden");
    expect((await (await fetch(`${base}/_serverFn/does-not-exist`, { method: "POST", body: payload })).text()).includes("<script>")).toBe(false);
  });

  test("a 60 KB garbage body is refused", async () => {
    const response = await fetch(`${base}/_serverFn/does-not-exist`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "GARBAGE:".padEnd(61440, "A"),
    });
    expect(response.status).toBe(403);
  });

  test("GET on the _serverFn endpoint is not a page render", async () => {
    const response = await fetch(`${base}/_serverFn/does-not-exist`);
    expect(response.status).toBe(403);
  });

  test("an unsigned Stripe webhook POST is refused 400", async () => {
    const response = await fetch(`${base}${STRIPE_WEBHOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Signature check failed.");
  });

  test("a webhook GET is 405", async () => {
    const response = await fetch(`${base}${STRIPE_WEBHOOK_PATH}`);
    expect(response.status).toBe(405);
  });

  test("the home page renders with the www canonical", async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<link rel="canonical" href="https://www.getcopyshelf.com/"/>');
  });

  test("an unknown route is 404", async () => {
    const response = await fetch(`${base}/not-a-real-route`);
    expect(response.status).toBe(404);
  });

  test("security headers ride the response: DENY, nosniff, frame-ancestors none", async () => {
    const response = await fetch(`${base}/`);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")?.includes("frame-ancestors 'none'")).toBe(true);
  });
});
