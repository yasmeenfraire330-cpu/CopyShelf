import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { LivingLogo } from "~/components/LivingLogo";
import { requestPasswordReset } from "~/lib/accounts/server";
import { SITE_URL, socialMeta } from "~/lib/social";

const PAGE_TITLE = "Forgot password — CopyShelf";
const PAGE_DESCRIPTION = "Request a password-reset link for your CopyShelf account.";

export const Route = createFileRoute("/forgot-password")({
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "noindex" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: `${SITE_URL}forgot-password`,
      }),
    ],
  }),
  component: ForgotPasswordPage,
});

function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await requestPasswordReset({ data: { email } });
      if (result.ok) {
        // The unified response: the same message whatever the mailbox situation.
        setSent(result.message);
        return;
      }
      setError(result.message);
    } catch {
      setError("Something went wrong on our side, so nothing was changed. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="border-b border-slate-200/80 bg-white/85 dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-3">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-base font-bold tracking-tight">CopyShelf</span>
          </a>
          <AccountMenu compact />
        </div>
      </header>
      <main className="mx-auto flex max-w-6xl flex-col items-center px-5 py-12 sm:py-16">
        <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8 dark:border-white/10 dark:bg-slate-900/60">
          <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
            Forgot your password?
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
            Enter the email on your account and we'll send a reset link. The link expires in 60
            minutes and works once.
          </p>

          {sent ? (
            <div className="mt-6">
              <p
                role="status"
                className="rounded-lg bg-emerald-50 px-3 py-2 text-sm leading-relaxed text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300"
              >
                {sent}
              </p>
              <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
                Back to{" "}
                <a
                  href="/signin"
                  className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
                >
                  sign in
                </a>
              </p>
            </div>
          ) : (
            <form onSubmit={(event) => void onSubmit(event)} className="mt-6 space-y-4">
              <div>
                <label
                  htmlFor="reset-email"
                  className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200"
                >
                  Email
                </label>
                <input
                  id="reset-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  placeholder="you@yourstore.com"
                  disabled={busy}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
                />
              </div>

              {error && (
                <p
                  role="alert"
                  className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300"
                >
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="inline-flex w-full items-center justify-center rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
              >
                {busy ? "One moment…" : "Send reset link"}
              </button>
            </form>
          )}

          <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
            Remembered it after all?{" "}
            <a
              href="/signin"
              className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
            >
              Sign in
            </a>
          </p>
        </div>
      </main>
    </div>
  );
}
