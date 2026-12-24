"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { DeviceMobile, ShieldCheck, CreditCard, Bank } from "@phosphor-icons/react";
import { Wordmark, Mark, MarkGlyph } from "@/components/ui/Mark";

/**
 * Split auth layout: form card on a mint ground, deep-green brand
 * panel on the side (PrimeMarket red + green, dot grid, ghost
 * glyph, a live-looking checkout fragment, then the quote).
 *
 * On mobile the brand panel is dropped rather than stacked (a
 * decorative panel above a form is just something to scroll past)
 * and a compact lockup carries the brand at the top. Entrance is
 * a short shallow rise, capped at 300ms, never from near-zero
 * opacity; reduced motion renders everything in its final state.
 * The checkout fragment is a generic demo — labelled as such,
 * no real merchant, no invented figures presented as live data.
 */
export function AuthShell({
  children,
  title,
  sub,
  aside,
}: {
  children: ReactNode;
  title: string;
  sub: string;
  aside: { quote: string; name: string; role: string };
}) {
  const still = useReducedMotion();

  const rise = (delay: number) =>
    still
      ? {}
      : {
          initial: { opacity: 0.85, y: 4 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.3, delay: Math.min(delay, 0.1), ease: [0.22, 0.8, 0.24, 1] as const },
        };

  return (
    <div className="min-h-[100dvh] grid lg:grid-cols-[1fr_0.92fr] bg-[#F2F8F4]">
      {/* ============================ FORM ============================ */}
      <div className="relative flex flex-col px-4 py-6 sm:px-10 sm:py-8 lg:px-14 lg:py-10">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-[radial-gradient(ellipse_70%_100%_at_50%_0%,rgba(10,124,66,0.10),transparent)]" />
        <Link href="/" className="relative hidden lg:inline-flex self-start" aria-label="PrimeMarket Pay home">
          <Wordmark size={28} />
        </Link>

        {/* Mobile: compact lockup, brand first, form second. */}
        <motion.div {...rise(0)} className="relative lg:hidden flex flex-col items-center text-center mt-1 mb-6">
          <Mark size={50} />
          <span className="type-display text-[1.05rem] tracking-tight mt-3">
            <span className="text-[#0C1210]">Prime</span>
            <span className="text-[#0A7C42]">Market</span>
            <span className="text-[#0C1210]"> Pay</span>
            <span aria-hidden="true" className="text-[#D92D20]">.</span>
          </span>
          <span className="eyebrow text-[#55645C] mt-1.5">Payment infrastructure</span>
          <span aria-hidden="true" className="mt-4 h-[3px] w-14 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
        </motion.div>

        <div className="relative flex-1 flex items-center justify-center w-full py-2">
          <motion.div
            {...rise(0.08)}
            className="w-full max-w-[440px] bg-white border border-[#DCE5DF] rounded-[24px] shadow-[0_1px_2px_rgba(5,46,34,0.05),0_24px_48px_-24px_rgba(5,46,34,0.25)] px-5 py-7 sm:px-9 sm:py-10"
          >
            <h1 className="type-heading text-[1.7rem] sm:text-[1.85rem] text-[#0C1210] mb-2">{title}</h1>
            <p className="text-[0.93rem] text-[#55645C] mb-7 leading-relaxed">{sub}</p>
            {children}
          </motion.div>
        </div>

        <p className="relative mt-8 flex items-center justify-center lg:justify-start gap-2 type-mono text-[0.7rem] text-[#55645C]">
          <ShieldCheck size={14} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
          PrimeMarket Pay Ltd, Accra
        </p>
      </div>

      {/* ============================ BRAND ============================ */}
      <aside className="hidden lg:flex relative overflow-hidden bg-[#052E22] flex-col justify-between gap-10 p-12 xl:p-14">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          <div className="bg-dotgrid absolute inset-0 opacity-60 [mask-image:radial-gradient(ellipse_80%_70%_at_50%_0%,black,transparent)]" />
          <div
            className="absolute -top-40 -right-32 h-[480px] w-[560px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(217,45,32,0.28) 0%, transparent 65%)" }}
          />
          <div
            className="absolute bottom-[-160px] left-[-80px] h-[420px] w-[520px] rounded-full blur-3xl"
            style={{ background: "radial-gradient(circle, rgba(10,124,66,0.45) 0%, transparent 65%)" }}
          />
          <MarkGlyph size={380} className="absolute -bottom-24 -right-20 text-white/[0.05] rotate-12" />
        </div>

        <motion.div {...rise(0.15)} className="relative">
          <Wordmark size={36} tone="light" />
          <p className="eyebrow text-[#9DB3A8] mt-4">MoMo · Card · Bank — one checkout</p>
        </motion.div>

        {/* Product fragment: the hosted checkout, generic demo. */}
        <motion.div {...rise(0.22)} className="relative" aria-hidden="true">
          <div className="max-w-[420px] rounded-[20px] bg-white p-5 shadow-[0_32px_64px_-24px_rgba(0,0,0,0.55)] rotate-[-1deg]">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#052E22] type-display text-[0.95rem] text-white">D</span>
              <span className="min-w-0">
                <span className="type-label block truncate text-[0.92rem] text-[#0C1210]">Demo Store</span>
                <span className="block text-[0.78rem] text-[#55645C]">Demo checkout — no real money moves</span>
              </span>
              <span className="ml-auto type-display text-[1.05rem] tabular-nums text-[#0C1210]">GH₵250.00</span>
            </div>
            <div className="mt-4 grid grid-cols-3 gap-1 rounded-xl bg-[#F2F8F4] p-1 text-center text-[0.78rem] font-bold">
              <span className="flex items-center justify-center gap-1.5 rounded-lg bg-[#052E22] px-2 py-2 text-white">
                <DeviceMobile size={14} weight="bold" /> MoMo
              </span>
              <span className="flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[#55645C]">
                <CreditCard size={14} weight="bold" /> Card
              </span>
              <span className="flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[#55645C]">
                <Bank size={14} weight="bold" /> Bank
              </span>
            </div>
            <div className="mt-4 flex items-center gap-3 rounded-xl border border-[#DCE5DF] bg-[#F2F8F4] px-3.5 py-3">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#0A7C42] opacity-60" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#0A7C42]" />
              </span>
              <span className="text-[0.85rem] leading-snug text-[#0C1210]">
                Prompt sent — approve it on your phone with your MoMo PIN.
              </span>
            </div>
            <div className="mt-4 flex items-center gap-2 text-[0.75rem] font-semibold text-[#55645C]">
              <ShieldCheck size={14} weight="bold" className="text-[#0A7C42]" />
              Secured by PrimeMarket Pay
              <span aria-hidden="true" className="ml-auto h-[3px] w-10 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
            </div>
          </div>
        </motion.div>

        <motion.div {...rise(0.3)} className="relative">
          <div className="w-10 h-[3px] rounded-full bg-[#D92D20] mb-6" />
          <blockquote className="type-heading text-[1.3rem] leading-[1.4] text-white mb-5 max-w-[42ch]">
            &ldquo;{aside.quote}&rdquo;
          </blockquote>
          <b className="type-label block text-[0.86rem] text-white">{aside.name}</b>
          <span className="type-mono text-[0.75rem] text-[#9DB3A8]">{aside.role}</span>
          <p className="type-mono text-[0.7rem] text-[#9DB3A8] mt-8">Test keys issued on signup</p>
        </motion.div>
      </aside>
    </div>
  );
}
