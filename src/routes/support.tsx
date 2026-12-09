import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { GUIDES } from "~/lib/guides";
import { LivingLogo } from "~/components/LivingLogo";
import { MobileMenu } from "~/components/MobileMenu";
import { SITE_URL, socialMeta } from "~/lib/social";

const SUPPORT_URL = `${SITE_URL}support`;
const PAGE_TITLE = "Support — CopyShelf";
const PAGE_DESCRIPTION = "Contact CopyShelf support and get a first reply within 1 business day, Monday–Friday.";

export const Route = createFileRoute("/support")({
  component: SupportPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: SUPPORT_URL,
      }),
    ],
    links: [{ rel: "canonical", href: SUPPORT_URL }],
  }),
});

function SupportPage() {
  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="border-b border-slate-200/80 bg-white/85 dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <MobileMenu
            links={[
              { label: "How it works", href: "/#how-it-works" },
              { label: "Pricing", href: "/#pricing" },
              { label: "FAQ", href: "/faq" },
            ]}
          />
          <div className="flex items-center gap-2">
            <AccountMenu compact />
            <a
              href="/#generator"
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
            >
              Generate
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-12 sm:py-16">
        <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase dark:text-emerald-300">Help</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-balance sm:text-4xl">CopyShelf support</h1>
        <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
          Tell us what went wrong, or ask a question about your account and saved copy.
        </p>

        <section className="mt-10 border-t border-slate-200 py-6 dark:border-white/10">
          <h2 className="text-lg font-semibold">Email us</h2>
          <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
            Write to{" "}
            <a
              href="mailto:support@getcopyshelf.com"
              className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
            >
              support@getcopyshelf.com
            </a>
            .
          </p>
          <p className="mt-3 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
            You will receive a first reply within <strong>1 business day, Monday–Friday</strong>.
          </p>
        </section>

        <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
          <h2 className="text-lg font-semibold">Billing and refunds</h2>
          <p className="mt-2 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
            For how cancellations and refunds work, see{" "}
            <a
              href="/refunds"
              className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
            >
              Refunds and cancellations
            </a>
            .
          </p>
        </section>

        <section className="mt-2 border-t border-slate-200 py-6 dark:border-white/10">
          <h2 className="text-lg font-semibold">What to include in a report</h2>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-slate-700 marker:text-slate-500 dark:text-slate-300 dark:marker:text-slate-400">
            <li>The email address on your CopyShelf account.</li>
            <li>What you did, step by step.</li>
            <li>What happened, including any error message you saw.</li>
            <li>Roughly when it happened, with your time zone if you know it.</li>
          </ul>
          <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm leading-relaxed text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
            Do not include your password, API keys or card details.
          </p>
        </section>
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
          </nav>
        </div>
      </footer>
    </div>
  );
}
