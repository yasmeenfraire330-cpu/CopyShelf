/**
 * The living CopyShelf mark. Plays the product's promise on a 4s CSS-only loop:
 * a jumble of messy note-lines drifts, then converges and resolves into the
 * CopyShelf monogram — an emerald C wrapping a charcoal S — holds, then
 * scatters back and repeats.
 *
 * - No JS, no dependencies: pure CSS keyframes (see the living-logo block in
 *   src/styles/app.css), looped via keyframe percentages. The two monogram
 *   strokes draw themselves in via stroke-dashoffset while the note-bars
 *   shrink toward them, so the bars visibly become the mark.
 * - Element geometry is the resting frame — the CS monogram — so with
 *   animation off, including `prefers-reduced-motion: reduce` (which the CSS
 *   honors), the mark simply rests as the monogram, cleanly centered.
 * - The five note-bars and two "ghost" notes exist only in the messy phase
 *   (base opacity 0) and dissolve during the resolve, so the jumble reads as
 *   5 notes and the monogram as one mark.
 * - Same 32x32 footprint as before; the header layout never shifts.
 * - `className` overrides the default 8×8 size (e.g. the /brand page renders
 *   it large); default keeps the header footprint.
 */
export function LivingLogo({ className = "h-8 w-8 shrink-0" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        strokeWidth={1}
        className="fill-slate-100 stroke-slate-200 dark:fill-slate-800 dark:stroke-slate-700"
      />
      {/* Messy phase only: five note-lines (1 emerald + 4 charcoal) + two ghost notes. */}
      <rect
        x="7"
        y="8.4"
        width="18"
        height="3.2"
        rx="1.6"
        className="ll-a ll-note ll-b1 fill-emerald-500 dark:fill-emerald-400"
      />
      <rect
        x="7"
        y="13.4"
        width="12.5"
        height="3.2"
        rx="1.6"
        className="ll-a ll-note ll-b2 fill-slate-700 dark:fill-slate-200"
      />
      <rect
        x="7"
        y="18.4"
        width="15.5"
        height="3.2"
        rx="1.6"
        className="ll-a ll-note ll-b3 fill-slate-700 dark:fill-slate-200"
      />
      <rect
        x="9.5"
        y="4.9"
        width="9"
        height="3.2"
        rx="1.6"
        className="ll-a ll-ghost ll-g4 fill-slate-700 dark:fill-slate-200"
      />
      <rect
        x="11.5"
        y="27.1"
        width="11"
        height="3.2"
        rx="1.6"
        className="ll-a ll-ghost ll-g5 fill-slate-700 dark:fill-slate-200"
      />
      {/* Resting frame: the CS monogram — emerald C arc wrapping a charcoal S.
          Both strokes draw themselves in during the resolve (stroke-dashoffset). */}
      <g className="ll-a ll-m">
        <path
          d="M23.07 24.43 A11 11 0 1 1 23.07 7.57"
          pathLength={100}
          fill="none"
          strokeWidth={4}
          strokeLinecap="round"
          className="ll-a ll-mc stroke-emerald-500 dark:stroke-emerald-400"
        />
        <path
          d="M19 13 A3 3 0 0 0 13 13 L19 19 A3 3 0 0 1 13 19"
          pathLength={100}
          fill="none"
          strokeWidth={3}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="ll-a ll-ms stroke-slate-700 dark:stroke-slate-200"
        />
      </g>
    </svg>
  );
}
