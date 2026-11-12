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

const GUIDE_URL = `${SITE_URL}guides/product-descriptions`;
const PAGE_TITLE = "How to write product descriptions that sell — CopyShelf";
const PAGE_DESCRIPTION =
  "A reusable structure for product descriptions: benefits over features, specifics over adjectives, and the mistakes that make listings blur together.";

export const Route = createFileRoute("/guides/product-descriptions")({
  component: ProductDescriptionsGuide,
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
 * Illustrative feature→benefit pairs for a fictional pour-over dripper. The same
 * fictional product is used throughout the page so the examples read as one listing.
 */
const FEATURE_BENEFIT_ROWS: ReadonlyArray<{ feature: string; benefit: string }> = [
  { feature: "holds 400 ml", benefit: "brews a full mug in one pour — no half-way refills" },
  { feature: "reusable stainless filter", benefit: "no paper filters to buy, store or bin" },
  { feature: "three glaze colours", benefit: "matches the kitchen it's going to live in" },
  { feature: "ships in a gift box", benefit: "ready to give without extra wrapping" },
];

function ProductDescriptionsGuide() {
  return (
    <GuideShell
      active="descriptions"
      title="How to write product descriptions that sell"
      lede="A structure you can reuse for every listing: what to say first, how to turn features into benefits, how specific to get, which tone fits, and the mistakes that make otherwise good products sound like everything else."
      note={
        <GuideNote>
          This guide is general craft advice you can apply on any marketplace or your own store. The
          worked examples use a fictional stoneware pour-over dripper and are illustrative — written
          for this guide, not copied from a real shop. Keep only the claims your own product can
          back up.
        </GuideNote>
      }
    >
      <GuideArticle>
        <GuideSection title="Start with a structure, not a blank page">
          <GuideP>
            Writing gets slow when you re-decide the shape of the description every time. Use the
            same skeleton for every product and the writing turns into filling it in:
          </GuideP>
          <GuideList
            ordered
            items={[
              <>
                <strong>One opening sentence.</strong> What it is, in plain words, and who it's
                for. <em>"A stoneware pour-over dripper for people who care how the coffee bench
                looks."</em>
              </>,
              <>
                <strong>Three to five benefit bullets.</strong> The skimmable version — what
                changes for the buyer. (The next section shows how to write these from your
                feature list.)
              </>,
              <>
                <strong>Two short paragraphs.</strong> First: what it's made of and how it's made.
                Second: how it gets used day to day — the scene the buyer recognises themselves in.
              </>,
              <>
                <strong>The practical block.</strong> Sizes, what's included, care, and processing
                or shipping times. Buyers who need this won't purchase without it, and its absence
                is what fills your messages with questions.
              </>,
              <>
                <strong>Optionally, a one-line close</strong> in your own voice. Human, not a
                slogan.
              </>,
            ]}
          />
          <GuideP>
            Every section earns its place by answering a question a real buyer has. If a section
            answers none, cut it.
          </GuideP>
        </GuideSection>

        <GuideSection title="Benefits vs features: answer “so what?” once">
          <GuideP>
            A feature is a fact about the product. A benefit is what that fact does for the buyer.
            Listings persuade when the feature appears once and the benefit carries the sentence.
            Take whatever raw notes you have — supplier specs, a bullet list, plain sentences — and
            ask "so what?" of each one:
          </GuideP>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-140 text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 dark:border-white/10">
                  <th scope="col" className="py-2 pr-4 font-semibold text-slate-900 dark:text-white">
                    Feature (your note)
                  </th>
                  <th scope="col" className="py-2 font-semibold text-slate-900 dark:text-white">
                    Benefit (what the buyer gets)
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                {FEATURE_BENEFIT_ROWS.map((row) => (
                  <tr key={row.feature}>
                    <td className="py-2.5 pr-4 align-top text-slate-700 dark:text-slate-300">
                      {row.feature}
                    </td>
                    <td className="py-2.5 align-top text-slate-700 dark:text-slate-300">
                      {row.benefit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <GuideP>
            Two cautions. First, "so what?" only pays once per feature — ask it of the answer too,
            and stop when it stops leading somewhere a buyer cares about. Second, a benefit you
            can't trace back to a real feature is a claim, not a benefit: don't write it.
          </GuideP>
        </GuideSection>

        <GuideSection title="Get specific — specifics do the persuading">
          <GuideP>
            "High quality", "beautifully made" and "perfect gift" appear on every listing in every
            category, so they carry no information. Details are what remain believable and what
            remain yours:
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Numbers beat adjectives.</strong> "Holds 400 ml" beats "generous size".
              </>,
              <>
                <strong>Materials beat vibes.</strong> "Matte stoneware with a satin glaze" beats
                "premium feel".
              </>,
              <>
                <strong>Process beats claims.</strong> "Thrown by hand in a two-person studio"
                beats "artisan quality".
              </>,
              <>
                <strong>Honest limits are specifics too.</strong> "Not dishwasher-safe — a
                two-minute hand wash" pre-empts a bad review and reads as candour, not weakness.
              </>,
            ]}
          />
          <GuideP>
            The test: if a sentence could sit unchanged on a competitor's listing, it isn't doing
            work. Only your details differentiate you — which is also why the generator below only
            writes from the notes you give it.
          </GuideP>
        </GuideSection>

        <GuideSection title="Pick one tone and keep it">
          <GuideP>
            Buyers may not name tone, but they notice consistency. A shop where every listing sounds
            like a different writer feels like a reseller; a shop with one voice feels like a
            brand. Match the tone to the price and the buyer, then keep it across the catalogue:
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Confident and premium</strong> — pieces that cost more and look it:
                furniture, jewellery, ceramics. Short sentences; no exclamation marks.
              </>,
              <>
                <strong>Friendly and casual</strong> — everyday goods, gifts, kids' things.
                Contractions welcome; talk to the reader directly.
              </>,
              <>
                <strong>Technical and precise</strong> — tools, gear, anything buyers compare by
                spec. Measurements early; poetry never.
              </>,
              <>
                <strong>Playful</strong> — personality-led products. Jokes that survive being read
                for the tenth time.
              </>,
            ]}
          />
          <GuideP>
            One practical habit: when you regenerate copy for a product, keep the tone you chose the
            first time. Mixed tones across one catalogue are harder to fix later than anything else
            on this page.
          </GuideP>
        </GuideSection>
      </GuideArticle>

      <GuideGeneratorSection
        intro={
          <>
            Put the structure to work: paste your product name, category and raw notes — supplier
            specs, a bullet list, plain sentences, messy is fine — pick the tone that matches your
            shop, and generate. You'll get a title, five benefit bullets, a 100–150-word
            description and an SEO meta description, each with a copy button. Treat it as a first
            draft: keep the facts you gave it, and rewrite anything you'd phrase differently. It
            won't invent specs, materials or claims you didn't supply.
          </>
        }
      />

      <GuideArticle>
        <GuideSection title="How long should each piece be?">
          <GuideP>
            Workable norms sellers aim for today, so each field fits where it will actually appear:
          </GuideP>
          <GuideList
            items={[
              <>
                <strong>Titles.</strong> Etsy's title field caps at 140 characters; Amazon titles in
                most categories are expected to stay around 200. Put the specific words first —
                that's what survives truncation in search results and on small screens.
              </>,
              <>
                <strong>Meta descriptions.</strong> Around 155 characters before search engines cut
                the snippet off mid-sentence — roughly two lines. There's a full guide to writing
                them in the{" "}
                <a
                  href="/guides/meta-descriptions"
                  className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
                >
                  meta descriptions guide
                </a>
                .
              </>,
              <>
                <strong>Descriptions.</strong> 100–150 words is a sound default: enough to answer
                the buyer's real questions, short enough that skimmers still reach the bullets.
                Longer is fine when the product genuinely needs it (materials, care, sizing) —
                provided the structure keeps it scannable.
              </>,
            ]}
          />
          <GuideNote>
            These are practical working limits, not fixed rules — platforms adjust them, so treat
            your listing form and the platform's help pages as the current truth. CopyShelf's
            generator writes titles to ≤60 characters (the safe zone for Google results and
            Shopify), descriptions to 100–150 words and meta descriptions to ≤155. For Etsy, take
            the generated title as the front of your title and append your strongest search phrases
            after it — the{" "}
            <a
              href="/guides/etsy-listings"
              className="font-medium text-emerald-700 underline underline-offset-2 dark:text-emerald-300"
            >
              Etsy listings guide
            </a>{" "}
            shows how.
          </GuideNote>
        </GuideSection>

        <GuideSection title="Common mistakes">
          <GuideList
            items={[
              <>
                <strong>The feature dump.</strong> Six specs, not one sentence about the buyer.
                Fix: run each spec through "so what?".
              </>,
              <>
                <strong>Invented claims.</strong> "Eco-friendly", "lasts a lifetime" — added
                because they sound good. If you can't back it, don't write it; unsupportable claims
                invite refunds and reviews you don't want.
              </>,
              <>
                <strong>The wall of text.</strong> One 300-word paragraph. Buyers skim — bullets
                and short paragraphs exist for their thumbs.
              </>,
              <>
                <strong>The same opening everywhere.</strong> "Introducing our amazing…" on every
                product teaches readers to skip your first line.
              </>,
              <>
                <strong>Supplier copy, pasted.</strong> It's written for retailers, and every other
                stockist is using it too.
              </>,
              <>
                <strong>Keyword stuffing.</strong> "Candle gift gift for her scented candle candle"
                reads as spam to buyers and to search engines alike. Phrases belong in the title
                and tags; the description is for humans.
              </>,
              <>
                <strong>Missing the boring block.</strong> No sizes, care or turnaround time — the
                single most common reason a buyer messages instead of buying, or just leaves.
              </>,
            ]}
          />
        </GuideSection>

        <GuideSection title="A rewrite pass, in order">
          <GuideP>
            When a description exists but underperforms, edit in this order before touching a
            single adjective:
          </GuideP>
          <GuideList
            ordered
            items={[
              "Does the first sentence say what it is and who it's for? If not, fix that first.",
              "Does every bullet contain either a number, a material, or a change the buyer feels? Cut the rest.",
              "Is the practical block complete — size, contents, care, timing?",
              "Does the whole thing sound like the same voice as the rest of your shop?",
              "Could a competitor paste this onto their listing unchanged? If yes, add your specifics.",
            ]}
          />
          <GuideCard title="Illustrative before / after (the fictional dripper)">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <p className="text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
                  “Our amazing stoneware coffee dripper is the perfect addition to your kitchen!
                  High quality, beautifully made, great gift idea. Order yours today — you won't
                  regret it!”
                </p>
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  Before: no facts, no buyer, no practical block.
                </p>
              </div>
              <div>
                <p className="text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
                  “A hand-thrown stoneware dripper that brews a full 400 ml mug in one pour, with a
                  reusable stainless filter — nothing to restock. Three glaze colours; ships
                  gift-boxed. Hand-wash in two minutes.”
                </p>
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  After: same product, same length — but every sentence carries a fact.
                </p>
              </div>
            </div>
          </GuideCard>
        </GuideSection>
      </GuideArticle>

      <GuideCrossLinks current="descriptions" />
    </GuideShell>
  );
}
