import type { Metadata } from "next";
import Link from "next/link";
import { Mark } from "@/components/ui/Mark";

export const metadata: Metadata = {
  title: "Page not found",
  description: "That PrimeMarket Pay page does not exist. Head back home, open the docs, or go to your dashboard.",
};

/**
 * Designed 404 (v7): deep-green brand panel, oversized Sora 404 with
 * the red market bar, and the three places a lost visitor actually
 * wants — home, docs, dashboard — plus sign-in. Mobile-first: every
 * action is a full-width tap target at 320px.
 */
export default function NotFound() {
  return (
    <main className="relative flex min-h-[100dvh] flex-col overflow-hidden bg-[#052E22] text-white">
      <div aria-hidden className="bg-dotgrid absolute inset-0 opacity-50" />
      <div
        aria-hidden
        className="absolute -top-40 right-[-6rem] h-96 w-96 rounded-full bg-[#0A7C42]/35 blur-3xl"
      />
      <div
        aria-hidden
        className="absolute -bottom-48 left-[-6rem] h-96 w-96 rounded-full bg-[#D92D20]/25 blur-3xl"
      />

      <header className="relative z-10 mx-auto flex w-full max-w-6xl items-center justify-between px-5 py-6 sm:px-8">
        <Link href="/" className="flex items-center gap-2.5" aria-label="PrimeMarket Pay home">
          <Mark size={36} />
          <span className="text-[1.05rem] font-extrabold tracking-tight">
            Prime<span className="text-[#6CE9A6]">Market</span> Pay
          </span>
        </Link>
        <Link
          href="/login"
          className="rounded-full border border-white/25 px-4 py-2 text-[0.88rem] font-semibold transition hover:border-white/60 hover:bg-white/10"
        >
          Sign in
        </Link>
      </header>

      <section className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col items-start justify-center px-5 py-14 sm:px-8">
        <p className="pm-rise type-mono flex items-center gap-2 text-[0.68rem] font-semibold uppercase tracking-[0.22em] text-[#6CE9A6]">
          <span aria-hidden className="h-[2px] w-8 rounded-full bg-[#D92D20]" />
          Error 404 · Page not found
        </p>

        <h1 className="pm-rise pm-rise-1 type-display mt-5 text-[5.5rem] leading-[0.95] tracking-tight sm:text-[8.5rem]">
          4<span className="text-[#D92D20]">0</span>4
        </h1>

        <p className="pm-rise pm-rise-2 type-heading mt-4 max-w-[22ch] text-[1.6rem] leading-[1.2] sm:text-[2rem]">
          This page never made it to market.
        </p>
        <p className="pm-rise pm-rise-2 mt-3 max-w-[52ch] text-[1rem] leading-relaxed text-white/72">
          The link may be old, or the address may have a typo. Your money, payments and
          dashboard are exactly where you left them — pick a way back in.
        </p>

        <nav
          aria-label="Ways back"
          className="pm-rise pm-rise-3 mt-9 grid w-full max-w-xl gap-3 sm:grid-cols-3"
        >
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-2 rounded-full bg-[#D92D20] px-5 py-3.5 text-[0.95rem] font-bold text-white shadow-[0_16px_36px_-12px_rgba(217,45,32,0.8)] transition hover:bg-[#b42318] active:scale-[0.98]"
          >
            Go home
            <svg width="16" height="16" viewBox="0 0 256 256" fill="none" aria-hidden>
              <path d="M40 128h176M144 56l72 72-72 72" stroke="currentColor" strokeWidth="20" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Link>
          <Link
            href="/docs"
            className="inline-flex items-center justify-center gap-2 rounded-full bg-white px-5 py-3.5 text-[0.95rem] font-bold text-[#052E22] transition hover:bg-[#eef6f1] active:scale-[0.98]"
          >
            Read the docs
          </Link>
          <Link
            href="/dashboard"
            className="inline-flex items-center justify-center gap-2 rounded-full border border-white/30 px-5 py-3.5 text-[0.95rem] font-bold text-white transition hover:border-white/70 hover:bg-white/10 active:scale-[0.98]"
          >
            Dashboard
          </Link>
        </nav>

        <p className="pm-rise pm-rise-3 mt-8 text-[0.88rem] text-white/60">
          Looking for something specific?{" "}
          <Link href="/docs/payments" className="font-semibold text-[#6CE9A6] underline-offset-4 hover:underline">
            Payments reference
          </Link>{" "}
          ·{" "}
          <Link href="/docs/webhooks" className="font-semibold text-[#6CE9A6] underline-offset-4 hover:underline">
            Webhooks
          </Link>{" "}
          ·{" "}
          <Link href="/docs/errors" className="font-semibold text-[#6CE9A6] underline-offset-4 hover:underline">
            Error codes
          </Link>{" "}
          ·{" "}
          <Link href="/register" className="font-semibold text-[#6CE9A6] underline-offset-4 hover:underline">
            Create an account
          </Link>
        </p>
      </section>

      <div aria-hidden className="pm-brand-rule relative z-10" />
    </main>
  );
}
