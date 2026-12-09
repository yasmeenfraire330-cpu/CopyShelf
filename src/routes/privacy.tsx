import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { GUIDES } from "~/lib/guides";
import { SITE_URL, socialMeta } from "~/lib/social";
import { LivingLogo } from "~/components/LivingLogo";

const PRIVACY_URL = `${SITE_URL}privacy`;
const PAGE_TITLE = "Privacy Policy — CopyShelf";
const PAGE_DESCRIPTION =
  "CopyShelf is a listing-copy generator for small stores. This page explains what we collect, why we collect it, and how to ask us to delete it.";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: PRIVACY_URL }),
    ],
    links: [{ rel: "canonical", href: PRIVACY_URL }],
  }),
});

function PrivacyPage() {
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
            Privacy Policy
          </h1>
          <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
            Effective December 9, 2026. CopyShelf is a listing-copy generator for small stores.
            This page explains what we collect, why we collect it, and how to ask us to delete it.
          </p>

          <section className="mt-10 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">1. What you type in</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              When you use the generator, you type in a product name, an optional
              category, your raw product notes, an optional target customer, a tone,
              and optional words to include. Those notes are sent to the AI writing
              service that produces the copy, and are used only to write that
              generation. CopyShelf does not add specifications, materials,
              certifications, claims or prices you did not give it.
            </p>
            <p className="mt-3 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Generations are made on a signed-in account: sign in or create a free
              account and your account gets 1 free generation, no card needed. Each
              generation you make is stored on your account so you can revisit and
              copy it again from your saved-history page.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">2. Your account</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Accounts use email and password — there is no social login. We store
              your email address and your saved generations, so the history page can
              show them back to you. We do not sell your email address, your product
              notes, or your saved generations.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">3. Payments</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Payments run through Stripe&apos;s hosted checkout, so card details never touch CopyShelf.
              Your Pro status is matched to your account by the Stripe customer and subscription IDs
              created for the account you were signed in to when you paid.
              CopyShelf does not store card numbers.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">4. Usage limits</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              CopyShelf generates on an account: 1 free generation per account, ever
              — not per day. Once that generation has succeeded, the account shows
              as used up. CopyShelf Pro raises that to 100 generations a day. When
              you reach a limit, you are told so plainly; the Pro allowance resets
              on its own each day.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">5. Deletion</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              To ask for your account and saved generations to be deleted, write to{" "}
              <a href="mailto:support@getcopyshelf.com" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                support@getcopyshelf.com
              </a>
              .
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">6. Changes to this policy</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              If this policy changes, the date at the top of this page changes too.
            </p>
          </section>

          <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
            <h2 className="text-lg font-semibold">7. Contact</h2>
            <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
              Questions about this policy or your data:{" "}
              <a href="mailto:support@getcopyshelf.com" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300">
                support@getcopyshelf.com
              </a>
              .
            </p>
          </section>

          <p className="mt-8 rounded-xl border border-slate-200 bg-slate-50 p-5 text-sm leading-relaxed text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
            CopyShelf at getcopyshelf.com is a product-listing copy tool. It is not
            affiliated with the clipboard manager of the same name.
          </p>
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
