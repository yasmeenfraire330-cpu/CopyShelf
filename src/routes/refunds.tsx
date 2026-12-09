import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { GUIDES } from "~/lib/guides";
import { LivingLogo } from "~/components/LivingLogo";
import { MobileMenu } from "~/components/MobileMenu";
import { SITE_URL, socialMeta } from "~/lib/social";

const REFUNDS_URL = `${SITE_URL}refunds`;
const PAGE_TITLE = "Refunds and Cancellations — CopyShelf";
const PAGE_DESCRIPTION =
  "Refunds and Cancellations for CopyShelf Pro: cancel any time, cancellation takes effect at the end of the billing period, and refunds are reviewed case by case.";

const PORTAL_URL = "https://billing.stripe.com/p/login/9B600kese5HZ21z1vH4ko00";

const LINK_CLASS =
  "font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200";

export const Route = createFileRoute("/refunds")({
  component: RefundsPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: REFUNDS_URL,
      }),
    ],
    links: [{ rel: "canonical", href: REFUNDS_URL }],
  }),
});

function RefundsPage() {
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
        <h1 className="text-3xl font-bold tracking-tight text-balance sm:text-4xl">
          Refunds and Cancellations
        </h1>
        <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
          Effective December 9, 2026.
        </p>

        <section className="mt-8 space-y-5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
          <h2 className="text-lg font-semibold">1. Cancelling Pro</h2>
          <p>
            CopyShelf Pro is $12 per month or $120 per year. You can cancel at any time through the{" "}
            <a href={PORTAL_URL} className={LINK_CLASS}>
              billing portal
            </a>{" "}
            or by emailing{" "}
            <a href="mailto:support@getcopyshelf.com" className={LINK_CLASS}>
              support@getcopyshelf.com
            </a>
            . Cancellation takes effect at the end of your current billing period. Pro remains active
            until that date, and your account then returns to the free plan.
          </p>
        </section>

        <section className="mt-8 space-y-5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
          <h2 className="text-lg font-semibold">2. Refund policy</h2>
          <p>
            Cancelling does not automatically create a refund for the current billing period. Yearly
            plans do not receive partial refunds for unused time.
          </p>

          <p>
            Refunds are reviewed case by case. Duplicate or accidental purchases will be refunded. If
            a CopyShelf problem prevents you from using Pro, email{" "}
            <a href="mailto:support@getcopyshelf.com" className={LINK_CLASS}>
              support@getcopyshelf.com
            </a>{" "}
            with the email address on your CopyShelf account and the date of the charge. We will
            review the request and reply within 1 business day, Monday through Friday.
          </p>
        </section>

        <section className="mt-8 space-y-5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
          <h2 className="text-lg font-semibold">3. How refunds are paid</h2>
          <p>
            Approved refunds are returned to the original payment method through Stripe. The time for
            the money to appear depends on your bank or card provider.
          </p>

          <p>
            If a full refund is issued for a Pro charge, Pro access for that purchase may end when the
            refund is processed.
          </p>
        </section>

        <section className="mt-8 space-y-5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">
          <h2 className="text-lg font-semibold">4. Contact</h2>
          <p>
            For billing questions, contact{" "}
            <a href="mailto:support@getcopyshelf.com" className={LINK_CLASS}>
              support@getcopyshelf.com
            </a>
            .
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
