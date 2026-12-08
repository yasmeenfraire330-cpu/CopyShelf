import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { GUIDES } from "~/lib/guides";
import { SITE_URL, socialMeta } from "~/lib/social";
import { LivingLogo } from "~/components/LivingLogo";

const TERMS_URL = `${SITE_URL}terms`;
const PAGE_TITLE = "CopyShelf terms — using the generator, Pro and cancellations";
const PAGE_DESCRIPTION =
  "The terms for using CopyShelf: what the generator does, who owns the copy it writes, CopyShelf Pro pricing and cancellation, and your responsibility for what you publish.";

export const Route = createFileRoute("/terms")({
  component: TermsPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: TERMS_URL }),
    ],
    links: [{ rel: "canonical", href: TERMS_URL }],
  }),
});

function TermsPage() {
  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <nav className="hidden items-center gap-6 text-sm font-medium text-slate-600 sm:flex dark:text-slate-300">
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#how-it-works">
              How it works
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#pricing">
              Pricing
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/faq">
              FAQ
            </a>
          </nav>
          <div className="flex items-center gap-2">
            <AccountMenu compact />
            <a
              href="/#generator"
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white sm:px-3.5 transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
            >
              <span className="hidden sm:inline">Try the generator</span>
              <span className="sm:hidden">Generate</span>
            </a>
          </div>
        </div>
      </header>

      <main>
        <div className="mx-auto max-w-3xl px-5 py-12 sm:py-16">
          <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase dark:text-emerald-300">
            Legal
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Terms of use
          </h1>
          <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
            Last updated 28 November 2026. By using CopyShelf you agree to these
            terms. CopyShelf is in beta, and the generator, limits and pricing on
            this page describe the product as it is today.
          </p>

          <section className="mt-10 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">What CopyShelf does</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              CopyShelf writes listing copy from the product notes you give it: a
              title of 60 characters or fewer, exactly five benefit bullets, a
              60–150-word description, and an SEO meta description of 155
              characters or fewer. It writes from your notes only, and is
              instructed not to invent specifications, materials, sizes,
              certifications, ingredients, awards, guarantees, shipping times or
              prices.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">Your copy, your responsibility</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              The copy is yours, written from your own product details. You may use
              it in your store, your ads, or anywhere else you sell, with no extra
              licence or royalty from CopyShelf. You are responsible for what your
              listing claims — read the copy before you publish it, because it is
              only as true as the notes you gave. Do not leave in claims you
              cannot stand behind, including health, performance or environmental
              claims you have not stated.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">Free use and limits</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              CopyShelf generates on an account: sign in or create a free account
              and your account gets 1 free generation per account, ever — not per
              day. Once that generation has succeeded, the account shows as used
              up. One click of “Generate listing copy” that returns a full set
              counts as one generation, and regenerating counts again. Only
              successful generations count against the allowance: if the writing
              service fails or its reply doesn’t meet the format rules, nothing is
              counted and your credit is still there.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">CopyShelf Pro</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              CopyShelf Pro is $12 a month, or $120 a year (two months free). Pro
              raises your account to 100 generations a day, and history is on
              every account.{" "}
              Checkout runs on Stripe&apos;s own hosted page. You must be signed in
              before paying, so the purchase attaches to your account. One active
              Pro subscription per customer: if you already hold Pro, you will not
              be offered a second checkout.
            </p>
            <p className="mt-3 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Cancel any time using{" "}
              <a href="https://billing.stripe.com/p/login/9B600kese5HZ21z1vH4ko00" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                Manage or cancel Pro
              </a>{" "}
              in the Stripe billing portal. Pro stays active until the end of the current billing
              period, then your account returns to the free tier. You can also write to{" "}
              <a href="mailto:support@getcopyshelf.com" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                support@getcopyshelf.com
              </a>
              . See{" "}
              <a href="/refunds" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                Refunds and cancellations
              </a>
              .
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">Fair use</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Do not use CopyShelf to mislead buyers, to generate copy for products
              you do not sell, or to abuse the generator or rate limits. We may
              limit or close accounts that do.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">Contact</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Questions about these terms:{" "}
              <a href="mailto:support@getcopyshelf.com" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                support@getcopyshelf.com
              </a>
              . See also the{" "}
              <a href="/privacy" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                privacy policy
              </a>
              .
            </p>
          </section>
        </div>
      </main>

      <footer className="border-t border-slate-200 dark:border-white/10">
        <div className="mx-auto max-w-6xl px-5 py-8 text-sm text-slate-500 dark:text-slate-400">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="font-semibold text-slate-700 dark:text-slate-200">
              CopyShelf — product copy for small stores
            </p>
            <p>© {new Date().getFullYear()} CopyShelf · In beta</p>
          </div>
          <nav className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
            {GUIDES.map((guide) => (
              <a key={guide.id} href={guide.href} className="transition hover:text-slate-700 dark:hover:text-slate-200">
                {guide.title}
              </a>
            ))}
            <a href="/#pricing" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Pricing
            </a>
            <a href="/faq" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              FAQ
            </a>
            <a href="/privacy" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Privacy
            </a>
            <a href="/terms" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Terms
            </a>
            <a href="/refunds" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Refunds
            </a>
            <a href="/support" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Support
            </a>
            <a href="/brand" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Brand
            </a>
            <a href="mailto:support@getcopyshelf.com" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Contact
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
