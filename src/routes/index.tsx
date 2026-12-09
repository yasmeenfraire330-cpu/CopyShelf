import { useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { ExampleOutput } from "~/components/ExampleOutput";
import { Generator } from "~/components/Generator";
import { AccountMenu } from "~/components/AccountMenu";
import { CheckoutButton } from "~/components/CheckoutButton";
import { MobileMenu } from "~/components/MobileMenu";
import { GUIDES } from "~/lib/guides";
import { SITE_URL, socialMeta } from "~/lib/social";
import { currentUser, type SessionState } from "~/lib/accounts/server";
import { CHECKOUT_PAUSED, getBillingStatus, proPlanActionState } from "~/lib/billing";
import { LivingLogo } from "~/components/LivingLogo";

const PAGE_TITLE = "CopyShelf — Turn product notes into listing copy";
const PAGE_DESCRIPTION =
  "From messy product notes to paste-ready listing copy — title, 5 benefit bullets, description and SEO meta, in your tone. Free to try — one free generation per account.";

export const Route = createFileRoute("/")({
  component: Home,
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "index, follow" },
      { name: "theme-color", content: "#059669" },
      ...socialMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: SITE_URL }),
    ],
    links: [
      { rel: "canonical", href: SITE_URL },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "apple-touch-icon", href: "/og.png" },
    ],
  }),
});

const HERO_BENEFITS = [
  "Free to try",
  "No credit card required",
  "No complicated AI prompts",
];

const STEPS = [
  {
    title: "Paste what you already have",
    body: "Product name, a category if you have one, and your notes — supplier specs, a bullet list, or just plain sentences. Messy is fine.",
  },
  {
    title: "Pick the tone",
    body: "Confident and premium, friendly and casual, technical and precise, or playful. You can add words you want worked in.",
  },
  {
    title: "Copy each block into your store",
    body: "You get a title, five benefit bullets, a description and an SEO meta description — each with its own copy button.",
  },
];

const AUDIENCES = [
  {
    title: "Shopify and Etsy sellers",
    body: "You write your own listings and it's the part that eats the evening. CopyShelf gets you a first full draft in one pass.",
  },
  {
    title: "Makers and small studios",
    body: "You know the product inside out but the shop copy keeps getting postponed. Your own notes become a finished description.",
  },
  {
    title: "Stores tidying old listings",
    body: "Rewriting a listing you wrote two years ago? Feed in what the product is now and get copy in a consistent voice.",
  },
];

/** Feature cards — every claim here is live in the product today, verified. */
const FEATURES = [
  {
    title: "Four blocks from one pass",
    body: "A product title (60 characters or fewer), exactly five benefit bullets, a 60–150-word description and an SEO meta description (155 characters or fewer) — written together, in one tone.",
  },
  {
    title: "Copy buttons on every block",
    body: "Each block copies on its own with one click, so you can paste the parts straight into Shopify, Etsy, Amazon or your own store.",
  },
  {
    title: "Four tones, your words",
    body: "Confident and premium, friendly and casual, technical and precise, or playful — plus optional words you want worked into the copy.",
  },
  {
    title: "Works from messy notes",
    body: "No prompt writing. Supplier specs, a bullet list or plain sentences are all fine — you fill in a short form and press generate.",
  },
  {
    title: "Length rules enforced",
    body: "Every generation is checked against the length limits each marketplace actually shows, and retried automatically if a block breaks them.",
  },
  {
    title: "Honest output",
    body: "CopyShelf writes from your notes only — it won't invent specs, materials, certifications or claims you didn't give it. You stay in control of what your listing says.",
  },
];

/** Free-tier bullets for the pricing comparison — the limits as they actually run today. */
const FREE_BENEFITS = [
  "Real generation from your own notes — one free generation per account",
  "All four output blocks: title, 5 bullets, description, SEO meta — each with a copy button",
  "All four tones, plus optional words to include",
  "No credit card, no trial timer",
  "1 free generation per account — sign in or create a free account to use it",
];

