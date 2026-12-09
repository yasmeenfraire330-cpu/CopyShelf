import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { AccountMenu } from "~/components/AccountMenu";
import { MobileMenu } from "~/components/MobileMenu";
import { GUIDES } from "~/lib/guides";
import { SITE_URL, socialMeta } from "~/lib/social";
import { LivingLogo } from "~/components/LivingLogo";

const FAQ_URL = `${SITE_URL}faq`;
const PAGE_TITLE = "CopyShelf FAQ — what it does, pricing, limits and your data";
const PAGE_DESCRIPTION =
  "What CopyShelf produces, what it costs, what the free tier includes, what counts as a generation, how your data is handled, and how to cancel.";

export const Route = createFileRoute("/faq")({
  component: FaqPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: FAQ_URL }),
    ],
    links: [{ rel: "canonical", href: FAQ_URL }],
  }),
});

/**
 * Every answer here describes only what CopyShelf does today, as built — no
 * planned features stated as live, no invented metrics, testimonials or
 * guarantees. The numbers (60/5/60–150/155, 1 per account, 100/day,
 * $12/month) are the same ones enforced in src/lib/generator.ts,
 * src/lib/rate-limit.ts and src/lib/accounts/quota.ts.
 */
const FAQS: { question: string; answer: ReactNode }[] = [
  {
    question: "What does CopyShelf do?",
    answer: (
      <>
        <p>
          You type what you know about a product — its name, an optional category, your raw notes
          (messy is fine), an optional target customer — and pick one of four tones. CopyShelf
          writes four blocks of listing copy from that: a product title (at most 60 characters),
          exactly five benefit bullets, a 60–150-word description, and an SEO meta description (at
          most 155 characters).
        </p>
        <p className="mt-3">
          Each block has its own copy button, so you can paste the parts straight into Shopify,
          Etsy, Amazon or your own store — anywhere you fill in a title, bullets, a description and
          a meta description.
        </p>
      </>
    ),
  },
  {
    question: "What counts as one generation?",
    answer: (
      <>
        <p>
          One click of “Generate listing copy” that comes back with a full set — title, five
          bullets, description and meta description — is one generation. Regenerating writes a
          fresh version and counts again.
        </p>
        <p className="mt-3">
          For signed-in accounts, only successful generations count against the allowance: if
          the writing service fails or its reply doesn’t meet the format rules, nothing is counted
          and your credit is still there.
        </p>
      </>
    ),
  },
  {
    question: "How much does it cost?",
    answer: (
      <>
        <p>
          The generator is free to try with an account — 1 free generation per account, no card
          needed. CopyShelf Pro is <strong>$12/month</strong> (or $120/year — two months free) and
          adds a far higher allowance: 100 generations a day, against the free tier’s one generation
          per account. History is on every account — a free account keeps the one result it generated.{" "}
          Checkout runs on Stripe’s own hosted page, and you’re sent back to CopyShelf after paying.
        </p>
        <p className="mt-3">
          <a href="/#pricing" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
            See the full pricing section on the home page →
          </a>
        </p>
      </>
    ),
  },
  {
    question: "What do I get without paying?",
    answer: (
      <>
        <p>
          With a free account: 1 free generation per account, ever — not per day. Once that
          generation has succeeded, the account shows as used up. CopyShelf Pro raises that to
          100 a day. When you reach a limit, you’re told so plainly; the Pro allowance resets on
          its own each day.
        </p>
        <p className="mt-3">
          The generator is the same on every tier — same four blocks, same length rules. What Pro
          adds is the higher allowance: 100 generations a day. History is on every account; a free
          account keeps the one result it generated.
        </p>
      </>
    ),
  },
  {
    question: "Do I need an account?",
    answer: (
      <p>
        Yes — the free credit lives on an account, so CopyShelf asks you to sign in or create one
        (email + password) before generating. Creating it is free and no card is needed, and your
        account gets 1 free generation. Signing in also saves that result, so you can reopen it in
        History whenever you want.
      </p>
    ),
  },
  {
    question: "What happens to my data?",
    answer: (
      <>
        <p>
          If you’re signed in, each generation you make is stored on your account so you can
          revisit and copy it again from your{" "}
          <a href="/history" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
            saved-history page
          </a>
          . Accounts use email and password — there’s no social login.
        </p>
        <p className="mt-3">
          Payments run through Stripe's hosted checkout, so card details never touch CopyShelf. Pro
          is tied to the account you sign in with: checkout opens for your signed-in account, and
          the payment binds to that account.
        </p>
      </>
    ),
  },
  {
    question: "Will it invent details about my product?",
    answer: (
      <p>
        No. The generator uses only what you give it. It’s instructed not to invent
        specifications, materials, sizes, certifications, ingredients, awards, guarantees,
        shipping times or prices, and not to add health, performance or environmental claims you
        haven’t stated. If your notes are thin, it stays general rather than fabricating detail.
        You know your product best — read the copy before you publish, because you’re responsible
        for what your listing claims.
      </p>
    ),
  },
  {
    question: "Can I use the copy commercially?",
    answer: (
      <p>
        Yes — it’s your copy, written from your own product details. Use it in your store, your
        ads or anywhere else you sell. No extra licence or royalty from CopyShelf, and no claim on
        your listing from us. (What you must not do is leave claims in it that you can’t stand
        behind — the copy is only as true as the notes you gave.)
      </p>
    ),
  },
  {
    question: "Is the example on the home page real output?",
    answer: (
      <p>
        It’s a fixed example, and it’s labelled as one — written up front to show the exact format
        CopyShelf produces (the same four blocks, held to the same length rules). It wasn’t
        generated live. Live generation happens only in the generator itself, from the notes you
        type in.
      </p>
    ),
  },
  {
    question: "Can I import a CSV or connect my store?",
    answer: (
      <p>
        Not yet. This is the first version: one product at a time, copy you paste yourself. Bulk
        import and store integrations aren’t built.
      </p>
    ),
  },
  {
    question: "How do I cancel CopyShelf Pro?",
    answer: (
      <p>
        <a href="https://billing.stripe.com/p/login/9B600kese5HZ21z1vH4ko00" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
          Manage or cancel Pro
        </a>{" "}
        in the Stripe billing portal. Pro stays active until the end of the current billing period,
        then your account returns to the free tier’s allowance of 1 free generation per account. You
        can also email{" "}
        <a href="mailto:support@getcopyshelf.com" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
          support@getcopyshelf.com
        </a>
        . See{" "}
        <a href="/refunds" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
          Refunds and cancellations
        </a>
        .
      </p>
    ),
  },
];

