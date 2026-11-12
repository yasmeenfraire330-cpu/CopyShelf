/**
 * Shared registry of the CopyShelf guide pages — used by the guide pages
 * themselves (nav, cross-links) and by the landing page's Guides section.
 * One place to add a guide so every link surface stays in sync.
 */

export type GuideId = "descriptions" | "etsy" | "meta";

export interface GuideMeta {
  id: GuideId;
  /** Route path of the guide page. */
  href: string;
  /** Full page title — also the on-page h1. */
  title: string;
  /** Short label for navigation bars. */
  short: string;
  /** One-line summary used on link cards. */
  blurb: string;
}

export const GUIDES: readonly GuideMeta[] = [
  {
    id: "descriptions",
    href: "/guides/product-descriptions",
    title: "How to write product descriptions that sell",
    short: "Descriptions",
    blurb:
      "A reusable structure, benefits vs features, how specific to get, picking a tone, marketplace length norms, and the mistakes that make listings blur together.",
  },
  {
    id: "etsy",
    href: "/guides/etsy-listings",
    title: "Writing Etsy listings that get found and bought",
    short: "Etsy listings",
    blurb:
      "Title keywords, description structure, making the most of your tags, and what to rewrite when a listing goes quiet.",
  },
  {
    id: "meta",
    href: "/guides/meta-descriptions",
    title: "SEO meta descriptions in under 155 characters",
    short: "Meta descriptions",
    blurb:
      "What belongs in a meta description, what to leave out, and illustrative before/after examples that fit the practical limit.",
  },
];
