import { OutputCard, useCopyToClipboard } from "~/components/CopyControls";
import { EXAMPLE_COPY, EXAMPLE_INPUT } from "~/lib/example-output";
import {
  DESCRIPTION_MAX_WORDS,
  DESCRIPTION_MIN_WORDS,
} from "~/lib/generation-core";

/**
 * The landing page's "Example output" section: the four copy blocks in the exact
 * shape and styling a real generation produces (same OutputCard components the
 * generator and history use), next to the sample input it is presented as coming
 * from.
 *
 * Honesty rules baked in here:
 *  - The section is labelled as a fixed example in three places (badge, caption,
 *    and a note under the cards) — it must never read as a live generation.
 *  - Content lives in ~/lib/example-output and is held to the generator's own
 *    format limits by src/lib/__tests__/example-output.test.ts.
 */

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

export function ExampleOutput() {
  const clipboard = useCopyToClipboard();
  const { title, bullets, description, metaDescription } = EXAMPLE_COPY;
  const bulletsText = bullets.map((bullet) => `- ${bullet}`).join("\n");

  return (
    <section className="mx-auto max-w-6xl px-5 py-12 sm:py-16">
      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl dark:text-white">
            Example output
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600 dark:text-slate-300">
            This is a fixed example, written up front to show the format — not something the
            generator just wrote. Yours will be written from your own notes.
          </p>
        </div>
        <span className="inline-flex w-fit items-center gap-1.5 rounded-full border border-slate-300 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-600 dark:border-white/15 dark:bg-white/5 dark:text-slate-300">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} className="h-3.5 w-3.5" aria-hidden>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v13m0 0-4-4m4 4 4-4M5 21h14" />
          </svg>
          Static example — not a live generation
        </span>
      </div>

      <div className="mx-auto max-w-3xl">
        {/* The sample input, so the example is traceable to what a merchant typed. */}
        <div className="rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 p-4 dark:border-white/15 dark:bg-white/5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-500 uppercase tracking-wide dark:text-slate-400">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="m16.5 3.5 4 4L7 21H3v-4L16.5 3.5Z" />
            </svg>
            What the merchant typed
          </p>
          <p className="mt-2 text-sm text-slate-900 dark:text-white">
            <span className="font-semibold">{EXAMPLE_INPUT.productName}</span>
            <span className="text-slate-500 dark:text-slate-400"> · {EXAMPLE_INPUT.category} · {EXAMPLE_INPUT.targetCustomer}</span>
          </p>
          <pre className="mt-2 overflow-x-auto text-xs leading-relaxed whitespace-pre-wrap text-slate-600 dark:text-slate-300">{EXAMPLE_INPUT.rawNotes}</pre>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
            Tone: confident &amp; premium. Every fact in the copy below comes from these notes —
            nothing else was added.
          </p>
        </div>

        {/* Divider that marks where the entered info ends and the generated-style
            output begins, so the two halves read as clearly different things. */}
        <div className="my-4 flex items-center gap-3" aria-hidden>
          <span className="h-px flex-1 bg-slate-200 dark:bg-white/10" />
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold tracking-wide text-emerald-700 uppercase dark:text-emerald-300">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v2m0 14v2M5.6 5.6l1.4 1.4m10 10 1.4 1.4M3 12h2m14 0h2M5.6 18.4 7 17m10-10 1.4-1.4" />
            </svg>
            What CopyShelf wrote from it
          </span>
          <span className="h-px flex-1 bg-slate-200 dark:bg-white/10" />
        </div>

        <div className="space-y-3">
          <OutputCard
            title="Title"
            helper={`${String([...title].length)}/60 characters`}
            copyKey="example-title"
            copyText={title}
            clipboard={clipboard}
          >
            <p className="font-medium text-slate-900 dark:text-white">{title}</p>
          </OutputCard>

          <OutputCard
            title="Benefit bullets"
            helper={`${String(bullets.length)} of 5`}
            copyKey="example-bullets"
            copyText={bulletsText}
            clipboard={clipboard}
          >
            <ul className="space-y-1.5">
              {bullets.map((bullet, index) => (
                <li key={index} className="flex gap-2">
                  <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                  <span>{bullet}</span>
                </li>
              ))}
            </ul>
          </OutputCard>

          <OutputCard
            title="Description"
            helper={`${String(wordCount(description))} words (target ${DESCRIPTION_MIN_WORDS}–${DESCRIPTION_MAX_WORDS})`}
            copyKey="example-description"
            copyText={description}
            clipboard={clipboard}
          >
            <div className="space-y-2">
              {description.split("\n\n").map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
              ))}
            </div>
          </OutputCard>

          <OutputCard
            title="SEO meta description"
            helper={`${String([...metaDescription].length)}/155 characters`}
            copyKey="example-meta"
            copyText={metaDescription}
            clipboard={clipboard}
          >
            <p>{metaDescription}</p>
          </OutputCard>
        </div>

        <p className="mt-3 text-[11px] leading-relaxed text-slate-600 dark:text-slate-500">
          Fixed example text, kept to the same length rules as every real generation (title ≤ 60
          characters, 5 bullets, 60–150-word description, meta ≤ 155 characters). The copy buttons
          here copy the example itself.
        </p>
      </div>
    </section>
  );
}