/** Benefit bullets for the Pro plan card — each one live today, verified. */
const PRO_BENEFITS = [
  "Everything in Free — the same generator, the same four blocks and length rules, all four tones.",
  "Saved history is included on every account, including Free — every generation you make while signed in is kept to your account, ready to copy again from your history page.",
  "A far higher daily allowance — 100 generations a day, against the free tier's 1 generation per account — so long sessions and bigger catalogues don't stop mid-way.",
];

/** Header links for the mobile menu — the same four the desktop nav shows,
 * so Pricing and FAQ stay reachable below the `sm` breakpoint. */
const HEADER_LINKS = [
  { label: "How it works", href: "#how-it-works" },
  { label: "Who it's for", href: "#who-its-for" },
  { label: "Pricing", href: "#pricing" },
  { label: "FAQ", href: "/faq" },
];

/** Condensed FAQ for the landing page. Answers stay consistent with /faq — the
    full 11-question page is linked at the end of the section. */
const HOME_FAQS = [
  {
    question: "What does CopyShelf do?",
    answer:
      "You type what you know about a product — its name, an optional category, your raw notes (messy is fine) and an optional target customer — and pick one of four tones. CopyShelf writes four blocks of listing copy from that: a title, exactly five benefit bullets, a description and an SEO meta description, each with its own copy button.",
  },
  {
    question: "Do I need an account?",
    answer:
      "Yes — generation and saved history live on an account. Sign in or create a free account to use your 1 free generation per account — no card needed.",
  },
  {
    question: "What does Pro cost?",
    answer:
      "$12 a month, or $120 a year (two months free). Pro raises your account to 100 generations a day. History is on every account: a free account keeps the one result it generated.",
  },
  {
    question: "Will it invent details about my product?",
    answer:
      "No. The generator uses only what you give it and is instructed not to invent specifications, materials, certifications, claims or prices. If your notes are thin, it stays general rather than fabricating detail.",
  },
];

