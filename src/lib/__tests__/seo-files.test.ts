import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { SITE_URL } from "../social";

/**
 * Static SEO files served from public/ (robots.txt, sitemap.xml). These checks
 * pin the contract the live site depends on: every indexed route is listed,
 * the lastmod date is a real ISO date, the XML is well-formed, and robots.txt
 * allows crawlers and points at the sitemap with an absolute URL. The base URL
 * must match SITE_URL in src/lib/social.ts — the same constant every route's
 * canonical + OG tags use — so a future domain move updates in one place.
 */

const SITEMAP_PATHS = [
  "/",
  "/guides/product-descriptions",
  "/guides/etsy-listings",
  "/guides/meta-descriptions",
  "/faq",
  "/brand",
  "/privacy",
  "/terms",
  "/support",
  "/refunds",
];

const readPublicFile = (name: string): string =>
  readFileSync(new URL(`../../../public/${name}`, import.meta.url), "utf8");

/** Minimal well-formedness pass: balanced tags, escaped ampersands, one root. */
function assertWellFormedXml(xml: string): void {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#)/); // every & escaped
  // No unescaped < in text content: strip every tag, nothing but text may remain.
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
  expect(withoutComments.replace(/<[^>]*>/g, "")).not.toContain("<");
  // Verify tags balance.
  const tags = withoutComments.match(/<\/?([A-Za-z][A-Za-z0-9]*)[^>]*>/g) ?? [];
  const stack: string[] = [];
  for (const tag of tags) {
    const name = tag.match(/^<\/?([A-Za-z][A-Za-z0-9]*)/)?.[1] ?? "";
    if (tag.startsWith("<?") || tag.endsWith("/>")) continue; // declaration / self-closing
    if (tag.startsWith("</")) {
      expect(stack.pop()).toBe(name); // closes the innermost open element
    } else {
      stack.push(name);
    }
  }
  expect(stack).toEqual([]); // nothing left unclosed
  expect(withoutComments.match(/<[A-Za-z][A-Za-z0-9]*[^>]*>/g)?.length).toBeGreaterThan(0);
}

describe("public/sitemap.xml", () => {
  const xml = readPublicFile("sitemap.xml");

  test("is well-formed XML", () => {
    assertWellFormedXml(xml);
  });

  test("uses the sitemap protocol namespace", () => {
    expect(xml).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
  });

  test("lists every indexable route with the SITE_URL base", () => {
    const base = SITE_URL.replace(/\/+$/, "");
    for (const path of SITEMAP_PATHS) {
      expect(xml).toContain(`<loc>${path === "/" ? `${base}/` : `${base}${path}`}</loc>`);
    }
  });

  test("every URL carries a real ISO lastmod date", () => {
    const lastmods = xml.match(/<lastmod>([^<]+)<\/lastmod>/g) ?? [];
    expect(lastmods).toHaveLength(SITEMAP_PATHS.length);
    for (const entry of lastmods) {
      const value = entry.replace(/<\/?lastmod>/g, "");
      // Older pages keep 2026-11-06; pages added 28 Nov 2026 use that date.
      expect(["2026-11-06", "2026-11-07", "2026-11-28", "2026-12-01", "2026-12-02"]).toContain(value);
      expect(Number.isNaN(Date.parse(value))).toBe(false);
    }
  });
});

describe("public/robots.txt", () => {
  const text = readPublicFile("robots.txt");

  test("allows all crawlers", () => {
    expect(text).toMatch(/^User-agent: \*$/m);
    expect(text).toMatch(/^Allow: \/$/m);
    expect(text).not.toMatch(/^\s*Disallow:/m);
  });

  test("points at the sitemap with the absolute SITE_URL", () => {
    expect(text).toContain(`Sitemap: ${SITE_URL.replace(/\/+$/, "")}/sitemap.xml`);
  });
});
