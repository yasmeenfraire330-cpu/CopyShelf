import { useEffect, useRef, useState } from "react";

import { OutputCard, useCopyToClipboard } from "~/components/CopyControls";
import { CheckoutButton } from "~/components/CheckoutButton";
import { getBillingStatus, CHECKOUT_PAUSED } from "~/lib/billing";
import { allowanceExhausted } from "~/lib/generation-allowance";
import {
  DESCRIPTION_MAX_WORDS,
  DESCRIPTION_MIN_WORDS,
} from "~/lib/generation-core";
import {
  generateCopy,
  getGeneratorStatus,
  type GenerationFailure,
  type GenerationSuccess,
} from "~/lib/generator";
import { TONES, type CopyBlocks, type ToneId } from "~/lib/tones";
import { getMyUsage, type UsageState } from "~/lib/accounts/server";

type FormState = {
  productName: string;
  category: string;
  rawNotes: string;
  targetCustomer: string;
  tone: ToneId;
  includeWords: string;
};

const EMPTY_FORM: FormState = {
  productName: "",
  category: "",
  rawNotes: "",
  targetCustomer: "",
  tone: "confident",
  includeWords: "",
};

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

function ResultView({
  result,
  clipboard,
  onRegenerate,
  regenerating,
}: {
  result: GenerationSuccess;
  clipboard: ReturnType<typeof useCopyToClipboard>;
  onRegenerate: () => void;
  regenerating: boolean;
}) {
  const { copy } = result;
  const bulletsText = copy.bullets.map((bullet) => `- ${bullet}`).join("\n");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Your listing copy</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Written from your notes only — paste each block straight into your store.
          </p>
        </div>
        <button
          type="button"
          onClick={onRegenerate}
          disabled={regenerating}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-white/15 dark:bg-white/5 dark:text-slate-200 dark:hover:bg-white/10"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} className="h-3.5 w-3.5" aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" />
          </svg>
          {regenerating ? "Regenerating…" : "Regenerate"}
        </button>
      </div>

      <OutputCard
        title="Title"
        helper={`${String([...copy.title].length)}/60 characters`}
        copyKey="title"
        copyText={copy.title}
        clipboard={clipboard}
      >
        <p className="font-medium text-slate-900 dark:text-white">{copy.title}</p>
      </OutputCard>

      <OutputCard
        title="Benefit bullets"
        helper={`${String(copy.bullets.length)} of 5`}
        copyKey="bullets"
        copyText={bulletsText}
        clipboard={clipboard}
      >
        <ul className="space-y-1.5">
          {copy.bullets.map((bullet, index) => (
            <li key={index} className="flex gap-2">
              <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              <span>{bullet}</span>
            </li>
          ))}
        </ul>
      </OutputCard>

      <OutputCard
        title="Description"
        helper={`${String(result.analysis.descriptionWords)} words (target ${DESCRIPTION_MIN_WORDS}–${DESCRIPTION_MAX_WORDS})`}
        copyKey="description"
        copyText={copy.description}
        clipboard={clipboard}
      >
        <div className="space-y-2">
          {copy.description.split("\n\n").map((paragraph, index) => (
            <p key={index}>{paragraph}</p>
          ))}
        </div>
      </OutputCard>

      <OutputCard
        title="SEO meta description"
        helper={`${String([...copy.metaDescription].length)}/155 characters`}
        copyKey="meta"
        copyText={copy.metaDescription}
        clipboard={clipboard}
      >
        <p>{copy.metaDescription}</p>
      </OutputCard>

      <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-500">
        Written from the notes you gave us. Always read it before publishing — you know your product
        best, and you're responsible for what your listing claims.
      </p>
    </div>
  );
}

/**
 * The panel a signed-in FREE account sees when its one free generation is
 * spent, in place of the bare error. The wording is the owner's approved copy
 * (2026-11-25) — the server's spent refusal carries the same body — and the
 * price line is the real one. Checkout is paused, so the buy button renders
 * disabled with the paused line beneath it. A Pro account hitting its abuse
 * guard never sees this panel — it gets the plain message instead.
 */
