/**
 * Social share-card tags (Open Graph + Twitter) — shared by every route.
 *
 * Client-safe by design: plain constants and plain objects, no server imports.
 * The live URL must be absolute in og:image and og:url because share crawlers
 * do not resolve relative URLs, so it lives here once and every route reads it.
 */

/** The one public address for the site — kept absolute for canonical + social tags. */
export const SITE_URL = "https://3e1ea26d4e607bfcfda390d3d90d53ce.ctonew.app/";

/** The share preview image served from the site's static directory (1536×1024 PNG). */
export const OG_IMAGE_PATH = "/og-image.png";
export const OG_IMAGE_URL = `${SITE_URL.replace(/\/+$/, "")}${OG_IMAGE_PATH}`;
export const OG_IMAGE_WIDTH = "1536";
export const OG_IMAGE_HEIGHT = "1024";

/** Every route's share card is a large summary image — the biggest preview X/Slack/Facebook show. */
export const TWITTER_CARD = "summary_large_image";

export type SocialMetaArgs = {
  /** Page title, used for og:title and twitter:title. */
  title: string;
  /** Page description, ≤200 characters, used for og:description and twitter:description. */
  description: string;
  /** Absolute canonical URL of the page (og:url / twitter:url). */
  url: string;
};

/**
 * The Open Graph + Twitter meta list every route must carry, built from the
 * page's own title/description/url so the per-route head() stays the single
 * place a page's share copy is written.
 */
export function socialMeta({ title, description, url }: SocialMetaArgs) {
  return [
    { property: "og:type", content: "website" },
    { property: "og:site_name", content: "CopyShelf" },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    { property: "og:url", content: url },
    { property: "og:image", content: OG_IMAGE_URL },
    { property: "og:image:type", content: "image/png" },
    { property: "og:image:width", content: OG_IMAGE_WIDTH },
    { property: "og:image:height", content: OG_IMAGE_HEIGHT },
    { property: "og:image:alt", content: "CopyShelf — turn product notes into listing copy" },
    { name: "twitter:card", content: TWITTER_CARD },
    { name: "twitter:title", content: title },
    { name: "twitter:description", content: description },
    { name: "twitter:image", content: OG_IMAGE_URL },
  ];
}
