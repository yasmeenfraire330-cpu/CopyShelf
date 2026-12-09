import type { ReactNode } from "react";

import { AccountMenu } from "~/components/AccountMenu";
import { Generator } from "~/components/Generator";
import { MobileMenu } from "~/components/MobileMenu";
import { GUIDES, type GuideId } from "~/lib/guides";
import { LivingLogo } from "~/components/LivingLogo";

/** The one public address for the site — defined once in ~/lib/social. */
export { SITE_URL } from "~/lib/social";

/** Narrow reading width for guide prose, matching the landing page's spacing rhythm. */
export function GuideArticle({ children }: { children: ReactNode }) {
  return <div className="mx-auto max-w-3xl px-5 py-10 sm:py-12">{children}</div>;
}

/** An h2 section inside the article flow. */
export function GuideSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-10">
      <h2 className="text-xl font-bold tracking-tight text-slate-900 sm:text-2xl dark:text-white">
        {title}
      </h2>
      <div>{children}</div>
    </section>
  );
}

/** Body paragraph inside a GuideSection. */
export function GuideP({ children }: { children: ReactNode }) {
  return (
    <p className="mt-3 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300">{children}</p>
  );
}

/** Bulleted or numbered list of short items; pass JSX items for bold lead-ins. */
export function GuideList({ items, ordered = false }: { items: ReactNode[]; ordered?: boolean }) {
  if (ordered) {
    return (
      <ol className="mt-3 space-y-2.5">
        {items.map((item, index) => (
          <li
            key={index}
            className="flex gap-2.5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300"
          >
            <span
              aria-hidden
              className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-slate-900 text-[11px] font-bold text-white dark:bg-emerald-500 dark:text-slate-950"
            >
              {index + 1}
            </span>
            <span>{item}</span>
          </li>
        ))}
      </ol>
    );
  }
  return (
    <ul className="mt-3 space-y-2">
      {items.map((item, index) => (
        <li
          key={index}
          className="flex gap-2.5 text-[15px] leading-relaxed text-slate-700 dark:text-slate-300"
        >
          <span aria-hidden className="mt-2.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

/** Quiet bordered box for honesty notes ("examples are illustrative") and asides. */
export function GuideNote({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-400">
      {children}
    </p>
  );
}

/** Bordered card for worked examples (example titles, before/after pairs). */
export function GuideCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-slate-900/60">
      <p className="text-xs font-bold tracking-wide text-slate-500 uppercase dark:text-slate-400">
        {title}
      </p>
      <div className="mt-2">{children}</div>
    </div>
  );
}

/**
 * The embedded generator, presented the way the landing page presents it but with
 * a guide-specific lead-in paragraph instead of the generic one. The Generator
 * component supplies its own heading and the scroll anchor (#generator).
 */
export function GuideGeneratorSection({ intro }: { intro: ReactNode }) {
  return (
    <section className="border-y border-slate-200/70 bg-slate-50 py-12 sm:py-16 dark:border-white/10 dark:bg-white/5">
      <div className="mx-auto max-w-6xl px-5">
        <p className="max-w-2xl text-[15px] leading-relaxed text-slate-600 dark:text-slate-300">
          {intro}
        </p>
        <div className="mt-8">
          <Generator />
        </div>
      </div>
    </section>
  );
}

/** Links to the other two guides plus the pricing section — rendered at the foot of every guide. */
export function GuideCrossLinks({ current }: { current: GuideId }) {
  const others = GUIDES.filter((guide) => guide.id !== current);
  return (
    <section className="mx-auto max-w-3xl px-5 py-10 sm:py-12">
      <h2 className="text-xl font-bold tracking-tight sm:text-2xl">Keep reading</h2>
      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        {others.map((guide) => (
          <a
            key={guide.id}
            href={guide.href}
            className="group flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-emerald-300 hover:shadow dark:border-white/10 dark:bg-slate-900/60 dark:hover:border-emerald-400/40"
          >
            <h3 className="text-base font-semibold group-hover:text-emerald-700 dark:group-hover:text-emerald-300">
              {guide.title}
            </h3>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              {guide.blurb}
            </p>
            <span className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
              Read the guide
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                className="h-4 w-4"
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </span>
          </a>
        ))}
      </div>

      <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 dark:border-emerald-400/25 dark:bg-emerald-500/10">
        <h3 className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">Pricing</h3>
        <p className="mt-1.5 text-sm leading-relaxed text-emerald-900/90 dark:text-emerald-100/90">
          The generator works on an account — 1 free generation per account, no card
          needed. CopyShelf Pro is $12/month (or $120/year) and raises your account to 100
          generations a day. History is on every account.
        </p>
        <a
          href="/#pricing"
          className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 underline underline-offset-2 transition hover:text-emerald-900 dark:text-emerald-200 dark:hover:text-emerald-100"
        >
          See full pricing on the home page
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            className="h-4 w-4"
            aria-hidden
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </a>
      </div>
    </section>
  );
}

/**
 * Chrome shared by the guide pages: the site header (with the other guides in the
 * nav), the page heading block with its honesty note, and a footer that links
 * every guide plus pricing. The children are the page body.
 */
export function GuideShell({
  active,
  title,
  lede,
  note,
  children,
}: {
  active: GuideId;
  title: string;
  lede: string;
  /** Honesty note shown directly under the lede (e.g. "examples are illustrative"). */
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <nav className="hidden items-center gap-6 text-sm font-medium text-slate-600 lg:flex dark:text-slate-300">
            {GUIDES.map((guide) => (
              <a
                key={guide.id}
                href={guide.href}
                className={
                  guide.id === active
                    ? "font-semibold text-emerald-700 dark:text-emerald-300"
                    : "transition hover:text-slate-900 dark:hover:text-white"
                }
              >
                {guide.short}
              </a>
            ))}
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#pricing">
              Pricing
            </a>
          </nav>
          {/* The guide desktop nav only appears at `lg`, so the mobile menu
              must cover everything below it (audit E-D1: the guides had no
              mobile nav at all). Panel mirrors the desktop nav plus FAQ. */}
          <MobileMenu
            upTo="lg"
            links={[
              ...GUIDES.map((guide) => ({ label: guide.short, href: guide.href })),
              { label: "Pricing", href: "/#pricing" },
              { label: "FAQ", href: "/faq" },
            ]}
          />
          <div className="flex items-center gap-2">
            <AccountMenu compact />
            <a
              href="#generator"
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-sm font-semibold text-white sm:px-3.5 transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
            >
              <span className="hidden sm:inline">Try the generator</span>
              <span className="sm:hidden">Generate</span>
            </a>
          </div>
        </div>
      </header>

      <main>
        <GuideArticle>
          <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase dark:text-emerald-300">
            CopyShelf guide
          </p>
          <h1 className="mt-2 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
            {title}
          </h1>
          <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">{lede}</p>
          {note && <div className="mt-5">{note}</div>}
        </GuideArticle>
        {children}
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
              <a
                key={guide.id}
                href={guide.href}
                className="transition hover:text-slate-700 dark:hover:text-slate-200"
              >
                {guide.title}
              </a>
            ))}
            <a
              href="/#pricing"
              className="transition hover:text-slate-700 dark:hover:text-slate-200"
            >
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
