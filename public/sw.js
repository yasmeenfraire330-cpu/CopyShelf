// Signed-in or private HTML is never cached; only explicit same-origin static assets are.
const CACHE_NAME = "copyshelf-static-v1";
const CACHE_PREFIX = "copyshelf-static-";
const BYPASS_PREFIXES = [
  "/api/",
  "/signin",
  "/signup",
  "/forgot-password",
  "/reset",
  "/account",
  "/history",
  "/generate",
  "/checkout",
  "/pricing",
  "/support",
  "/privacy",
  "/terms",
  "/refunds",
];
const SENSITIVE_PARAMS = ["token", "code", "session_id", "checkout", "state"];
const STATIC_PREFIXES = ["/assets/", "/icons/"];
const STATIC_PATHS = [
  "/manifest.webmanifest",
  "/favicon.svg",
  "/favicon.png",
  "/favicon-32.png",
  "/offline.html",
];

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.headers.has("Authorization")) return;

  const pathname = url.pathname;
  if (BYPASS_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return;
  if (SENSITIVE_PARAMS.some((param) => url.searchParams.has(param))) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("/offline.html")));
    return;
  }

  const isStaticAsset =
    STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) || STATIC_PATHS.includes(pathname);
  if (!isStaticAsset) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request);
      if (cached) return cached;

      const response = await fetch(request);
      if (response.ok && response.type === "basic") {
        await cache.put(request, response.clone());
      }
      return response;
    }),
  );
});