function UpgradePanel({
  paymentLinkUrl,
}: {
  /** undefined = still fetching, null = checkout not connected, string = live link. */
  paymentLinkUrl: string | null | undefined;
}) {
  return (
    <div
      role="alert"
      className="rounded-xl border border-emerald-300 bg-emerald-50 p-5 dark:border-emerald-400/30 dark:bg-emerald-500/10"
    >
      <p className="text-base font-bold text-emerald-900 dark:text-emerald-200">
        Your free generation is used.
      </p>
      <p className="mt-1 text-sm leading-relaxed text-emerald-900/90 dark:text-emerald-100/90">
        You've used your one free generation. You can still view your saved result in History.
      </p>
      <a
        href="/history"
        className="mt-2 inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-800 underline underline-offset-2 transition hover:text-emerald-900 dark:text-emerald-200 dark:hover:text-white"
      >
        View in History
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-3.5 w-3.5" aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
        </svg>
      </a>
      <p className="mt-4 text-sm font-semibold text-emerald-900 dark:text-emerald-100">
        CopyShelf Pro — $12/month: 100 generations a day.
      </p>
      {paymentLinkUrl ? (
        <CheckoutButton
          plan="monthly"
          className="mt-3 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-700 px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
        >
          Upgrade to CopyShelf Pro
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
            className="mt-3 inline-flex cursor-not-allowed items-center justify-center rounded-xl bg-emerald-200 px-5 py-3 text-sm font-semibold text-emerald-800/70 dark:bg-emerald-500/20 dark:text-emerald-200/70"
          >
            Upgrade to CopyShelf Pro
          </button>
          {paymentLinkUrl === null && (
            <p className="mt-2 text-xs text-emerald-900/80 dark:text-emerald-100/80">
              {CHECKOUT_PAUSED
                ? "CopyShelf Pro checkout is paused. You can still use the free tier without a card."
                : "Checkout isn't available right now. Your allowance resets on its own; nothing else to do meanwhile."}
            </p>
          )}
        </>
      )}
    </div>
  );
}

const KNOWN_FAILURE_CODES: ReadonlyArray<GenerationFailure["code"]> = [
  "not_configured",
  "model_error",
  "bad_output",
  "timeout",
  "invalid_input",
  "rate_limited",
  "account_cap",
  "signin_required",
];

/**
 * Turn a thrown request error into something safe to render. Server functions that
 * answer with a non-2xx status throw their body as the error message, so a refusal
 * we produced ourselves (a rate-limit message) is read back out; anything else —
 * an unreadable body, a proxy error page, a stack trace — becomes plain copy.
 */
function errorToFailure(error: unknown): GenerationFailure {
  const raw = error instanceof Error ? error.message : "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const record = parsed as {
        code?: unknown;
        message?: unknown;
        used?: unknown;
        cap?: unknown;
        isPro?: unknown;
        freeCredit?: unknown;
      };
      if (
        typeof record.code === "string" &&
        KNOWN_FAILURE_CODES.includes(record.code as GenerationFailure["code"]) &&
        typeof record.message === "string" &&
        record.message.trim()
      ) {
        const failure: GenerationFailure = {
          ok: false,
          code: record.code as GenerationFailure["code"],
          message: record.message.trim(),
        };
        // The account-cap refusal carries the caller's own day numbers and plan
        // so the UI can pick the upgrade panel without a second round-trip.
        if (typeof record.used === "number" && Number.isFinite(record.used)) {
          failure.used = record.used;
        }
        if (typeof record.cap === "number" && Number.isFinite(record.cap)) {
          failure.cap = record.cap;
        }
        if (typeof record.isPro === "boolean") {
          failure.isPro = record.isPro;
        }
        // The server's verdict on the free credit rides the refusal too — the
        // "still available" line renders only on `released`, never on a
        // missing or malformed field.
        if (
          record.freeCredit === "released" ||
          record.freeCredit === "spent" ||
          record.freeCredit === "busy" ||
          record.freeCredit === "unknown"
        ) {
          failure.freeCredit = record.freeCredit;
        }
        return failure;
      }
    }
  } catch {
    // Not our JSON — fall through to the generic message below.
  }
  return {
    ok: false,
    code: "model_error",
    message: "Something went wrong while writing your copy. Please try again in a moment.",
  };
}

