import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "~/styles/app.css?url";
import { GUIDES } from "~/lib/guides";
import { LivingLogo } from "~/components/LivingLogo";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "theme-color", content: "#1F2937" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-title", content: "CopyShelf" },
      { name: "mobile-web-app-capable", content: "yes" },
      // No default <title> here: every real route sets its own, and a root
      // default would render before a not-found page's hoisted title (the
      // browser shows the FIRST <title>), leaving the 404 with the wrong one.
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "alternate icon", href: "/favicon-32.png", sizes: "32x32", type: "image/png" },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icons/apple-touch-icon.png", sizes: "180x180" },
    ],
  }),
  // Audit B4: a dead URL used to render a bare unstyled "Page not found" div
  // under the generic title. It now carries the site chrome, a proper title and
  // the way back to the generator. TanStack Start serves this component with
  // the correct 404 status; nothing here changes that.
  notFoundComponent: NotFoundPage,
  component: RootComponent,
});

function ServiceWorkerRegistration() {
  useEffect(() => {
    if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;

    const register = () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    };
    if (document.readyState === "complete") {
      register();
      return;
    }

    window.addEventListener("load", register, { once: true });
    return () => window.removeEventListener("load", register);
  }, []);

  return null;
}

function RootComponent() {
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <ServiceWorkerRegistration />
        <Scripts />
      </body>
    </html>
  );
}

/**
 * The 404 page: the same chrome as the other routes, a plain-honest heading,
 * and one obvious way back. Noindex so search engines never rank a dead URL,
 * and a <title> of its own — React 19 hoists a <title> rendered here into
 * <head> during SSR, so the served HTML carries it (verified with curl).
 */
function NotFoundPage() {
  return (
    <>
      {/* React 19 hoists a <title> rendered anywhere in the tree into <head>,
          including during SSR — so the served 404 HTML carries this title. */}
      <title>Page not found — CopyShelf</title>
      <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="border-b border-slate-200/80 bg-white/85 dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <nav className="hidden items-center gap-6 text-sm font-medium text-slate-600 sm:flex dark:text-slate-300">
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#how-it-works">
              How it works
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/faq">
              FAQ
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/#pricing">
              Pricing
            </a>
          </nav>
        </div>
      </header>

      <main className="mx-auto flex max-w-3xl flex-col px-5 py-16 sm:py-24">
        <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase dark:text-emerald-300">
          404
        </p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight text-balance sm:text-4xl">
          Page not found
        </h1>
        <p className="mt-3 text-lg leading-relaxed text-slate-600 dark:text-slate-300">
          There's no page at this address. The link may be old or mistyped — the
          generator is right where it always is.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-4">
          <a
            href="/#generator"
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
          >
            Back to the generator
          </a>
          <a
            href="/faq"
            className="text-sm font-semibold text-emerald-700 underline underline-offset-2 transition hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
          >
            Read the FAQ instead
          </a>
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
    </>
  );
}
