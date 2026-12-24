"use client";

import Link from "next/link";
import { useEffect } from "react";
import { Mark } from "@/components/ui/Mark";

/**
 * Designed error boundary (v7). Client component per the App Router
 * contract: `reset()` re-renders the segment, so a transient failure
 * recovers in place without losing the visitor's place. The digest,
 * when Next provides one, is shown verbatim — it is the reference
 * support will ask for, and inventing friendlier text would hide it.
 * No error message is echoed back: messages can carry internals.
 */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[PrimeMarket Pay] route error", error);
  }, [error]);

  return (
    <main className="relative flex min-h-[100dvh] flex-col overflow-hidden bg-[#052E22] text-white">
      <div aria-hidden className="bg-dotgrid absolute inset-0 opacity-50" />
      <div
        aria-hidden
        className="absolute -top-40 left-[-6rem] h-96 w-96 rounded-full bg-[#D92D20]/25 blur-3xl"
      />
      <div
        aria-hidden
        className="absolute -bottom-48 right-[-6rem] h-96 w-96 rounded-full bg-[#0A7C42]/35 blur-3xl"
      />

      <header className="relative z-10 mx-auto flex w-full max-w-6xl items-center justify-between px-5 py-6 sm:px-8">
        <Link href="/" className="flex items-center gap-2.5" aria-label="PrimeMarket Pay home">
          <Mark size={36} />
          <span className="text-[1.05rem] font-extrabold tracking-tight">
            Prime<span className="text-[#6CE9A6]">Market</span> Pay
          </span>
        </Link>
        <Link
          href="/dashboard"
          className="rounded-full border border-white/25 px-4 py-2 text-[0.88rem] font-semibold transition hover:border-white/60 hover:bg-white/10"
        >
          Dashboard
        </Link>
      </header>

      <section className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col items-start justify-center px-5 py-14 sm:px-8">
        <p className="pm-rise type-mono flex items-center gap-2 text-[0.68rem] font-semibold uppercase tracking-[0.22em] text-[#ffb4ab]">
          <span aria-hidden className="h-[2px] w-8 rounded-full bg-[#D92D20]" />
          Something went wrong
        </p>

        <h1 className="pm-rise pm-rise-1 type-heading mt-5 max-w-[18ch] text-[2.3rem] leading-[1.1] sm:text-[3.2rem]">
          That page hit a snag on our side.
        </h1>
        <p className="pm-rise pm-rise-2 mt-4 max-w-[54ch] text-[1rem] leading-relaxed text-white/72">
          Nothing you did caused this, and no payment was started from this screen. Try
          again — if it keeps happening, head home or check the docs while we sort it out.
        </p>

        {error.digest && (
          <p className="pm-rise pm-rise-2 type-mono mt-5 rounded-2xl border border-white/15 bg-white/[0.06] px-4 py-3 text-[0.78rem] text-white/75">
            Reference for support: <span className="font-semibold text-[#6CE9A6]">{error.digest}</span>
          </p>
        )}

        <nav
          aria-label="Recovery actions"
          className="pm-rise pm-rise-3 mt-9 grid w-full max-w-xl gap-3 sm:grid-cols-3"
        >
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex items-center justify-center gap-2 rounded-full bg-[#D92D20] px-5 py-3.5 text-[0.95rem] font-bold text-white shadow-[0_16px_36px_-12px_rgba(217,45,32,0.8)] transition hover:bg-[#b42318] active:scale-[0.98]"
          >
            <svg width="16" height="16" viewBox="0 0 256 256" fill="none" aria-hidden>
              <path
                d="M224 128a96 96 0 1 1-28.1-67.9M224 32v56h-56"
                stroke="currentColor"
                strokeWidth="20"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Try again
          </button>
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-2 rounded-full bg-white px-5 py-3.5 text-[0.95rem] font-bold text-[#052E22] transition hover:bg-[#eef6f1] active:scale-[0.98]"
          >
            Go home
          </Link>
          <Link
            href="/docs"
            className="inline-flex items-center justify-center gap-2 rounded-full border border-white/30 px-5 py-3.5 text-[0.95rem] font-bold text-white transition hover:border-white/70 hover:bg-white/10 active:scale-[0.98]"
          >
            Read the docs
          </Link>
        </nav>

        <p className="pm-rise pm-rise-3 mt-8 text-[0.88rem] text-white/60">
          Mid-payment and unsure whether money moved?{" "}
          <Link href="/docs/errors#unknown" className="font-semibold text-[#6CE9A6] underline-offset-4 hover:underline">
            Read what “unknown” means
          </Link>{" "}
          before paying again.
        </p>
      </section>

      <div aria-hidden className="pm-brand-rule relative z-10" />
    </main>
  );
}
