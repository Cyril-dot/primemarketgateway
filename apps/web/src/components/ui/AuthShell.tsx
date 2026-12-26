"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { motion, useReducedMotion } from "motion/react";
import { DeviceMobile, ShieldCheck, CreditCard, Bank, ArrowUpRight, Lock } from "@phosphor-icons/react";
import { Wordmark, Mark, MarkGlyph } from "@/components/ui/Mark";
import { usePlatformRates, fmtBps } from "@/lib/rates";

/**
 * Split auth layout (v8): deep-green brand panel + clean form
 * panel. Brand side carries the headline, MoMo/card/bank chips,
 * a labelled demo balance + checkout fragment and the pricing
 * facts (platform-default customer fee / withdrawal rates, live from /v1/rates). Mobile collapses to a
 * compact deep-green brand band above the form card — true
 * phone sizing, nothing to scroll past. The fragments are
 * generic demos, labelled as such; no real merchant, no
 * invented figures presented as live data, no testimonials.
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
  const rates = usePlatformRates();

  const rise = (delay: number) =>
    still
      ? {}
      : {
          initial: { opacity: 0.85, y: 4 },
          animate: { opacity: 1, y: 0 },
          transition: { duration: 0.3, delay: Math.min(delay, 0.1), ease: [0.22, 0.8, 0.24, 1] as const },
        };

  return (
    <div className="min-h-[100dvh] grid lg:grid-cols-[1fr_0.95fr] bg-[#F2F8F4]">
      {/* ============================ FORM ============================ */}
      <div className="relative flex flex-col px-4 py-5 sm:px-10 sm:py-8 lg:px-14 lg:py-10">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-[radial-gradient(ellipse_70%_100%_at_50%_0%,rgba(10,124,66,0.12),transparent)]" />
        <div className="relative hidden lg:flex items-center justify-between">
          <Link href="/" className="inline-flex" aria-label="PrimeMarket Pay home">
            <Wordmark size={28} />
          </Link>
          <Link href="/docs" className="type-label text-[0.82rem] text-[#55645C] hover:text-[#052E22]">
            Developers
          </Link>
        </div>

        {/* Mobile: compact deep-green brand band. */}
        <motion.div
          {...rise(0)}
          className="relative lg:hidden overflow-hidden rounded-[20px] bg-[#052E22] px-5 py-5 mb-5"
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_90%_100%_at_50%_0%,black,transparent)]" />
            <div className="absolute -top-16 -right-10 h-40 w-48 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.35) 0%, transparent 65%)" }} />
            <MarkGlyph size={150} className="absolute -bottom-14 -right-8 text-white/[0.06] rotate-12" />
          </div>
          <div className="relative flex items-center gap-3">
            <Mark size={40} blade="#f9fafb" core="#D92D20" />
            <span className="min-w-0">
              <span className="type-display block whitespace-nowrap text-[0.98rem] tracking-tight text-white">PrimeMarket Pay<span aria-hidden="true" className="text-[#D92D20]">.</span></span>
              <span className="eyebrow block whitespace-nowrap text-[#9DB3A8] mt-0.5">MoMo · Card · Bank</span>
            </span>
            <span className="ml-auto hidden min-[360px]:inline-block shrink-0 rounded-full border border-white/25 bg-white/10 px-2.5 py-1 type-mono text-[0.66rem] text-white">{fmtBps(rates.customerBps)} / {fmtBps(rates.withdrawalBps)}</span>
          </div>
          <p className="relative type-heading text-[1.12rem] leading-snug text-white mt-4">
            Get paid by MoMo, card and bank — from one checkout.
          </p>
        </motion.div>

        <div className="relative flex-1 flex items-center justify-center w-full py-1">
          <motion.div
            {...rise(0.08)}
            className="w-full max-w-[452px] bg-white border border-[#DCE5DF] rounded-[24px] shadow-[0_1px_2px_rgba(5,46,34,0.05),0_28px_56px_-24px_rgba(5,46,34,0.30)] px-5 py-7 sm:px-9 sm:py-10"
          >
            <span aria-hidden="true" className="block h-[3px] w-12 rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42] mb-5" />
            <h1 className="type-heading text-[1.75rem] sm:text-[1.95rem] leading-tight text-[#0C1210] mb-2">{title}</h1>
            <p className="text-[0.93rem] text-[#55645C] mb-7 leading-relaxed">{sub}</p>
            {children}
          </motion.div>
        </div>

        <p className="relative mt-7 flex flex-wrap items-center justify-center lg:justify-between gap-2 type-mono text-[0.7rem] text-[#55645C]">
          <span className="flex items-center gap-1.5">
            <ShieldCheck size={14} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
            PrimeMarket Pay Ltd, Accra
          </span>
          <span className="hidden sm:flex items-center gap-1.5">
            <Lock size={13} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
            API keys issued after approval
          </span>
        </p>
      </div>

      {/* ============================ BRAND ============================ */}
      <aside className="hidden lg:flex relative overflow-hidden bg-[#052E22] flex-col justify-between gap-7 p-10 xl:p-12">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          <div className="bg-dotgrid absolute inset-0 opacity-60 [mask-image:radial-gradient(ellipse_80%_70%_at_50%_0%,black,transparent)]" />
          <div className="absolute -top-40 -right-32 h-[480px] w-[560px] rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.28) 0%, transparent 65%)" }} />
          <div className="absolute bottom-[-160px] left-[-80px] h-[420px] w-[520px] rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(10,124,66,0.45) 0%, transparent 65%)" }} />
          <MarkGlyph size={380} className="absolute -bottom-24 -right-20 text-white/[0.05] rotate-12" />
        </div>

        <motion.div {...rise(0.12)} className="relative">
          <Wordmark size={36} tone="light" />
          <h2 className="type-heading text-[1.85rem] xl:text-[2.1rem] leading-[1.15] text-white mt-6 max-w-[16ch]">
            Get paid by MoMo, card and bank — <span className="text-[#7BD6A4]">from one checkout.</span>
          </h2>
          <div className="flex flex-wrap gap-2 mt-6" aria-label="Payment methods">
            {[
              { icon: <DeviceMobile size={15} weight="bold" aria-hidden="true" />, label: "MTN · Telecel · AT MoMo" },
              { icon: <CreditCard size={15} weight="bold" aria-hidden="true" />, label: "Visa · Mastercard" },
              { icon: <Bank size={15} weight="bold" aria-hidden="true" />, label: "Bank transfer" },
            ].map((m) => (
              <span key={m.label} className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.07] px-3 py-1.5 text-[0.8rem] font-semibold text-white">
                <span className="text-[#7BD6A4]">{m.icon}</span>
                {m.label}
              </span>
            ))}
          </div>
        </motion.div>

        {/* Product fragments: demo balance + hosted checkout. */}
        <motion.div {...rise(0.2)} className="relative" aria-hidden="true">
          <div className="relative max-w-[440px]">
            <div className="rounded-[20px] border border-white/15 bg-white/[0.07] backdrop-blur px-5 py-4 rotate-[1.2deg] translate-x-6">
              <div className="flex items-center justify-between gap-3">
                <span className="eyebrow text-[#9DB3A8]">Available balance · Demo</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-[#0A7C42] px-2 py-0.5 text-[0.7rem] font-bold text-white">
                  <ArrowUpRight size={11} weight="bold" /> Payout ready
                </span>
              </div>
              <p className="type-display text-[1.7rem] tabular-nums text-white mt-1.5">GH₵12,480.50</p>
              <div className="mt-3 grid grid-cols-3 gap-2 text-[0.72rem] font-semibold">
                <span className="rounded-lg bg-white/10 px-2 py-1.5 text-[#C8E6D5]">MoMo GH₵8,210</span>
                <span className="rounded-lg bg-white/10 px-2 py-1.5 text-[#C8E6D5]">Card GH₵2,940</span>
                <span className="rounded-lg bg-white/10 px-2 py-1.5 text-[#C8E6D5]">Bank GH₵1,330</span>
              </div>
            </div>

            <div className="relative -mt-3 rounded-[20px] bg-white p-5 shadow-[0_32px_64px_-24px_rgba(0,0,0,0.55)] rotate-[-1deg]">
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
          </div>
        </motion.div>

        <motion.div {...rise(0.28)} className="relative">
          <div className="grid grid-cols-3 gap-3 max-w-[460px]">
            {[
              { big: fmtBps(rates.customerBps), small: "customer fee on top" },
              { big: fmtBps(rates.withdrawalBps), small: "withdrawal fee" },
              { big: "3", small: "ways to get paid" },
            ].map((f) => (
              <div key={f.small} className="rounded-2xl border border-white/15 bg-white/[0.06] px-4 py-3">
                <p className="type-display text-[1.35rem] tabular-nums text-white">{f.big}</p>
                <p className="text-[0.74rem] text-[#9DB3A8] mt-0.5">{f.small}</p>
              </div>
            ))}
          </div>
          <div className="w-10 h-[3px] rounded-full bg-[#D92D20] mt-6 mb-4" />
          <blockquote className="type-heading text-[1.22rem] leading-[1.4] text-white mb-4 max-w-[42ch]">
            &ldquo;{aside.quote}&rdquo;
          </blockquote>
          <b className="type-label block text-[0.86rem] text-white">{aside.name}</b>
          <span className="type-mono text-[0.75rem] text-[#9DB3A8]">{aside.role}</span>
        </motion.div>
      </aside>
    </div>
  );
}