export function Generator() {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [status, setStatus] = useState<{ configured: boolean } | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<CopyBlocks | null>(null);
  const [successMeta, setSuccessMeta] = useState<GenerationSuccess["analysis"] | null>(null);
  const [failure, setFailure] = useState<GenerationFailure | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastSubmitted, setLastSubmitted] = useState<FormState | null>(null);
  /**
   * Today's count for the signed-in account (null = signed out, or not yet
   * loaded, or uncountable — in every one of those the counter shows nothing).
   */
  const [usage, setUsage] = useState<UsageState | null>(null);
  /**
   * The Stripe payment link for the upgrade panel, fetched only when a free
   * account actually hits its cap — undefined = still fetching, null = checkout
   * not connected yet. Same source the pricing card's Buy button uses.
   */
  const [upgradeLink, setUpgradeLink] = useState<string | null | undefined>(undefined);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const clipboard = useCopyToClipboard();

  useEffect(() => {
    let cancelled = false;
    getGeneratorStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => {
        if (!cancelled) setStatusError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getMyUsage()
      .then((next) => {
        // A signed-out answer is kept as-is ({ signedIn: false }): the anonymous
        // cap message needs to know the visitor could sign up. Only a failed
        // lookup becomes null — unknown session, so nothing session-dependent renders.
        if (!cancelled) setUsage(next);
      })
      .catch(() => {
        if (!cancelled) setUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Signing out in place (header menu) must clear session-aware UI immediately:
  // the counter belongs to the account, not the browser tab.
  useEffect(() => {
    const onSignedOut = () => setUsage({ signedIn: false, isPro: false, used: 0, cap: 0 });
    window.addEventListener("copyshelf:signed-out", onSignedOut);
    return () => window.removeEventListener("copyshelf:signed-out", onSignedOut);
  }, []);

  // The upgrade panel needs the same checkout link the Buy button uses. Fetched
  // once, only when the capped state actually appears.
  useEffect(() => {
    if (failure?.code !== "account_cap" || failure.isPro !== false) return;
    if (upgradeLink !== undefined) return;
    let cancelled = false;
    getBillingStatus()
      .then((next) => {
        if (!cancelled) setUpgradeLink(next.paymentLinkUrl);
      })
      .catch(() => {
        if (!cancelled) setUpgradeLink(null);
      });
    return () => {
      cancelled = true;
    };
  }, [failure, upgradeLink]);

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  /** Keep the usage counter honest after a generation (or a cap refusal). */
  const noteUsageOutcome = (outcome: { generated: boolean; failure: GenerationFailure | null }) => {
    if (outcome.generated) {
      setUsage((current) =>
        current && current.signedIn
          ? { ...current, used: Math.min(current.used + 1, current.cap) }
          : current,
      );
      return;
    }
    if (outcome.failure?.code === "account_cap") {
      setUsage((current) =>
        current && current.signedIn
          ? {
              ...current,
              used: typeof outcome.failure?.used === "number" ? outcome.failure.used : current.cap,
              cap: typeof outcome.failure?.cap === "number" ? outcome.failure.cap : current.cap,
            }
          : current,
      );
    }
  };

  const run = async (input: FormState) => {
    setLoading(true);
    setFormError(null);
    setFailure(null);
    try {
      const response = await generateCopy({ data: input });
      if (response.ok) {
        setResult(response.copy);
        setSuccessMeta(response.analysis);
        setLastSubmitted(input);
        noteUsageOutcome({ generated: true, failure: null });
        requestAnimationFrame(() => {
          resultRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      } else {
        setFailure(response);
        noteUsageOutcome({ generated: false, failure: response });
        if (response.code !== "invalid_input") setResult(null);
      }
    } catch (error) {
      // A refused request (429) still carries CopyShelf's own plain-language message;
      // anything else is replaced with generic copy so no server detail reaches the page.
      const failure = errorToFailure(error);
      setFailure(failure);
      noteUsageOutcome({ generated: false, failure });
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!form.productName.trim()) {
      setFormError("Add the product name first.");
      return;
    }
    if (wordCount(form.rawNotes) < 3) {
      setFormError("Add your raw notes — a few words about what it is and who it's for is enough.");
      return;
    }
    void run(form);
  };

  const configured = status?.configured ?? false;
  const inputsDisabled = loading || status?.configured === false;
  // A signed-in account with no allowance left cannot generate (free: 1 ever,
  // Pro: 100/day). The server still enforces it; this stops the button from
  // inviting a request that can only be refused.
  const outOfAllowance = allowanceExhausted(usage);
  const generateDisabled = inputsDisabled || status === null || outOfAllowance;

  const success: GenerationSuccess | null =
    result && successMeta ? { ok: true, copy: result, analysis: successMeta } : null;

  return (
    <div id="generator" className="scroll-mt-24">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl dark:text-white">
            Try it on a real product
          </h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            Fill in what you have. Messy notes from the supplier are fine — they don't have to be
            in any particular order.
          </p>
        </div>
        <span className="inline-flex w-fit items-center rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-600/20 ring-inset dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-400/20">
          1 free generation per account
        </span>
      </div>

      {statusError && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
          We couldn't check whether generation is set up. Reload the page and try again.
        </div>
      )}

      {status && !configured && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
          <p className="font-semibold">The generator opens shortly</p>
          <p className="mt-1 leading-relaxed">
            CopyShelf isn't connected to its writing service yet, so it can't write copy just yet —
            it goes live shortly. Nothing on this page is pre-written sample copy: the form below is
            the real thing and starts working as soon as the connection is in place.
          </p>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)] lg:items-start">
        <div>
          <p className="mb-2 text-xs font-semibold tracking-wider text-slate-600 uppercase dark:text-slate-500">
            What you know
          </p>
          <form
            onSubmit={onSubmit}
            className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-white/10 dark:bg-slate-900/60"
          >
          <div className="space-y-4">
            <div>
              <label htmlFor="productName" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Product name <span className="text-emerald-700 dark:text-emerald-400">*</span>
              </label>
              <input
                id="productName"
                name="productName"
                value={form.productName}
                onChange={(event) => update("productName", event.target.value)}
                placeholder="Stoneware pour-over coffee dripper"
                disabled={inputsDisabled}
                maxLength={160}
                required
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
              />
            </div>

            <div>
              <label htmlFor="category" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Category <span className="font-normal text-slate-600">(optional)</span>
              </label>
              <input
                id="category"
                name="category"
                value={form.category}
                onChange={(event) => update("category", event.target.value)}
                placeholder="Kitchen & coffee"
                disabled={inputsDisabled}
                maxLength={120}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
              />
            </div>

            <div>
              <label htmlFor="rawNotes" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Key features &amp; raw notes <span className="text-emerald-700 dark:text-emerald-400">*</span>
              </label>
              <textarea
                id="rawNotes"
                name="rawNotes"
                value={form.rawNotes}
                onChange={(event) => update("rawNotes", event.target.value)}
                rows={6}
                maxLength={4000}
                required
                disabled={inputsDisabled}
                placeholder={
                  "Whatever you have. For example:\nmatte stoneware, holds 400ml, reusable stainless filter, no paper filters needed, comes in 3 glazes, made in a small studio in Portugal, boxed gift-ready"
                }
                className="w-full resize-y rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm leading-relaxed text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Only what you write here is used. CopyShelf won't add specs, materials or claims you
                didn't give it.
              </p>
            </div>

            <div>
              <label htmlFor="targetCustomer" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Target customer <span className="font-normal text-slate-600">(optional)</span>
              </label>
              <input
                id="targetCustomer"
                name="targetCustomer"
                value={form.targetCustomer}
                onChange={(event) => update("targetCustomer", event.target.value)}
                placeholder="Home coffee people who care how things look"
                disabled={inputsDisabled}
                maxLength={200}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
              />
            </div>

            <fieldset>
              <legend className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Tone
              </legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {TONES.map((tone) => {
                  const active = form.tone === tone.id;
                  return (
                    <label
                      key={tone.id}
                      className={`cursor-pointer rounded-lg border px-3 py-2 text-left transition ${
                        active
                          ? "border-emerald-500 bg-emerald-50 ring-1 ring-emerald-500 dark:border-emerald-400 dark:bg-emerald-500/10 dark:ring-emerald-400"
                          : "border-slate-300 bg-white hover:border-slate-400 dark:border-white/15 dark:bg-slate-950/40 dark:hover:border-white/30"
                      } ${inputsDisabled ? "opacity-60" : ""}`}
                    >
                      <input
                        type="radio"
                        name="tone"
                        value={tone.id}
                        checked={active}
                        onChange={() => update("tone", tone.id)}
                        disabled={inputsDisabled}
                        className="sr-only"
                      />
                      <span className="block text-xs font-semibold text-slate-900 dark:text-white">
                        {tone.label}
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                        {tone.hint}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div>
              <label htmlFor="includeWords" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
                Words to include <span className="font-normal text-slate-600">(optional)</span>
              </label>
              <input
                id="includeWords"
                name="includeWords"
                value={form.includeWords}
                onChange={(event) => update("includeWords", event.target.value)}
                placeholder="hand-thrown, slow mornings"
                disabled={inputsDisabled}
                maxLength={200}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
              />
            </div>
          </div>

          {formError && (
            <p role="alert" className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300">
              {formError}
            </p>
          )}

          <button
            type="submit"
            disabled={generateDisabled}
            aria-disabled={generateDisabled}
            className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
          >
            {loading ? (
              <>
                <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" opacity="0.25" />
                  <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                </svg>
                Writing your copy…
              </>
            ) : (
              <>
                Generate listing copy
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-4 w-4" aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
                </svg>
              </>
            )}
          </button>
          <p className="mt-2 text-center text-[11px] text-slate-600 dark:text-slate-500">
            Usually takes a few seconds. Pressing generate again writes a fresh version.
          </p>
          {usage?.signedIn && (
            <p className="mt-2 text-center text-xs font-medium text-slate-600 dark:text-slate-300">
              {String(usage.used)} of {String(usage.cap)} used
              {usage.isPro ? " today" : ""}
              {usage.used >= usage.cap
                ? usage.isPro
                  ? " — that's your day's allowance"
                  : " — your 1 free generation per account is used"
                : ""}
            </p>
          )}
          </form>
        </div>

        <div ref={resultRef} className="min-w-0 scroll-mt-24">
          <p className="mb-2 text-xs font-semibold tracking-wider text-slate-600 uppercase dark:text-slate-500">
            What you get
          </p>
          {loading && (
            <div className="space-y-3" aria-live="polite" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div
                  key={index}
                  className="animate-pulse rounded-xl border border-slate-200 bg-white p-4 dark:border-white/10 dark:bg-slate-900/60"
                >
                  <div className="h-3 w-24 rounded bg-slate-200 dark:bg-white/10" />
                  <div className="mt-3 h-3 w-full rounded bg-slate-100 dark:bg-white/5" />
                  <div className="mt-2 h-3 w-4/5 rounded bg-slate-100 dark:bg-white/5" />
                </div>
              ))}
            </div>
          )}

          {!loading && failure && failure.code === "account_cap" && failure.isPro === false && (
            <UpgradePanel paymentLinkUrl={upgradeLink} />
          )}

          {!loading && failure && !(failure.code === "account_cap" && failure.isPro === false) && (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-400/30 dark:bg-red-500/10 dark:text-red-200">
              <p className="font-semibold">No copy generated</p>
              <p className="mt-1 leading-relaxed">{failure.message}</p>
              {/* Only when the server itself says the claim was released — the
                  free credit is genuinely still there. On `spent`, `busy`,
                  `unknown` or a missing field, no such line. */}
              {failure.freeCredit === "released" && (
                <p className="mt-2 font-semibold text-red-900 dark:text-red-100">
                  Your free generation wasn't used — it's still available. Try again.
                </p>
              )}
              {/* The free credit lives on an account, so a signed-out visitor
                  who submits gets the prompt — and the one honest way to it. */}
              {failure.code === "signin_required" && (
                <div className="mt-3 space-y-1.5 text-sm">
                  <a
                    href="/signup"
                    className="inline-flex items-center gap-1.5 font-semibold text-red-900 underline underline-offset-2 transition hover:text-red-700 dark:text-red-100 dark:hover:text-white"
                  >
                    Create a free account — 1 free generation per account, no card
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-3.5 w-3.5" aria-hidden>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M13 6l6 6-6 6" />
                    </svg>
                  </a>
                  <p className="text-xs leading-relaxed text-red-800/80 dark:text-red-200/80">
                    Already have one?{" "}
                    <a
                      href="/signin"
                      className="font-semibold underline underline-offset-2 hover:text-red-700 dark:text-red-100"
                    >
                      Sign in
                    </a>{" "}
                    to use it. CopyShelf Pro ($12/month) raises your account to 100 generations a day.
                  </p>
                </div>
              )}
              {failure.code !== "not_configured" &&
                failure.code !== "rate_limited" &&
                failure.code !== "account_cap" &&
                failure.code !== "signin_required" && (
                  <button
                    type="button"
                    onClick={() => void run(lastSubmitted ?? form)}
                    className="mt-3 rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
                  >
                    Try again
                  </button>
                )}
            </div>
          )}

          {!loading && success && (
            <ResultView
              result={success}
              clipboard={clipboard}
              regenerating={loading}
              onRegenerate={() => void run(lastSubmitted ?? form)}
            />
          )}

          {!loading && !success && !failure && (
            <div className="flex h-full min-h-64 flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 p-8 text-center dark:border-white/15 dark:bg-white/5">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} className="h-8 w-8 text-slate-400" aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2M4 7v12a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V7M4 7h16M9 12h6" />
              </svg>
              <p className="mt-3 max-w-xs text-sm font-medium text-slate-700 dark:text-slate-200">
                Your title, five bullets, description and SEO meta description will appear here.
              </p>
              <p className="mt-1 max-w-xs text-xs text-slate-500 dark:text-slate-400">
                Each one copies on its own, so nothing gets in the way of pasting.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
