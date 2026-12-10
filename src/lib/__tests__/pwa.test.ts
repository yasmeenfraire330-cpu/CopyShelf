import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

const readPublicFile = (name: string): string =>
  readFileSync(new URL(`../../../public/${name}`, import.meta.url), "utf8");

function readPngDimensions(path: string): { width: number; height: number } {
  const png = readFileSync(new URL(`../../../public${path}`, import.meta.url));
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(png.subarray(12, 16).toString("ascii")).toBe("IHDR");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

describe("PWA manifest and icons", () => {
  const manifest = JSON.parse(readPublicFile("manifest.webmanifest"));

  test("declares the exact app metadata and colours", () => {
    expect(manifest.name).toBe("CopyShelf");
    expect(manifest.short_name).toBe("CopyShelf");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.categories).toEqual(["productivity", "business"]);
    expect(manifest.theme_color).toBe("#1F2937");
    expect(manifest.background_color).toBe("#F1F5F9");
  });

  test("declares exactly three icons with the required sizes and purposes", () => {
    expect(manifest.icons).toEqual([
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: "/icons/maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ]);
  });

  test("every declared icon exists and its PNG dimensions match the manifest", () => {
    for (const icon of manifest.icons) {
      const [width, height] = icon.sizes.split("x").map(Number);
      expect(readPngDimensions(icon.src)).toEqual({ width, height });
    }
  });

  test("the Apple touch icon exists and is 180 by 180", () => {
    expect(readPngDimensions("/icons/apple-touch-icon.png")).toEqual({ width: 180, height: 180 });
  });
});

describe("service worker and offline fallback", () => {
  const sw = readPublicFile("sw.js");

  test("contains every bypass prefix and static allowlist entry", () => {
    const bypassPrefixes = [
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
    const staticEntries = [
      "/assets/",
      "/icons/",
      "/manifest.webmanifest",
      "/favicon.svg",
      "/favicon.png",
      "/favicon-32.png",
      "/offline.html",
    ];
    for (const entry of [...bypassPrefixes, ...staticEntries]) {
      expect(sw).toContain(`"${entry}"`);
    }
  });

  test("only writes to the cache inside the static allowlist branch", () => {
    const staticBranch = sw.slice(sw.indexOf("if (!isStaticAsset) return;"));
    const allCacheWrites = sw.match(/cache\.put\(/g) ?? [];
    const staticCacheWrites = staticBranch.match(/cache\.put\(/g) ?? [];
    expect(staticBranch).not.toBe("");
    expect(allCacheWrites).toHaveLength(1);
    expect(staticCacheWrites).toEqual(allCacheWrites);
  });

  test("uses a network-only navigation path without caching its response", () => {
    const navigationStart = sw.indexOf('if (request.mode === "navigate")');
    const staticStart = sw.indexOf("const isStaticAsset", navigationStart);
    const navigationBranch = sw.slice(navigationStart, staticStart);
    expect(navigationBranch).toContain(
      'event.respondWith(fetch(request).catch(() => caches.match("/offline.html")))',
    );
    expect(navigationBranch).not.toContain("cache.put(");
    expect(navigationBranch).not.toContain("caches.open(");
  });

  test("the offline page is generic and contains no email address", () => {
    const offline = readPublicFile("offline.html");
    expect(offline).toContain("You're offline");
    expect(offline).not.toContain("@");
    expect(offline).not.toContain("support@");
  });
});
