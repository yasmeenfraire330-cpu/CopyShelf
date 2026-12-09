import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { LivingLogo } from "~/components/LivingLogo";
import { MobileMenu } from "~/components/MobileMenu";
import { GUIDES } from "~/lib/guides";
import { SITE_URL, socialMeta } from "~/lib/social";

const BRAND_URL = `${SITE_URL}brand`;
const PAGE_TITLE = "CopyShelf brand assets — logo and embeds";
const PAGE_DESCRIPTION =
  "CopyShelf's logo files at permanent URLs: the animated living logo (SVG) and static PNG versions, with copy-paste embed snippets for directories and press.";

export const Route = createFileRoute("/brand")({
  component: BrandPage,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: BRAND_URL }),
    ],
    links: [{ rel: "canonical", href: BRAND_URL }],
  }),
});

const LIVING_LOGO_URL = `${SITE_URL}living-logo.svg`;
const LOGO_CS_URL = `${SITE_URL}logo-cs.png`;
const LOGO_CS_TRANSPARENT_URL = `${SITE_URL}logo-cs-transparent.png`;

/** One-line embed snippet per asset, shown as selectable plain text. */
const LIVING_LOGO_EMBED = `<img src="${LIVING_LOGO_URL}" alt="CopyShelf logo" width="256" height="256">`;
const LOGO_CS_EMBED = `<img src="${LOGO_CS_URL}" alt="CopyShelf logo" width="256" height="256">`;
const LOGO_CS_TRANSPARENT_EMBED = `<img src="${LOGO_CS_TRANSPARENT_URL}" alt="CopyShelf logo" width="256" height="256">`;

function AssetLinks({ url, embed }: { url: string; embed: string }) {
  return (
    <div className="mt-4 space-y-2">
      <code className="block break-all rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700 dark:bg-slate-900 dark:text-slate-300">
        {url}
      </code>
      <code className="block break-all rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700 dark:bg-slate-900 dark:text-slate-300">
        {embed}
      </code>
    </div>
  );
}

function BrandPage() {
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
                        { label: "Who it's for", href: "/#who-its-for" },
                        { label: "Pricing", href: "/#pricing" },
                        { label: "FAQ", href: "/faq" },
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
          <h1 className="text-3xl font-bold tracking-tight text-balance sm:text-4xl">Brand assets</h1>
          <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
            CopyShelf brand assets for directories and press.
          </p>
        </div>

        <div className="mx-auto max-w-3xl px-5 pb-16">
          <section className="rounded-2xl border border-slate-200 p-6 sm:p-8 dark:border-white/10">
            <div className="flex justify-center py-6">
              <LivingLogo className="h-44 w-44 sm:h-56 sm:w-56" />
            </div>
            <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
              Living logo — animated SVG
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              A 4-second loop: messy notes resolve into the CopyShelf mark. Dark-mode aware,
              honors reduced-motion.
            </p>
            <AssetLinks url={LIVING_LOGO_URL} embed={LIVING_LOGO_EMBED} />
          </section>

          <div className="mt-6 grid gap-6 sm:grid-cols-2">
            <section className="rounded-2xl border border-slate-200 p-6 dark:border-white/10">
              <div className="flex justify-center py-6">
                <img src="/logo-cs.png" alt="CopyShelf logo" width={128} height={128} loading="lazy" decoding="async" className="h-24 w-24" />
              </div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Logo chip — PNG, 512px
              </h2>
              <AssetLinks url={LOGO_CS_URL} embed={LOGO_CS_EMBED} />
            </section>

            <section className="rounded-2xl border border-slate-200 p-6 dark:border-white/10">
              <div className="flex justify-center py-6">
                <div className="rounded-xl bg-slate-100 p-2 dark:bg-slate-900">
                  <img
                    src="/logo-cs-transparent.png"
                    alt="CopyShelf logo"
                    width={128}
                    height={128}
                    loading="lazy"
                    decoding="async"
                    className="h-24 w-24"
                  />
                </div>
              </div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                Logo, transparent — PNG, 512px
              </h2>
              <AssetLinks url={LOGO_CS_TRANSPARENT_URL} embed={LOGO_CS_TRANSPARENT_EMBED} />
            </section>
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