function FaqPage() {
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
            {GUIDES.map((guide) => (
              <a
                key={guide.id}
                href={guide.href}
                className="hidden transition hover:text-slate-900 lg:inline dark:hover:text-white"
              >
                {guide.short}
              </a>
            ))}
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#pricing">
              Pricing
            </a>
          </nav>
          <MobileMenu
            links={[
              { label: "How it works", href: "/#how-it-works" },
              { label: "Pricing", href: "/#pricing" },
            ]}
          />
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
            Help
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            Frequently asked questions
          </h1>
          <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
            Straight answers about what CopyShelf does today, what it costs and how your data is
            handled. Every answer describes the product as it is right now.
          </p>
        </div>

        <div className="mx-auto max-w-3xl px-5 pb-14">
          {FAQS.map((item, index) => (
            <section key={index} className="border-t border-slate-200 py-6 first:border-t-0 dark:border-white/10">
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                {item.question}
              </h2>
              <div className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
                {item.answer}
              </div>
            </section>
          ))}

          <div className="mt-8 rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 dark:border-emerald-400/25 dark:bg-emerald-500/10">
            <h2 className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
              Question not answered here?
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-emerald-900/90 dark:text-emerald-100/90">
              Write to{" "}
              <a href="mailto:support@getcopyshelf.com" className="font-semibold underline underline-offset-2">
                support@getcopyshelf.com
              </a>{" "}
              and we’ll answer by email.
            </p>
            <a
              href="/#generator"
              className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 underline underline-offset-2 transition hover:text-emerald-900 dark:text-emerald-200 dark:hover:text-emerald-100"
            >
              Try the generator free
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </a>
          </div>
        </div>
      </main>

      <footer className="border-t border-slate-200 dark:border-white/10">
        <div className="mx-auto max-w-6xl px-5 py-8 text-sm text-slate-500 dark:text-slate-400">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p className="font-semibold text-slate-700 dark:text-slate-200">
              CopyShelf — product copy for small stores
            </p>
            <p>© {new Date().getFullYear()} CopyShelf</p>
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
              Privacy Policy
            </a>
            <a href="/terms" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Terms of Service
            </a>
            <a href="/refunds" className="transition hover:text-slate-700 dark:hover:text-slate-200">
              Refunds and Cancellations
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
