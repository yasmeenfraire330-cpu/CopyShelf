import { useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { OutputCard, useCopyToClipboard } from "~/components/CopyControls";
import { getBillingStatus } from "~/lib/billing";
import { SITE_URL, socialMeta } from "~/lib/social";
import {
  listSavedGenerations,
  type SavedHistoryResult,
} from "~/lib/accounts/history-server";
import { TONES, type GenerationInput, type CopyBlocks } from "~/lib/generator";
import { LivingLogo } from "~/components/LivingLogo";

const PAGE_TITLE = "Saved history — CopyShelf";
const PAGE_DESCRIPTION = "Your saved CopyShelf generations, ready to copy again.";

export const Route = createFileRoute("/history")({
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "noindex" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: `${SITE_URL}history`,
      }),
    ],
  }),
  component: HistoryPage,
});

function toneLabel(id: string): string {
  return TONES.find((tone) => tone.id === id)?.label ?? id;
}

function formatDate(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** One saved generation: the inputs summary plus the four blocks, each copyable. */
function SavedItem({
  generation,
  index,
}: {
  generation: { id: string; inputs: GenerationInput; outputs: CopyBlocks; createdAt: string };
  index: number;
}) {
  const clipboard = useCopyToClipboard();
  const { inputs, outputs, createdAt } = generation;
  const bulletsText = outputs.bullets.map((bullet) => `- ${bullet}`).join("\n");
  const copyKeyBase = `${generation.id}-${String(index)}`;

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-white/10 dark:bg-slate-900/60">
      <header className="mb-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">{inputs.productName}</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">{formatDate(createdAt)}</p>
        </div>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {[
            inputs.category ? inputs.category : null,
            `Tone: ${toneLabel(inputs.tone)}`,
            inputs.targetCustomer ? `For: ${inputs.targetCustomer}` : null,
            inputs.includeWords ? `Included: ${inputs.includeWords}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <details className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">
          <summary className="cursor-pointer select-none hover:text-slate-700 dark:hover:text-slate-300">
            The notes this was written from
          </summary>
          <p className="mt-1.5 max-w-prose whitespace-pre-wrap leading-relaxed">{inputs.rawNotes}</p>
        </details>
      </header>
      <div className="space-y-3">
        <OutputCard
          title="Title"
          helper={`${String([...outputs.title].length)}/60 characters`}
          copyKey={`${copyKeyBase}-title`}
          copyText={outputs.title}
          clipboard={clipboard}
        >
          <p className="font-medium text-slate-900 dark:text-white">{outputs.title}</p>
        </OutputCard>
        <OutputCard
          title="Benefit bullets"
          helper={`${String(outputs.bullets.length)} of 5`}
          copyKey={`${copyKeyBase}-bullets`}
          copyText={bulletsText}
          clipboard={clipboard}
        >
          <ul className="space-y-1.5">
            {outputs.bullets.map((bullet, bulletIndex) => (
              <li key={bulletIndex} className="flex gap-2">
                <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                <span>{bullet}</span>
              </li>
            ))}
          </ul>
        </OutputCard>
        <OutputCard
          title="Description"
          copyKey={`${copyKeyBase}-description`}
          copyText={outputs.description}
          clipboard={clipboard}
          helper={`${String(outputs.description.trim().split(/\s+/).filter(Boolean).length)} words`}
        >
          <div className="space-y-2">
            {outputs.description.split("\n\n").map((paragraph, paragraphIndex) => (
              <p key={paragraphIndex}>{paragraph}</p>
            ))}
          </div>
        </OutputCard>
        <OutputCard
          title="SEO meta description"
          helper={`${String([...outputs.metaDescription].length)}/155 characters`}
          copyKey={`${copyKeyBase}-meta`}
          copyText={outputs.metaDescription}
          clipboard={clipboard}
        >
          <p>{outputs.metaDescription}</p>
        </OutputCard>
      </div>
    </article>
  );
}

function HistoryPage() {
  const [result, setResult] = useState<SavedHistoryResult | null>(null);
  const [paymentLinkUrl, setPaymentLinkUrl] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    listSavedGenerations()
      .then((next) => {
        if (!cancelled) setResult(next);
      })
      .catch(() => {
        if (!cancelled) setResult({ ok: false, code: "unavailable" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The upgrade button only links out; the payment link itself is read on demand.
  useEffect(() => {
    if (result && !result.ok && result.code === "pro_required") {
      let cancelled = false;
      getBillingStatus()
        .then((next) => {
          if (!cancelled) setPaymentLinkUrl(next.paymentLinkUrl);
        })
        .catch(() => {
          if (!cancelled) setPaymentLinkUrl(null);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [result]);

  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-3">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-base font-bold tracking-tight">CopyShelf</span>
          </a>
          <AccountMenu compact />
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-5 py-10 sm:py-14">
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">Saved history</h1>
        <p className="mt-1.5 max-w-xl text-sm text-slate-600 dark:text-slate-300">
          Every listing you've generated while signed in — written from your notes, ready to copy
          again.
        </p>

        {!result && (
          <div className="mt-8 space-y-3" aria-live="polite" aria-busy="true">
            {[0, 1].map((index) => (
              <div
                key={index}
                className="animate-pulse rounded-2xl border border-slate-200 bg-white p-5 dark:border-white/10 dark:bg-slate-900/60"
              >
                <div className="h-3 w-32 rounded bg-slate-200 dark:bg-white/10" />
                <div className="mt-3 h-3 w-full rounded bg-slate-100 dark:bg-white/5" />
                <div className="mt-2 h-3 w-2/3 rounded bg-slate-100 dark:bg-white/5" />
              </div>
            ))}
          </div>
        )}

        {result && !result.ok && result.code === "signed_out" && (
          <div className="mt-8 rounded-2xl border border-slate-200 bg-slate-50 p-6 text-center dark:border-white/10 dark:bg-white/5">
            <h2 className="text-lg font-semibold">Sign in to see your saved generations</h2>
            <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-slate-600 dark:text-slate-300">
              Saved history is part of CopyShelf Pro. Sign in with the account your subscription is
              on, and everything you've generated while signed in appears here.
            </p>
            <div className="mt-4 flex flex-col items-center justify-center gap-2 sm:flex-row">
              <a
                href="/signin"
                className="inline-flex items-center justify-center rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
              >
                Sign in
              </a>
              <a
                href="/signup"
                className="inline-flex items-center justify-center rounded-xl border border-slate-300 px-5 py-2.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/5"
              >
                Create an account
              </a>
            </div>
          </div>
        )}

        {result && !result.ok && result.code === "pro_required" && (
          <div className="mt-8 rounded-2xl border border-emerald-200 bg-emerald-50/70 p-6 dark:border-emerald-400/25 dark:bg-emerald-500/10">
            <h2 className="text-lg font-semibold text-emerald-900 dark:text-emerald-200">
              Saved history is part of CopyShelf Pro
            </h2>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-emerald-900/90 dark:text-emerald-100/90">
              Your account works exactly as it does today — the generator and your daily allowance
              don't change. What Pro adds is this page: everything you generate from then on is
              saved to your account, ready to copy again, along with a far higher daily allowance.
            </p>
            <div className="mt-4 flex flex-col items-start gap-2 sm:flex-row">
              {paymentLinkUrl ? (
                <a
                  href={paymentLinkUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-700"
                >
                  Get CopyShelf Pro — $12/month
                </a>
              ) : (
                <a
                  href="/#pricing"
                  className="inline-flex items-center justify-center rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-emerald-700"
                >
                  See CopyShelf Pro
                </a>
              )}
              <a
                href="/"
                className="inline-flex items-center justify-center rounded-xl border border-emerald-600/30 px-5 py-2.5 text-sm font-semibold text-emerald-700 transition hover:bg-emerald-50 dark:border-emerald-400/40 dark:text-emerald-300 dark:hover:bg-emerald-500/10"
              >
                Back to the generator
              </a>
            </div>
          </div>
        )}

        {result && !result.ok && result.code === "unavailable" && (
          <div className="mt-8 rounded-2xl border border-amber-300 bg-amber-50 p-6 text-sm text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
            <p className="font-semibold">Saved history isn't available right now</p>
            <p className="mt-1 leading-relaxed">
              We couldn't load your saved generations just now. The generator itself still works —
              try this page again in a little while.
            </p>
          </div>
        )}

        {result && result.ok && result.generations.length === 0 && (
          <div className="mt-8 rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 p-8 text-center dark:border-white/15 dark:bg-white/5">
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">
              Nothing saved yet.
            </p>
            <p className="mx-auto mt-1 max-w-sm text-xs text-slate-500 dark:text-slate-400">
              Generate copy on the home page while signed in and every listing will be kept here,
              ready to copy again.
            </p>
            <a
              href="/#generator"
              className="mt-4 inline-flex items-center justify-center rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
            >
              Write my first listing copy
            </a>
          </div>
        )}

        {result && result.ok && result.generations.length > 0 && (
          <div className="mt-8 space-y-5">
            {result.generations.map((generation, index) => (
              <SavedItem key={generation.id} generation={generation} index={index} />
            ))}
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Showing your {result.generations.length === 1 ? "1 saved generation" : `${String(result.generations.length)} most recent saved generations`}. Older ones stay saved — copy what you need, when you need it.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
