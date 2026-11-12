import { useEffect, useRef, useState } from "react";

/**
 * Copy-to-clipboard controls shared by the generator and the saved-history view:
 * the hook, the small copy button, and the labelled output card both use.
 */

export function useCopyToClipboard() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for browsers that block the async clipboard API.
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
    setCopiedKey(key);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopiedKey(null), 1800);
  };

  return { copiedKey, copy };
}

export function CopyButton({
  label,
  text,
  copyKey,
  copiedKey,
  onCopy,
}: {
  label: string;
  text: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const copied = copiedKey === copyKey;
  return (
    <button
      type="button"
      onClick={() => onCopy(copyKey, text)}
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-xs font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60 ${
        copied
          ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-400/40 dark:bg-emerald-500/15 dark:text-emerald-300"
          : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 dark:border-white/10 dark:bg-white/5 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white"
      }`}
      aria-label={`Copy ${label}`}
    >
      {copied ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} className="h-3.5 w-3.5 text-emerald-600" aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="m5 13 4 4L19 7" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5" aria-hidden>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path strokeLinecap="round" d="M15 5H6a1 1 0 0 0-1 1v9" />
        </svg>
      )}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function OutputCard({
  title,
  helper,
  copyKey,
  copyText,
  clipboard,
  children,
}: {
  title: string;
  helper: string;
  copyKey: string;
  copyText: string;
  clipboard: ReturnType<typeof useCopyToClipboard>;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-slate-900/60">
      <header className="mb-2 flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{title}</h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{helper}</p>
        </div>
        <CopyButton
          label={title}
          text={copyText}
          copyKey={copyKey}
          copiedKey={clipboard.copiedKey}
          onCopy={clipboard.copy}
        />
      </header>
      <div className="text-sm leading-relaxed text-slate-700 dark:text-slate-200">{children}</div>
    </section>
  );
}
