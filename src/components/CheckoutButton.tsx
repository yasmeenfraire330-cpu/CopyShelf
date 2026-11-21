import { useState } from "react";

import { startCheckout, type CheckoutPlan } from "~/lib/billing";

/**
 * The buy affordance for the D3 upgrade flow: instead of a bare link to the
 * Stripe-hosted Payment Link, the click asks the server to issue a single-use
 * purchase reference bound to the signed-in account, then sends the buyer to
 * the link carrying that reference as `client_reference_id`.
 *
 *   - no session → the visitor is sent to sign in first (decision A's
 *     recommended default: a reference is always bound to an account, so the
 *     grant can never match by email);
 *   - already Pro → a plain message (one active paid subscription per
 *     customer — the duplicate-checkout prevention point);
 *   - checkout not connected / storage error → an honest inline line.
 *
 * The visual output is whatever the caller passes in `className`/children, so
 * every buy button keeps today's look.
 */
export function CheckoutButton(props: {
  plan: CheckoutPlan;
  className: string;
  children: React.ReactNode;
  busyLabel?: string;
  "aria-label"?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function begin(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await startCheckout({ data: { plan: props.plan } });
      if (result.ok) {
        window.location.assign(result.url);
        return;
      }
      if (result.code === "signin_required") {
        window.location.assign("/signin");
        return;
      }
      if (result.code === "already_pro") {
        setMessage("Your account is already on CopyShelf Pro.");
        return;
      }
      setMessage("Checkout isn't available right now — please try again in a moment.");
    } catch {
      setMessage("Checkout isn't available right now — please try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={begin}
        disabled={busy}
        aria-label={props["aria-label"]}
        className={`${props.className}${busy ? " cursor-wait opacity-80" : ""}`}
      >
        {busy ? (props.busyLabel ?? "Starting checkout…") : props.children}
      </button>
      {message && (
        <p role="status" className="mt-2 text-xs text-slate-600 dark:text-slate-400">
          {message}
        </p>
      )}
    </>
  );
}
