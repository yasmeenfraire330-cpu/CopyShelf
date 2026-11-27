import { createFileRoute } from "@tanstack/react-router";

import { AccountMenu } from "~/components/AccountMenu";
import { AuthForm } from "~/components/AuthForm";
import { SITE_URL, socialMeta } from "~/lib/social";
import { LivingLogo } from "~/components/LivingLogo";
import { MobileMenu } from "~/components/MobileMenu";

const PAGE_TITLE = "Sign in — CopyShelf";
const PAGE_DESCRIPTION = "Sign in to your CopyShelf account.";

export const Route = createFileRoute("/signin")({
  head: () => ({
    meta: [
      { title: PAGE_TITLE },
      { name: "description", content: PAGE_DESCRIPTION },
      { name: "robots", content: "noindex" },
      ...socialMeta({
        title: PAGE_TITLE,
        description: PAGE_DESCRIPTION,
        url: `${SITE_URL}signin`,
      }),
    ],
  }),
  component: SignInPage,
});

function SignInPage() {
  return (
    <div className="min-h-dvh bg-white text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="border-b border-slate-200/80 bg-white/85 dark:border-white/10 dark:bg-slate-950/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
          <a href="/" className="flex items-center gap-2">
            <LivingLogo />
            <span className="text-sm font-bold tracking-tight sm:text-base">CopyShelf</span>
          </a>
          <MobileMenu
                      links={[
                        { label: "How it works", href: "/#how-it-works" },
                        { label: "Who it's for", href: "/#who-its-for" },
                        { label: "Pricing", href: "/#pricing" },
                        { label: "FAQ", href: "/faq" },
                      ]}
                    />
          <AccountMenu compact />
        </div>
      </header>
      <main className="mx-auto flex max-w-6xl flex-col items-center px-5 py-12 sm:py-16">
        <AuthForm mode="signin" />
      </main>
    </div>
  );
}
