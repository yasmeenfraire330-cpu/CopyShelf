import { useEffect, useState } from "react";

import { signIn, signUp, currentUser } from "~/lib/accounts/server";

/**
 * The shared sign-in / sign-up form. Both modes render the same two fields and
 * show the server's visitor-facing message on failure — which is identical for
 * an unknown email and a wrong password, so the form cannot leak which
 * addresses have accounts.
 */
export function AuthForm({ mode }: { mode: "signin" | "signup" }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Already signed in? The form is pointless — send the visitor home.
  useEffect(() => {
    let cancelled = false;
    currentUser()
      .then((state) => {
        if (!cancelled && state.signedIn) window.location.replace("/");
      })
      .catch(() => {
        /* The form stays usable even if the check fails. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const isSignup = mode === "signup";

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = isSignup
        ? await signUp({ data: { email, password, acceptedTerms } })
        : await signIn({ data: { email, password } });
      if (result.ok) {
        // A full load, not a client navigation: the landing page reads the fresh
        // session cookie server-side for its welcome banner and account menu.
        window.location.assign("/");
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
    <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8 dark:border-white/10 dark:bg-slate-900/60">
      <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
        {isSignup ? "Create your account" : "Sign in"}
      </h1>
      <p className="mt-1.5 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
        {isSignup
          ? "Your account is where the free credit lives — 1 free generation per account, and it keeps you signed in. Saved history is included on every account; Pro adds a higher daily allowance. New Pro purchases are paused right now."
          : "Sign in to use your account and its free generation. Saved history is included on every account; Pro adds a higher daily allowance. New Pro purchases are paused right now."}
      </p>

      <form onSubmit={(event) => void onSubmit(event)} className="mt-6 space-y-4">
        <div>
          <label htmlFor="auth-email" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
            Email
          </label>
          <input
            id="auth-email"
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
        <div>
          <label htmlFor="auth-password" className="mb-1.5 block text-sm font-medium text-slate-800 dark:text-slate-200">
            Password
          </label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={isSignup ? "new-password" : "current-password"}
            required
            minLength={8}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-500 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 focus:outline-none disabled:opacity-60 dark:border-white/15 dark:bg-slate-950/40 dark:text-white dark:placeholder:text-slate-500"
          />
          {isSignup && (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              At least 8 characters. We never see or store the password itself — only a salted hash.
            </p>
          )}
          {!isSignup && (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              <a
                href="/forgot-password"
                className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
              >
                Forgot your password?
              </a>
            </p>
          )}
        </div>

        {isSignup && (
          <div className="flex items-start gap-2.5">
            <input
              id="accept-terms"
              name="acceptTerms"
              type="checkbox"
              required
              checked={acceptedTerms}
              onChange={(event) => setAcceptedTerms(event.target.checked)}
              disabled={busy}
              className="mt-1 h-4 w-4 shrink-0 accent-emerald-700"
            />
            <label htmlFor="accept-terms" className="text-sm leading-relaxed text-slate-700 dark:text-slate-300">
              I acknowledge and agree to the{" "}
              <a href="/terms" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200">
                Terms
              </a>{" "}
              and{" "}
              <a href="/privacy" className="font-semibold text-emerald-700 underline underline-offset-2 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200">
                Privacy Policy
              </a>
              .
            </label>
          </div>
        )}

        {error && (
          <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="inline-flex w-full items-center justify-center rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400"
        >
          {busy ? "One moment…" : isSignup ? "Create account" : "Sign in"}
        </button>
      </form>

      <p className="mt-5 text-sm text-slate-600 dark:text-slate-300">
        {isSignup ? "Already have an account? " : "New here? "}
        <a
          href={isSignup ? "/signin" : "/signup"}
          className="font-semibold text-emerald-700 underline-offset-2 hover:underline dark:text-emerald-300"
        >
          {isSignup ? "Sign in" : "Create an account"}
        </a>
      </p>
      <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
        You need to be signed in to generate —{" "}
        <a href="/" className="underline underline-offset-2 hover:text-slate-700 dark:hover:text-slate-300">
          back to the free generator
        </a>
        .
      </p>
    </div>
  );
}
