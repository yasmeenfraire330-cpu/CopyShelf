import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { LivingLogo } from "~/components/LivingLogo";
import { performPasswordReset, checkResetToken } from "~/lib/accounts/server";
import { SITE_URL, socialMeta } from "~/lib/social";

const PAGE_TITLE = "Choose a new password — CopyShelf";
const PAGE_DESCRIPTION = "Set a new password for your CopyShelf account from an emailed reset link.";

export const Route = createFileRoute("/reset")({
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "noindex" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: `${SITE_URL}reset`,
      }),
    ],
  }),
  component: ResetPage,
});

/**
 * The page the emailed link opens: /reset?token=<reset token>.
 *
 * The token is read straight from the address bar in a mount effect, not through
 * `validateSearch` — TanStack's search middleware canonicalises unknown params
 * away with a 307 (the same gotcha that stripped the Stripe ?welcome=1 param),
 * and a link pasted from an email must survive untouched.
 */
function ResetPage() {
  /** undefined = not read yet; null = the link carried no token; string = a token. */
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** True when the load-time check says the link is dead — shown immediately. */
  const [stale, setStale] = useState(false);

  useEffect(() => {
    const fromLink = new URLSearchParams(window.location.search).get("token");
    setToken(fromLink);
    // A used, expired or made-up link gets its message now — not after the
    // merchant has typed a password into a form that can only reject it. The
    // check never spends the token; completion re-validates authoritatively.
    if (fromLink) {
      checkResetToken({ data: { token: fromLink } })
        .then((result) => {
          if (!result.valid) setStale(true);
        })
        .catch(() => {
          /* Uncheckable right now — the submit path is the authoritative check. */
        });
    }
  }, []);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await performPasswordReset({ data: { token: token ?? "", password } });
      if (result.ok) {
        // Take the spent token out of the address bar; component state survives
        // the router's re-validation, so the success panel stays put.
        window.history.replaceState(null, "", "/reset");
        setDone(result.message);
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
          {token === undefined ? null : done ? (
            <div>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                Password changed
              </h1>
              <p
                role="status"
                className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-sm leading-relaxed text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300"
              >
                {done}
              </p>
              <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
                <a
                  href="/signin"
                  className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
                >
                  Sign in
                </a>{" "}
                with your new password.
              </p>
            </div>
          ) : token === null || token === "" || stale ? (
            <div>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                {stale ? "That link is no good" : "That link is missing its token"}
              </h1>
              <p
                role={stale ? "alert" : undefined}
                className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300"
              >
                {stale
                  ? "That reset link is invalid, expired or already used. Request a fresh one from the sign-in page — links last one hour and work once."
                  : "Open the reset link straight from the email, or request a fresh one — links expire after 60 minutes and work once."}
              </p>
              <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
                <a
                  href="/forgot-password"
                  className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
                >
                  Request a reset link
                </a>
              </p>
            </div>
          ) : (
            <>
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                Choose a new password
              </h1>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                At least 8 characters. We never see or store the password itself — only a salted
                hash. Resetting signs your account out everywhere.
              </p>
              <form onSubmit={(event) => void onSubmit(event)} className="mt-6 space-y-4">
                <div>
                  <label
                    htmlFor="reset-password"
                    className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200"
                  >
                    New password
                  </label>
                  <input
                    id="reset-password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    disabled={busy}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
                  />
                </div>

                {error && (
                  <p
                    role="alert"
                    className="rounded-lg bg-red-50 px-3 py-2 text-sm leading-relaxed text-red-700 dark:bg-red-500/10 dark:text-red-300"
                  >
                    {error}
                  </p>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex w-full items-center justify-center rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
                >
                  {busy ? "One moment…" : "Save new password"}
                </button>
              </form>
              <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
                Link expired or already used?{" "}
                <a
                  href="/forgot-password"
                  className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
                >
                  Request a fresh one
                </a>
              </p>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
