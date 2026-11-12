import { createFileRoute } from "@tanstack/react-router";

import {
  GuideArticle,
  GuideCard,
  GuideCrossLinks,
  GuideGeneratorSection,
  GuideList,
  GuideNote,
  GuideP,
  GuideSection,
  GuideShell,
} from "~/components/GuideShell";
import { SITE_URL, socialMeta } from "~/lib/social";

const GUIDE_URL = `${SITE_URL}guides/etsy-listings`;
const PAGE_TITLE = "Writing Etsy listings that get found and bought — CopyShelf";
const PAGE_DESCRIPTION =
  "Etsy titles and descriptions that match what buyers search: title keywords, description structure, using all 13 tags, refreshing tired listings.";

export const Route = createFileRoute("/guides/etsy-listings")({
  component: EtsyListingsGuide,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: GUIDE_URL }),
    ],
    links: [{ rel: "canonical", href: GUIDE_URL }],
  }),
});

/**
 * Illustrative title for a fictional passport-holder listing. The character count
 * shown next to it is computed from this string at render, so it can't drift.
 */
const EXAMPLE_TITLE =
  "Monogrammed leather passport holder, engraved travel wallet, 3rd anniversary gift, gift for travelers, slim passport case";

/** Illustrative tag set for the same fictional listing — 13 tags, each within Etsy's 20-character tag cap. */
const EXAMPLE_TAGS: readonly string[] = [
  "passport holder",
  "travel wallet",
  "leather passport",
  "3rd anniversary",
  "anniversary gift",
  "gift for traveler",
  "gift for travelers",
  "monogrammed gift",
  "engraved wallet",
  "slim passport case",
  "leather travel gift",
  "passport cover",
  "gift for him",
];