function Home() {
  // The `?welcome=1` param arrives from the Stripe-hosted checkout redirect after
  // a successful Pro payment. It is read once on mount (not via router search
  // state: the router's search middleware rewrites non-canonical params with a
  // 307, which would erase it before render) and kept in component state, so the
  // banner survives the URL cleanup below and stays up for this visit only.
  const [welcomeBanner, setWelcomeBanner] = useState(false);
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  /** The signed-in state at the moment of arrival — the banner reflects it honestly. */
  const [welcomeSession, setWelcomeSession] = useState<SessionState | null>(null);
  /** undefined = still checking, null = no payment link configured, string = link is live. */
  const [paymentLinkUrl, setPaymentLinkUrl] = useState<string | null | undefined>(undefined);
  /** Same lifecycle as paymentLinkUrl, for the optional yearly checkout link. */
  const [yearlyLinkUrl, setYearlyLinkUrl] = useState<string | null | undefined>(undefined);
  /**
   * The visitor's session for the pricing card (undefined = still resolving).
   * 2026-11-13 billing-safety fix (finding 2): a signed-in Pro holder must
   * never be shown a second buy affordance, so the card waits for this to
   * resolve — no buy buttons render until the session state is known.
   */
  const [pricingSession, setPricingSession] = useState<SessionState | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    getBillingStatus()
      .then((next) => {
        if (!cancelled) {
          setPaymentLinkUrl(next.paymentLinkUrl);
          setYearlyLinkUrl(next.yearlyLinkUrl);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPaymentLinkUrl(null);
          setYearlyLinkUrl(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    currentUser()
      .then((state) => {
        if (!cancelled) setPricingSession(state);
      })
      .catch(() => {
        if (!cancelled) {
          setPricingSession({ signedIn: false, user: null, accountsAvailable: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const proPlanAction = proPlanActionState({
    sessionLoading: pricingSession === undefined,
    signedIn: pricingSession?.signedIn === true,
    isPro: pricingSession?.user?.isPro === true,
  });

  // One-time welcome banner: shown when the visitor arrives with ?welcome=1,
  // then the param is removed from the address bar so a later refresh or a
  // shared link doesn't re-show it. Only the address bar changes — the banner
  // stays up for this visit (and only goes away on the next real navigation).
  // The banner content waits for the actual session state: what it says about
  // Pro depends on whether the account behind this visit is already flagged.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("welcome") !== "1") return;
    setWelcomeBanner(true);
    currentUser()
      .then((state) => setWelcomeSession(state))
      .catch(() => setWelcomeSession({ signedIn: false, user: null, accountsAvailable: false }));
    params.delete("welcome");
    const rest = params.toString();
    const cleaned =
      window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash;
    window.history.replaceState(null, "", cleaned);
  }, []);

  const showWelcomeBanner = welcomeBanner && !welcomeDismissed;

  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {showWelcomeBanner && (
        <div
          role="status"
          className="relative z-40 bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950"
        >
          <div className="mx-auto flex max-w-6xl items-start justify-between gap-3 px-5 py-3">
            {!welcomeSession ? (
              <p className="text-sm leading-relaxed font-medium">
                You're in — welcome to CopyShelf Pro. Checking your account…
              </p>
            ) : welcomeSession.signedIn && welcomeSession.user?.isPro ? (
              <p className="text-sm leading-relaxed font-medium">
                You're in — welcome to CopyShelf Pro. Your higher allowance is active and every
                generation you make is saved to your account.{" "}
                <a href="/history" className="font-bold underline underline-offset-2">
                  Open your saved history
                </a>
              </p>
            ) : welcomeSession.signedIn && welcomeSession.user ? (
              <p className="text-sm leading-relaxed font-medium">
                Thanks for choosing CopyShelf Pro! Your higher daily allowance switches on for{" "}
                {welcomeSession.user.email} as soon as we process the payment confirmation — usually
                within a few minutes. Saved history is included on every account. You can keep using
                the generator meanwhile.
              </p>
            ) : (
              <p className="text-sm leading-relaxed font-medium">
                You're in — welcome to CopyShelf Pro.{" "}
                <a href="/signin" className="font-bold underline underline-offset-2">
                  Sign in
                </a>{" "}
                with the account you used at checkout — Pro is tied to the account you sign in
                with, and your higher daily allowance switches on there. Saved history is included
                on every account.
              </p>
            )}
            <button
              type="button"
              onClick={() => setWelcomeDismissed(true)}
              aria-label="Dismiss welcome message"
              className="shrink-0 rounded-md p-1 transition hover:bg-white/15 dark:hover:bg-slate-950/10"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        </div>
      )}

      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="#top" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <nav className="hidden items-center gap-6 text-sm font-medium text-slate-600 sm:flex dark:text-slate-300">
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="#how-it-works">
              How it works
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="#who-its-for">
              Who it's for
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="#pricing">
              Pricing
            </a>
            <a className="transition hover:text-slate-900 dark:hover:text-white" href="/faq">
              FAQ
            </a>
          </nav>
          <MobileMenu links={HEADER_LINKS} />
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

      <main id="top">
        {/* ── Hero ──────────────────────────────────────────────────────────── */}
        <section className="relative overflow-hidden border-b border-slate-200/70 dark:border-white/10">
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(60rem_30rem_at_50%_-10rem,rgba(16,185,129,0.14),transparent)] dark:bg-[radial-gradient(60rem_30rem_at_50%_-10rem,rgba(16,185,129,0.18),transparent)]"
          />
          <div className="relative mx-auto max-w-6xl px-5 py-14 sm:py-20">
            <div className="grid gap-10 lg:grid-cols-2 lg:items-center">
            <div className="max-w-2xl">
              <span className="inline-flex items-center gap-2 rounded-full border border-emerald-600/20 bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-500/10 dark:text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
                1 free generation per account
              </span>
              <h1 className="mt-4 text-4xl leading-[1.1] font-bold tracking-tight text-balance sm:text-5xl">
                Better Product Listings. Less Time Writing.
              </h1>
              <p className="mt-4 max-w-xl text-lg leading-relaxed text-slate-600 dark:text-slate-300">
                Turn your rough product notes into professional product titles, five benefit
                bullets, product descriptions and SEO copy in seconds.
              </p>
              <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
                <a
                  href="#generator"
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-700 px-6 py-3.5 text-base font-semibold text-white shadow-sm transition hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
                >
                  Generate My Product Listing
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
                  </svg>
                </a>
                <a
                  href="#how-it-works"
                  className="inline-flex items-center justify-center rounded-xl border border-slate-300 px-5 py-3.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/5"
                >
                  See How It Works
                </a>
              </div>
              {/* Immediately visible benefits — badge-style row. */}
              <ul className="mt-6 flex flex-wrap gap-2" aria-label="What you get for free">
                {HERO_BENEFITS.map((benefit) => (
                  <li
                    key={benefit}
                    className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-sm dark:border-white/10 dark:bg-white/5 dark:text-slate-200"
                  >
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2.2}
                      className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                    {benefit}
                  </li>
                ))}
              </ul>
              <p className="mt-5 text-sm text-slate-500 dark:text-slate-400">
                The copy you get is written from your notes when you hit generate — the one
                pre-written thing on this page is the{" "}
                <a href="#example" className="underline decoration-dotted underline-offset-2 hover:text-emerald-700 dark:hover:text-emerald-300">example below</a>,
                clearly labelled as one.
              </p>
            </div>
            {/* Hero visual: a static preview of the four blocks, so the hero
                is not an empty gradient on the right. Labelled as an example,
                using the same candle example shown below. */}
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 dark:border-white/10 dark:bg-slate-900/60" aria-label="Example listing copy preview">
              <p className="text-xs font-semibold tracking-wider text-emerald-700 uppercase dark:text-emerald-300">
                Example output — not a live generation
              </p>
              <p className="mt-2 text-base font-semibold leading-snug">
                Hand-Poured Soy Candle — Cedar &amp; Bergamot, 35-Hour Burn
              </p>
              <ul className="mt-3 space-y-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                <li>• Cedar and bergamot fill the room without ever taking over.</li>
                <li>• About 35 hours of burn time from one 180ml tin.</li>
                <li>• Hand-poured in small batches in our Leeds studio.</li>
                <li>• The reusable tin suits a shelf, a desk or a bedside table.</li>
                <li>• Gift-boxed as standard, so it&apos;s ready to hand over as it is.</li>
              </ul>
              <p className="mt-3 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                Plus a 60–150-word description and an SEO meta description — the
                full example is below, with the notes it was written from.
              </p>
              <a href="#example" className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                See the full example
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              </a>
            </div>
            </div>
          </div>
        </section>

        {/* ── The working generator, right after the hero ────────────────────── */}
        <section className="mx-auto max-w-6xl border-b border-slate-200/70 px-5 py-12 sm:py-16 dark:border-white/10">
          <Generator />
        </section>

        {/* A clearly-labelled fixed example, so visitors can see the output format.
            Content and honesty rules live in ~/components/ExampleOutput +
            ~/lib/example-output. */}
        <div id="example" className="scroll-mt-24 border-b border-slate-200/70 dark:border-white/10">
          <ExampleOutput />
        </div>

        <section id="how-it-works" className="scroll-mt-20 border-b border-slate-200/70 bg-slate-50 dark:border-white/10 dark:bg-white/5">
          <div className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">How it works</h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              Three steps, one screen. You never have to write a prompt.
            </p>
            <ol className="mt-8 grid gap-5 sm:grid-cols-3">
              {STEPS.map((step, index) => (
                <li
                  key={step.title}
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:shadow dark:border-white/10 dark:bg-slate-900/60"
                >
                  <span className="grid h-8 w-8 place-items-center rounded-full bg-slate-900 text-sm font-bold text-white dark:bg-emerald-500 dark:text-slate-950">
                    {index + 1}
                  </span>
                  <h3 className="mt-3 text-base font-semibold">{step.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                    {step.body}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="who-its-for" className="border-b border-slate-200/70 dark:border-white/10">
          <div className="mx-auto max-w-6xl scroll-mt-20 px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Who it's for</h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              CopyShelf is built for people selling on their own — not for agencies managing hundreds
              of products.
            </p>
            <div className="mt-8 grid gap-5 sm:grid-cols-3">
              {AUDIENCES.map((item) => (
                <div
                  key={item.title}
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:shadow dark:border-white/10 dark:bg-slate-900/60"
                >
                  <h3 className="text-base font-semibold">{item.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                    {item.body}
                  </p>
                </div>
              ))}
            </div>

            <div className="mt-6 grid gap-5 md:grid-cols-2">
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-5 dark:border-emerald-400/25 dark:bg-emerald-500/10">
                <h3 className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
                  What it does
                </h3>
                <ul className="mt-2 space-y-1.5 text-sm text-emerald-900/90 dark:text-emerald-100/90">
                  <li>• Writes four blocks at once: title, 5 bullets, description, SEO meta.</li>
                  <li>• Follows the length limits each marketplace actually shows.</li>
                  <li>• Keeps your tone consistent across a whole catalogue of drafts.</li>
                </ul>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-white/10 dark:bg-slate-900/60">
                <h3 className="text-sm font-semibold">What it won't do</h3>
                <ul className="mt-2 space-y-1.5 text-sm text-slate-600 dark:text-slate-300">
                  <li>• Invent specs, materials, sizes, certifications or prices you didn't give it.</li>
                  <li>• Add health, performance or "eco" claims you haven't stated.</li>
                  <li>• Import a CSV or talk to your store — not yet; this is the first version.</li>
                </ul>
              </div>
            </div>
          </div>
        </section>

        {/* ── Features and benefits ─────────────────────────────────────────── */}
        <section id="features" className="scroll-mt-20 bg-slate-50 dark:bg-white/5">
          <div className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
              Features and benefits
            </h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              Everything here is live in the product today — no roadmap items dressed up as
              features.
            </p>
            <div className="mt-8 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {FEATURES.map((feature) => (
                <div
                  key={feature.title}
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:shadow dark:border-white/10 dark:bg-slate-900/60"
                >
                  <span className="grid h-9 w-9 place-items-center rounded-lg bg-emerald-50 ring-1 ring-emerald-600/20 ring-inset dark:bg-emerald-500/10 dark:ring-emerald-400/25">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.8}
                      className="h-4.5 w-4.5 text-emerald-700 dark:text-emerald-300"
                      aria-hidden
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  </span>
                  <h3 className="mt-3 text-base font-semibold">{feature.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                    {feature.body}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* ── Pricing: Free vs Pro ──────────────────────────────────────────── */}
        <section id="pricing" className="scroll-mt-20 border-t border-slate-200/70 dark:border-white/10">
          <div className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Pricing</h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              Start free, upgrade when your listings outgrow the free limits. One paid plan, one
              price — the same generator and saved history, with a higher daily limit on Pro.
            </p>

            <div className="mt-8 grid gap-5 md:grid-cols-2">
              {/* The free tier — what a visitor already has in their hands. */}
              <div className="flex flex-col rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8 dark:border-white/10 dark:bg-slate-900/60">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-lg font-bold">Free</h3>
                  <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-slate-300">
                    No card needed
                  </span>
                </div>
                <div className="mt-4 flex items-baseline gap-1.5">
                  <span className="text-4xl font-bold tracking-tight">$0</span>
                  <span className="text-sm text-slate-500 dark:text-slate-400">to try it, today</span>
                </div>
                <ul className="mt-5 space-y-2 text-sm text-slate-600 dark:text-slate-300">
                  {FREE_BENEFITS.map((benefit) => (
                    <li key={benefit} className="flex gap-2">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2.2}
                        className="mt-0.5 h-4 w-4 shrink-0 text-slate-400 dark:text-slate-500"
                        aria-hidden
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                      {benefit}
                    </li>
                  ))}
                </ul>
                <div className="mt-6 flex flex-col">
                  <a
                    href="#generator"
                    className="inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 px-5 py-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/5"
                  >
                    Try the free generator
                  </a>
                  <a
                    href="/signup"
                    className="mt-2 inline-flex items-center justify-center rounded-xl px-5 py-2.5 text-sm font-semibold text-emerald-700 underline-offset-2 transition hover:bg-emerald-50 hover:underline dark:text-emerald-300 dark:hover:bg-emerald-500/10"
                  >
                    Create a free account — 1 free generation, no card
                  </a>
                </div>
              </div>

              {/* The Pro plan — highlighted card, matching the page's emerald treatment. */}
              <div className="relative flex flex-col rounded-2xl border border-emerald-300 bg-white p-6 shadow-sm ring-1 ring-emerald-500/40 sm:p-8 dark:border-emerald-400/30 dark:bg-slate-900/60 dark:ring-emerald-400/30">
                <span className="absolute -top-3 left-6 rounded-full bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white shadow-sm dark:bg-emerald-500 dark:text-slate-950">
                  For stores that ship listings weekly
                </span>
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-lg font-bold">CopyShelf Pro</h3>
                </div>
                <div className="mt-4 flex items-baseline gap-1.5">
                  <span className="text-4xl font-bold tracking-tight">$12</span>
                  <span className="text-sm text-slate-500 dark:text-slate-400">/month</span>
                </div>
                <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                  or $120 billed annually — 2 months free
                </p>
                <ul className="mt-5 space-y-2 text-sm text-slate-600 dark:text-slate-300">
                  {PRO_BENEFITS.map((benefit) => (
                    <li key={benefit} className="flex gap-2">
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2.2}
                        className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                        aria-hidden
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                      </svg>
                      {benefit}
                    </li>
                  ))}
                </ul>
                <div className="mt-6 flex flex-col">
                  {proPlanAction === "active" ? (
                    // 2026-11-13 billing-safety fix (finding 2): a signed-in
                    // Pro holder sees their plan — never a second buy
                    // affordance. Exactly one active subscription per
                    // customer; plan changes go through the documented
                    // cancellation-and-switch process, not a second checkout.
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-400/30 dark:bg-emerald-500/10">
                      <p className="flex items-center gap-2 text-sm font-semibold text-emerald-800 dark:text-emerald-200">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} className="h-4 w-4" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                        You're on CopyShelf Pro
                      </p>
                      <p className="mt-1.5 text-sm leading-relaxed text-emerald-800/90 dark:text-emerald-300/90">
                        Your plan is active{pricingSession?.user?.email ? ` for ${pricingSession.user.email}` : ""} —
                        your higher daily allowance is switched on. Saved history is included on
                        every account.
                      </p>
                      <a
                        href="/history"
                        className="mt-3 inline-flex items-center justify-center rounded-xl bg-emerald-700 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
                      >
                        Open your saved history
                      </a>
                    </div>
                  ) : proPlanAction === "loading" ? (
                    // Session still resolving: no buy affordance renders at all
                    // (a Pro holder must not briefly see one during the check).
                    <button
                      type="button"
                      disabled
                      aria-disabled="true"
                      aria-label="Checking your CopyShelf plan"
                      className="inline-flex cursor-wait items-center justify-center gap-2 rounded-xl bg-emerald-600/40 px-5 py-3 text-sm font-semibold text-white dark:bg-emerald-500/30"
                    >
                      Checking your plan…
                    </button>
                  ) : CHECKOUT_PAUSED ? (
                    // Checkout pause (owner instruction, 2026-11-23): the
                    // flag in billing.ts forces both link URLs to null, so
                    // this branch is what renders. The control is disabled
                    // and carries no href anywhere in its subtree.
                    <>
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        className="inline-flex cursor-not-allowed items-center justify-center gap-2 rounded-xl bg-slate-200 px-5 py-3 text-sm font-semibold text-slate-600 dark:bg-white/10 dark:text-slate-400"
                      >
                        Get CopyShelf Pro
                      </button>
                      <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                        CopyShelf Pro checkout is paused. You can still use the free tier without a
                        card.
                      </p>
                    </>
                  ) : paymentLinkUrl ? (
                    <CheckoutButton
                      plan="monthly"
                      className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
                    >
                      Get CopyShelf Pro
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
                      </svg>
                    </CheckoutButton>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        className="inline-flex cursor-not-allowed items-center justify-center gap-2 rounded-xl bg-slate-200 px-5 py-3 text-sm font-semibold text-slate-600 dark:bg-white/10 dark:text-slate-400"
                      >
                        Get CopyShelf Pro
                      </button>
                      {paymentLinkUrl === null && (
                        <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                          Checkout isn't available right now. The free tier stays available.
                        </p>
                      )}
                    </>
                  )}
                  {proPlanAction === "buy" &&
                    (CHECKOUT_PAUSED ? (
                      // Paused: the yearly choice stays visible and clearly
                      // unavailable — it must not disappear, and it must not
                      // be a link.
                      <button
                        type="button"
                        disabled
                        aria-disabled="true"
                        className="mt-2 inline-flex cursor-not-allowed items-center justify-center gap-1.5 rounded-xl border border-slate-300 px-5 py-2.5 text-sm font-semibold text-slate-600 dark:border-white/15 dark:text-slate-500"
                      >
                        Prefer yearly? $120/year — 2 months free
                      </button>
                    ) : yearlyLinkUrl && paymentLinkUrl ? (
                      <CheckoutButton
                        plan="yearly"
                        className="mt-2 inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-600/30 px-5 py-2.5 text-sm font-semibold text-emerald-700 transition hover:border-emerald-600 hover:bg-emerald-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 dark:border-emerald-400/40 dark:text-emerald-300 dark:hover:bg-emerald-500/10"
                      >
                        Prefer yearly? $120/year — 2 months free
                      </CheckoutButton>
                    ) : null)}
                  {!CHECKOUT_PAUSED && (
                    <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
                      Checkout happens on Stripe's own hosted page; you're sent back here after
                      paying. One tip:{" "}
                      <a href="/signin" className="underline decoration-dotted underline-offset-2 hover:text-emerald-700 dark:hover:text-emerald-300">
                        sign in
                      </a>{" "}
                      first — checkout is opened for your account, and that's how your purchase
                      attaches to it and unlocks Pro's higher daily limit.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Guides — the practical, SEO-facing how-to pages. Each one embeds the generator. */}
        <section id="guides" className="scroll-mt-20 border-t border-slate-200/70 dark:border-white/10">
          <div className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">Guides</h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              Free, practical guides on writing the copy itself — each one useful on its own, with
              the generator built in.
            </p>
            <div className="mt-8 grid gap-5 sm:grid-cols-3">
              {GUIDES.map((guide) => (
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
          </div>
        </section>

        {/* ── FAQ highlights — the full 11-question page is linked at the end ── */}
        <section id="faq" className="scroll-mt-20 border-t border-slate-200/70 bg-slate-50 dark:border-white/10 dark:bg-white/5">
          <div className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
            <h2 className="text-2xl font-bold tracking-tight sm:text-3xl">
              Frequently asked questions
            </h2>
            <p className="mt-2 max-w-xl text-sm text-slate-600 dark:text-slate-300">
              The short version — every answer describes the product as it is right now.
            </p>
            <div className="mt-8 grid gap-5 md:grid-cols-2">
              {HOME_FAQS.map((item) => (
                <div
                  key={item.question}
                  className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-white/10 dark:bg-slate-900/60"
                >
                  <h3 className="text-base font-semibold">{item.question}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                    {item.answer}
                  </p>
                </div>
              ))}
            </div>
            <a
              href="/faq"
              className="mt-6 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700 transition hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200"
            >
              All 11 questions answered on the full FAQ page
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </a>
          </div>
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
              <a
                key={guide.id}
                href={guide.href}
                className="transition hover:text-slate-700 dark:hover:text-slate-200"
              >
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
