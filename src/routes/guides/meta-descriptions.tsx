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

const GUIDE_URL = `${SITE_URL}guides/meta-descriptions`;
const PAGE_TITLE = "SEO meta descriptions in under 155 characters — CopyShelf";
const PAGE_DESCRIPTION =
  "What belongs in a product page's meta description, what to leave out, and illustrative before/after examples that fit the ~155-character limit.";

export const Route = createFileRoute("/guides/meta-descriptions")({
  component: MetaDescriptionsGuide,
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
 * Illustrative before/after pairs, written for this guide around fictional products.
 * Every character count shown next to them is computed from these strings at render,
 * so the displayed numbers can't drift from the text.
 */
const PAIRS: ReadonlyArray<{
  subject: string;
  before: string;
  after: string;
  whyAfter: string;
  whyBefore: string;
}> = [
  {
    subject: "A fictional walnut chopping board",
    before:
      "Welcome to our shop! We are passionate about cutting boards. Best quality wooden boards, kitchen boards, walnut boards, maple boards. Buy now!!!",
    after:
      "A hand-oiled walnut end-grain chopping board, sized for weeknight prep and serving. See sizes, care notes and the matching serving set.",
    whyBefore:
      "Keyword repetition, zero specifics, nothing about who it's for, and three exclamation marks doing the work the facts should do.",
    whyAfter:
      "Names the product with material and construction, gives one use picture, and ends on an action the page actually fulfils.",
  },
  {
    subject: "A fictional soy candle",
    before: "Buy candles online. Scented candle, soy candle, luxury candle, best candle shop. Click here now!!!",
    after:
      "A small-batch soy candle in cedar and amber, hand-poured in short runs. Find the scent notes, jar sizes and what comes in the gift box.",
    whyBefore:
      "It's a keyword list with a command stapled on — no reason to believe this page is different from the ten others on the results page.",
    whyAfter:
      "Specific scent, a making detail, and a promise the page can keep — all inside the limit with room to spare.",
  },
];

function MetaDescriptionsGuide() {
  return (
    <GuideShell
      active="meta"
      title="SEO meta descriptions in under 155 characters"
      lede="The meta description is the couple of lines a search engine can show under your page title. It doesn't need to be long — it needs to earn the click. What belongs in it, what doesn't, and before/after examples to copy the pattern from."
      note={
        <GuideNote>
          The before/after pairs below are illustrative — fictional products written for this
          guide, not real stores or real results. The character counts printed next to each example
          are computed from the text itself at render, so they're exact.
        </GuideNote>
      }
    >
      <GuideArticle>
        <GuideSection title="What a meta description actually is">
          <GuideP>
            It's a page-level field — the meta description tag — that search engines often display
            as the snippet under your link. Two honest caveats before the tactics: search engines
            sometimes write their own snippet from the page when they think different text matches
            the query better, and the meta description is not a ranking lever to stuff. Its job is
            narrower and more human: convince the person reading the results page that this page
            answers their search.
          </GuideP>
          <GuideP>
            The practical limit is around 155 characters — roughly two lines. Longer descriptions
            get cut off mid-sentence, which wastes the words you spent on the ending.
          </GuideP>
        </GuideSection>

        <GuideSection title="What belongs in it">
          <GuideList
            items={[
              <>
                <strong>The product or page in plain words</strong> — what a stranger would call
                it, not your brand name for it.
              </>,
              <>
                <strong>One specific detail:</strong> a material, a size, what's included, a fact
                about how it's made. Specifics do the persuading here just as they do in{" "}
                <a
                  href="/guides/product-descriptions"
                  className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
                >
                  product descriptions
                </a>
                .
              </>,
              <>
                <strong>Who it's for,</strong> when that narrows usefully — "for small kitchens",
                "for beginners".
              </>,
              <>
                <strong>An action in your own voice:</strong> "See sizes and care notes", "Browse
                the full colour range" — matching what the page actually offers.
              </>,
            ]}
          />
          <GuideP>
            Write it as a sentence you'd actually say out loud. If it reads like an advert squeezed
            into a tweet, cut the adjectives and put a fact back in.
          </GuideP>
        </GuideSection>

        <GuideSection title="What doesn't belong">
          <GuideList
            items={[
              <>
                <strong>Keyword lists.</strong> "Cutting board, wooden cutting board, walnut
                cutting board" isn't persuasion, and search engines may replace a stuffed snippet
                with text of their own choosing.
              </>,
              <>
                <strong>Vague superlatives.</strong> "The best", "amazing", "unbeatable" — say the
                why instead.
              </>,
              <>
                <strong>Claims the page can't back.</strong> Whatever the snippet promises, the
                page must deliver on arrival.
              </>,
              <>
                <strong>Stale details.</strong> Dates, prices, stock counts — a snippet that lies
                is worse than a plain one. Keep evergreen.
              </>,
              <>
                <strong>One meta for every page.</strong> Each product gets its own, or none of
                them deserved one.
              </>,
              <>
                <strong>Heavy special characters and emoji.</strong> Plain sentences survive being
                reformatted or truncated; decoration doesn't.
              </>,
            ]}
          />
        </GuideSection>

        <GuideSection title="Before and after">
          <GuideP>
            Same products, same facts, rewritten to fit. Copy the pattern, not the sentences —
            your details are the point.
          </GuideP>
          {PAIRS.map((pair) => (
            <div key={pair.subject} className="mt-4">
              <p className="text-xs font-bold tracking-wide text-slate-500 uppercase dark:text-slate-400">
                {pair.subject}
              </p>
              <div className="mt-2 grid gap-4 sm:grid-cols-2">
                <GuideCard
                  title={`Before — ${String([...pair.before].length)} characters`}
                >
                  <p className="text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
                    “{pair.before}”
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    {pair.whyBefore}
                  </p>
                </GuideCard>
                <GuideCard
                  title={`After — ${String([...pair.after].length)} characters`}
                >
                  <p className="text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
                    “{pair.after}”
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                    {pair.whyAfter}
                  </p>
                </GuideCard>
              </div>
            </div>
          ))}
          <GuideNote>
            You don't have to use all 155 characters. A shorter, specific sentence beats a padded
            one — the limit is a ceiling, not a target.
          </GuideNote>
        </GuideSection>
      </GuideArticle>

      <GuideGeneratorSection
        intro={
          <>
            Generate one from your notes: the generator's fourth block is an SEO meta description
            written to fit the ≤155-character target, with a live character count next to it. Fill
            in the product details, generate, and copy the block straight into your store's
            search-engine listing field.
          </>
        }
      />

      <GuideArticle>
        <GuideSection title="Where you'd actually paste it">
          <GuideList
            items={[
              <>
                <strong>Shopify:</strong> each product has a "Search engine listing" section with
                an editable meta description — that's the field.
              </>,
              <>
                <strong>Your own site or CMS:</strong> the meta description tag in the page head,
                usually exposed as an "SEO description" field.
              </>,
              <>
                <strong>Etsy and Amazon:</strong> there's no meta field to fill — marketplaces
                write their own snippets from your listing. That's one more reason the opening of
                your{" "}
                <a
                  href="/guides/etsy-listings"
                  className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
                >
                  Etsy listing description
                </a>{" "}
                should carry the specifics itself.
              </>,
            ]}
          />
        </GuideSection>

        <GuideSection title="A last check before you publish one">
          <GuideList
            items={[
              "Could a searcher tell, from the snippet alone, what's on the page and for whom?",
              "Is there exactly one concrete detail in there?",
              "Does the promise match what the page delivers?",
              "Is it under the practical limit — with nothing important in the last few characters?",
              "Would you click it, if you didn't already want the product?",
            ]}
          />
        </GuideSection>
      </GuideArticle>

      <GuideCrossLinks current="meta" />
    </GuideShell>
  );
}
