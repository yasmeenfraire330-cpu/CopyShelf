/**
 * Security headers for every response CopyShelf serves (audit B1).
 *
 * Applied by the serving layers — serve.ts (the production server on :3000)
 * and vercel-entry.ts (the Vercel Build Output adapter) — so static files, SSR
 * pages and API-ish responses all carry the same set, regardless of which layer
 * produced them.
 *
 * Why these, in one line each:
 *
 *   - X-Frame-Options: DENY + CSP frame-ancestors 'none' — clickjacking. Two
 *     headers because legacy engines honour only the first, modern ones the
 *     second; they say the same thing and never conflict.
 *   - X-Content-Type-Options: nosniff — a browser must trust our content-type
 *     and never re-interpret a response as executable.
 *   - Referrer-Policy: no-referrer — reset URLs carry ?token=…, and a Referer
 *     header leaking that into any outbound or cross-origin request would hand
 *     the account to whoever reads it. Strictest policy; safest given the URLs.
 *   - A conservative CSP: everything locks to 'self'; 'unsafe-inline' stays for
 *     scripts and styles because the TanStack Start SSR stream embeds inline
 *     data scripts and Tailwind emits inline style attributes — a nonce regime
 *     is not available in this build and would break the app outright.
 *     frame-ancestors 'none', object-src 'none' and base-uri 'self' close the
 *     cheap high-value holes the default leaves open.
 *
 * These headers are added in code on purpose (the audit's resolution: implement
 * what the app controls). The hosting platform adds its own CORS headers
 * (access-control-allow-origin: * with allow-credentials) at the edge, outside
 * this app's reach — noted in the PR rather than "fixed" here, per the brief's
 * no-production-settings rule.
 */

export const SECURITY_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; " +
    "font-src 'self' data:; " +
    "connect-src 'self'; " +
    "frame-ancestors 'none'; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "object-src 'none'",
};

/**
 * Copy a response with the security headers applied. Every response the serving
 * layers return goes through this — a header set on the original Response
 * object is immutable, so the wrapper builds a new one with the same status,
 * status text and body.
 */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    // Never duplicated: if a layer already set one, the app's value stands.
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
