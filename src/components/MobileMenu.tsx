import { useState } from "react";

export type MobileNavLink = { label: string; href: string };

/**
 * The mobile navigation the desktop nav doesn't cover: below the `sm`
 * breakpoint the inline header links are hidden, which left Pricing and FAQ
 * unreachable on a phone. This renders a plain <button> trigger (touch and
 * keyboard: Enter/Space toggle it natively, aria-expanded announces state)
 * that opens a panel of plain anchor links — no hover-only behaviour, no
 * focus trap.
 *
 * Rendered as a fragment so the panel can sit in the header's own flex row
 * with `basis-full`: it wraps onto its own full-width line under the header
 * controls instead of squeezing sideways, so a narrow viewport never gets
 * horizontal overflow. Both the trigger and the panel are hidden at and above
 * the `upTo` breakpoint (`sm` by default; pass `lg` on pages whose desktop
 * nav only appears at `lg`, so the menu covers the widths below it).
 */
export function MobileMenu(props: { links: MobileNavLink[]; upTo?: "sm" | "lg" }) {
  const [open, setOpen] = useState(false);
  const hideAbove = props.upTo === "lg" ? "lg:hidden" : "sm:hidden";

  return (
    <>
      <div className={hideAbove}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls="mobile-nav-panel"
          aria-label={open ? "Close menu" : "Open menu"}
          className="inline-flex items-center justify-center rounded-lg p-2 text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-white/10"
        >
          {open ? (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-5 w-5" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6L6 18" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="h-5 w-5" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          )}
        </button>
      </div>
      {open && (
        <nav
          id="mobile-nav-panel"
          aria-label="Site"
          className={`basis-full rounded-xl border border-slate-200 bg-white p-2 shadow-sm dark:border-white/10 dark:bg-slate-900/95 ${hideAbove}`}
        >
          <ul>
            {props.links.map((link) => (
              <li key={link.href}>
                <a
                  href={link.href}
                  onClick={() => setOpen(false)}
                  className="block rounded-lg px-3 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/10"
                >
                  {link.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </>
  );
}
