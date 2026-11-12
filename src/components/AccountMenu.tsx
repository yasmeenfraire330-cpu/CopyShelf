import { useEffect, useState } from "react";

import { currentUser, signOut, type SessionState } from "~/lib/accounts/server";

/**
 * The header account surface: sign-in link when signed out, the account menu
 * (email, saved history, sign out) when signed in. Self-contained — it fetches
 * its own session state, so it can drop into any page's header.
 */
export function AccountMenu({ compact = false }: { compact?: boolean }) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    currentUser()
      .then((next) => {
        if (!cancelled) setSession(next);
      })
      .catch(() => {
        if (!cancelled) setSession({ signedIn: false, user: null, accountsAvailable: false });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!session || !session.signedIn || !session.user) {
    // Still checking, or signed out: a quiet sign-in link. Signed-out visitors
    // keep exactly the header they had before, plus this one link.
    return (
      <a
        href="/signin"
        className={`inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/5 ${compact ? "px-2.5 py-1.5 text-xs" : ""}`}
      >
        Sign in
      </a>
    );
  }

  const email = session.user.email;
  const shown = email.length > 26 ? `${email.slice(0, 12)}…${email.slice(-10)}` : email;

  const onSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      // Pages hosting session-aware widgets (e.g. the generator's usage counter)
      // listen for this so nothing signed-in stays on screen after signing out
      // in place — AccountMenu only manages its own state.
      window.dispatchEvent(new Event("copyshelf:signed-out"));
    } finally {
      setSession({ signedIn: false, user: null, accountsAvailable: session.accountsAvailable });
      setSigningOut(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <a
        href="/history"
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold text-slate-700 transition hover:bg-slate-50 dark:border-white/15 dark:text-slate-200 dark:hover:bg-white/5"
        title="Your saved generations"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} className="h-4 w-4" aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 5.5A1.5 1.5 0 0 1 6.5 4H18v16H6.5A1.5 1.5 0 0 1 5 18.5v-13Z" />
          <path strokeLinecap="round" d="M8.5 9h6M8.5 12.5h6M8.5 16h3.5" />
        </svg>
        <span className="hidden sm:inline">Saved history</span>
        <span className="sm:hidden">History</span>
      </a>
      <span
        className="hidden max-w-40 truncate text-sm text-slate-500 md:inline dark:text-slate-400"
        title={email}
      >
        {shown}
        {session.user.isPro && (
          <span className="ml-1.5 rounded-full border border-emerald-600/20 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-500/10 dark:text-emerald-300">
            PRO
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={() => void onSignOut()}
        disabled={signingOut}
        className="inline-flex items-center rounded-lg px-2.5 py-2 text-sm font-semibold text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 disabled:opacity-60 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white"
      >
        {signingOut ? "Signing out…" : "Sign out"}
      </button>
    </div>
  );
}