function EtsyListingsGuide() {
  return (
    <GuideShell
      active="etsy"
      title="Writing Etsy listings that get found and bought"
      lede="An Etsy listing has two jobs: match the words a buyer types into search, and convince them once they've clicked. This guide covers both — titles, description structure, tags, and what to rewrite when a listing goes quiet."
      note={
        <GuideNote>
          The example title and tag set below are illustrative — written for a fictional
          passport-holder listing to show the pattern, not taken from a real Etsy shop. Etsy's
          field limits shift occasionally, so treat your listing form as the current truth; the
          character count shown next to the example is computed from the text itself.
        </GuideNote>
      }
    >
      <GuideArticle>
        <GuideSection title="Titles: the words buyers type, in the order they'd type them">
          <GuideP>
            Etsy matches listings to searches largely through the words in your title and tags —
            which means the title is doing two jobs at once: telling search what you sell, and
            telling a skimming buyer what they're looking at. The same trick serves both: specific
            phrases, front-loaded.
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Lead with the most specific phrase.</strong> The start of the title is what
                shows before truncation in crowded search results, and it's what a buyer reads
                first. Generic words come last, if at all.
              </>,
              <>
                <strong>Use words a real buyer would type.</strong> What it is, the material, the
                occasion, the recipient. "Monogrammed leather passport holder" matches how people
                search; "handcrafted voyage companion" matches nothing.
              </>,
              <>
                <strong>Don't repeat a word inside the title.</strong> The same word twice doesn't
                widen your reach — those characters can hold a different phrase instead.
              </>,
              <>
                <strong>Separate phrases with commas</strong> so the title still reads as something
                human once a buyer has clicked through.
              </>,
            ]}
          />
          <GuideCard
            title={`Illustrative example — ${String([...EXAMPLE_TITLE].length)} characters`}
          >
            <p className="text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              {EXAMPLE_TITLE}
            </p>
            <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              Five distinct search phrases, no repeated words, nothing the product isn't. Etsy's
              title field currently caps at 140 characters, so this fits with room to spare —
              space you'd use for more phrases a buyer might type, not for adjectives.
            </p>
          </GuideCard>
        </GuideSection>

        <GuideSection title="Description: answer questions in the order they come up">
          <GuideP>
            Search snippets and link previews often draw on the first sentence or two of your
            description, so open with what it is and the strongest concrete detail — not "Welcome
            to my shop!". Then work down through what the buyer wonders, in the order they wonder
            it:
          </GuideP>
          <GuideList
            ordered
            items={[
              <>
                <strong>One or two opening sentences:</strong> what it is, plus the best specific
                detail you have.
              </>,
              <>
                <strong>The scannable block:</strong> dimensions, materials, what's included.
              </>,
              <>
                <strong>Personalisation and variations:</strong> what actually changes when a buyer
                picks an option.
              </>,
              <>
                <strong>Care and honest limits:</strong> hand-wash only, oil occasionally, colour
                varies between batches.
              </>,
              <>
                <strong>Timing:</strong> processing and shipping — especially for made-to-order
                work, where "when will it arrive?" is the question.
              </>,
              <>
                <strong>A human close:</strong> one line in your voice, and a pointer to related
                listings.
              </>,
            ]}
          />
          <GuideP>
            Etsy descriptions have no heading formatting, so white space is your structure — short
            paragraphs, one idea each, because the buyer is scrolling on their phone. If you also
            care about the listing showing up well in outside search engines, your opening line
            doubles as your{" "}
            <a
              href="/guides/meta-descriptions"
              className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
            >
              meta description
            </a>
            : marketplaces write their own snippets, so the first 155 characters have to do that
            job themselves.
          </GuideP>
        </GuideSection>

        <GuideSection title="Tags: thirteen chances to match a search">
          <GuideP>
            Every listing gets 13 tags, each up to 20 characters (at the time of writing — the
            listing form shows the current cap). Unused or single-word tags are the most common
            waste on Etsy:
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Use all thirteen.</strong> Every empty tag is a search your listing can't
                match.
              </>,
              <>
                <strong>Write phrases, not single words.</strong> "Passport holder" beats
                "passport" — phrases match how people actually search.
              </>,
              <>
                <strong>Think like a buyer, not a maker.</strong> Occasions (anniversary),
                recipients (gift for travelers), styles, materials, techniques.
              </>,
              <>
                <strong>Put your strongest phrase in both the title and one tag,</strong> then use
                the remaining tags for different phrases — a mix of specific and broader fallbacks.
              </>,
              <>
                <strong>Vary tags across your shop,</strong> so your own listings don't all compete
                for the exact same query.
              </>,
            ]}
          />
          <GuideCard title="Illustrative tag set — 13 tags for the same fictional listing">
            <div className="flex flex-wrap gap-1.5">
              {EXAMPLE_TAGS.map((tag) => (
                <span
                  key={tag}
                  className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-white/5 dark:text-slate-300"
                >
                  {tag}
                  <span className="ml-1.5 text-slate-400 dark:text-slate-500">
                    {String([...tag].length)}
                  </span>
                </span>
              ))}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              Each tag's character count is printed beside it — all thirteen fit the 20-character
              cap, and every one is a phrase a buyer might type. (Illustrative, as above.)
            </p>
          </GuideCard>
        </GuideSection>
      </GuideArticle>

      <GuideGeneratorSection
        intro={
          <>
            Draft the copy, then paste it into the listing form: fill in the product name,
            category, and your raw notes — including the Etsy-specific facts like personalisation
            options and made-to-order timing — and pick the tone the rest of your shop uses. You'll
            get a title, five benefit bullets, a 100–150-word description and an SEO meta
            description, each with a copy button. The generated title comes in under 60 characters,
            which leaves you most of Etsy's 140-character field to add extra search phrases from
            the title section above.
          </>
        }
      />

      <GuideArticle>
        <GuideSection title="Renewing a tired listing">
          <GuideP>
            When a listing goes quiet, the copy is usually why: it was written for how you talk
            about the product, not how buyers search for it. A renewal gives you the chance to
            rewrite — and a renewal without a rewrite usually gets the same result as before:
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Rewrite the title around today's search phrases.</strong> Start typing your
                product into Etsy's own search bar and note what it suggests — those suggestions
                come from what people type.
              </>,
              <>
                <strong>Re-check every tag.</strong> Replace any tag you can't defend as a phrase a
                buyer would type, and fill all thirteen slots.
              </>,
              <>
                <strong>Regenerate the description from current notes.</strong> Feed in what the
                product is now — not what it was two years ago — and keep the same tone as the rest
                of your shop.
              </>,
              <>
                <strong>Fix stale facts.</strong> Processing times, shipping estimates, anything
                marked "new" that isn't.
              </>,
            ]}
          />
          <GuideP>
            One honest caveat: nothing here is a guaranteed boost — Etsy search weighs many factors
            you don't control. What a rewrite reliably does is make the listing clearer and more
            specific than the version it replaces, which is the part you own.
          </GuideP>
        </GuideSection>

        <GuideSection title="A five-minute listing checklist">
          <GuideList
            items={[
              "Every important search phrase a buyer would type appears in the title or tags.",
              "No word appears twice in the title; no tag is a single word or a duplicate.",
              "The description's first two sentences would survive being lifted into a search snippet.",
              "Sizes, materials, what's included, care, and turnaround are all stated.",
              "The tone matches the rest of the shop — read two other listings to check.",
              "Nothing in the listing is a claim you couldn't defend to a disappointed buyer.",
            ]}
          />
          <GuideP>
            For the description-writing craft itself — benefits vs features, specificity, tone —
            the{" "}
            <a
              href="/guides/product-descriptions"
              className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
            >
              product descriptions guide
            </a>{" "}
            goes deeper.
          </GuideP>
        </GuideSection>
      </GuideArticle>

      <GuideCrossLinks current="etsy" />
    </GuideShell>
  );
}
