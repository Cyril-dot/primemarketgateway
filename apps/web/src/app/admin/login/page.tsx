"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Mark } from "@/components/ui/Mark";
import { EyeToggle } from "@/components/ui/EyeToggle";
import { api, ApiError } from "@/lib/api";
import {
  IconBank, IconCard, IconDoc, IconPhone, IconScale, IconShield,
} from "@/components/admin/ui";

/**
 * Admin sign-in (v7).
 *
 * Its own page and its own cookie, separate from the merchant
 * login. Nothing here hints at whether an email exists: the API
 * returns one message for both wrong-password and no-such-user,
 * and this page shows exactly that message. A network failure
 * (backend unreachable) says so plainly instead of pretending
 * the credentials were wrong.
 *
 * Presentation: deep-green brand panel (stacked block on
 * phones) beside a white form card. Red is the console's
 * signal colour — the Admin chip, the primary action's accent
 * bar — never decoration elsewhere.
 */

const CAPABILITIES = [
  {
    title: "Role-based access",
    body: "Support, reviewer, finance and owner — each role sees only its own rooms.",
    icon: <IconShield size={17} />,
  },
  {
    title: "Every action audited",
    body: "Approvals, payouts, refunds and settings changes are recorded against the name that took them.",
    icon: <IconDoc size={17} />,
  },
  {
    title: "Money queues first",
    body: "Stuck payments, failed payouts and applications awaiting review surface before vanity numbers.",
    icon: <IconScale size={17} />,
  },
];

function BrandLockup({ markSize = 34, wordmarkCls = "text-[1.2rem]" }: { markSize?: number; wordmarkCls?: string }) {
  return (
    <span className="flex items-center gap-3 min-w-0">
      <Mark size={markSize} />
      <span className={`type-display ${wordmarkCls} tracking-tight text-white truncate`}>
        Prime<span className="text-[#6CE9A6]">Market</span> Pay
      </span>
      <span className="type-mono shrink-0 text-[0.62rem] font-semibold px-2 py-1 bg-[#D92D20] text-white uppercase tracking-[0.12em] rounded-full">
        Admin
      </span>
    </span>
  );
}

function MethodChips() {
  const methods = [
    { label: "Mobile money", icon: <IconPhone size={14} /> },
    { label: "Card", icon: <IconCard size={14} /> },
    { label: "Bank", icon: <IconBank size={14} /> },
  ];
  return (
    <div className="flex flex-wrap gap-2">
      {methods.map((m) => (
        <span
          key={m.label}
          className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.06] px-3 py-1.5 text-[0.78rem] font-medium text-white/85"
        >
          <span className="text-[#6CE9A6]">{m.icon}</span>
          {m.label}
        </span>
      ))}
    </div>
  );
}

export default function AdminLogin() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const form = new FormData(e.currentTarget);

    try {
      await api("/admin/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: form.get("email"), password: form.get("password") }),
      });
      router.push("/admin");
      router.refresh();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not reach the sign-in service. The backend may be down — try again in a moment.",
      );
      setBusy(false);
    }
  }

  return (
    <div className="min-h-[100dvh] bg-[#F4F7F5] text-[#0C1210] lg:grid lg:grid-cols-[1.05fr_1fr]">
      {/* ── Brand block (mobile) ─────────────────────────────────── */}
      <div className="relative overflow-hidden bg-[#052E22] text-white lg:hidden">
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-[radial-gradient(420px_240px_at_85%_0%,rgba(10,124,66,0.45),transparent_65%)]"
        />
        <div aria-hidden="true" className="absolute -right-16 -top-16 opacity-[0.08] rotate-12 pointer-events-none">
          <Mark size={260} />
        </div>
        <div className="relative px-5 pt-10 pb-9">
          <BrandLockup />
          <p className="type-display text-[1.45rem] leading-snug mt-6 max-w-[22ch]">
            Every entry balanced, every action recorded.
          </p>
          <div className="mt-5">
            <MethodChips />
          </div>
        </div>
        <div aria-hidden="true" className="relative h-1 bg-gradient-to-r from-[#D92D20] via-[#0A7C42] to-transparent" />
      </div>

      {/* ── Brand panel (desktop) ────────────────────────────────── */}
      <aside className="relative hidden lg:flex flex-col justify-between overflow-hidden bg-[#052E22] text-white p-12 xl:p-16">
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-[radial-gradient(640px_420px_at_85%_8%,rgba(10,124,66,0.4),transparent_65%),radial-gradient(520px_380px_at_0%_100%,rgba(217,45,32,0.14),transparent_60%)]"
        />
        <div aria-hidden="true" className="absolute -right-32 -bottom-24 opacity-[0.07] rotate-12 pointer-events-none">
          <Mark size={560} />
        </div>
        <div className="relative">
          <BrandLockup markSize={44} wordmarkCls="text-[1.45rem]" />
          <p className="type-mono text-[0.66rem] tracking-[0.16em] uppercase text-white/45 mt-3 ml-[2px]">
            Operations console
          </p>
        </div>

        <div className="relative">
          <p className="type-display text-[2.3rem] xl:text-[2.65rem] leading-[1.12] max-w-[17ch]">
            Every entry balanced, every action recorded.
          </p>
          <ul className="mt-10 grid gap-5 max-w-[450px]">
            {CAPABILITIES.map((row) => (
              <li key={row.title} className="flex items-start gap-3.5">
                <span className="grid place-items-center w-9 h-9 rounded-xl bg-white/10 ring-1 ring-white/20 text-[#6CE9A6] shrink-0">
                  {row.icon}
                </span>
                <span>
                  <span className="block type-label text-[0.94rem] text-white">{row.title}</span>
                  <span className="block text-[0.84rem] text-white/65 leading-relaxed mt-0.5">{row.body}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-10">
            <MethodChips />
          </div>
        </div>

        <p className="relative type-mono text-[0.64rem] tracking-[0.12em] uppercase text-white/35">
          Authorised operators only · access is logged
        </p>
      </aside>

      {/* ── Form side ────────────────────────────────────────────── */}
      <div className="relative flex items-start lg:items-center justify-center px-4 sm:px-6 pt-8 pb-12 lg:py-10">
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none bg-[radial-gradient(520px_320px_at_85%_88%,rgba(10,124,66,0.10),transparent_65%),radial-gradient(480px_300px_at_10%_0%,rgba(5,46,34,0.10),transparent_65%)]"
        />
        <div className="relative w-full max-w-[420px]">
          <div className="bg-white border border-[#DCE5DF] rounded-3xl p-6 sm:p-8 shadow-[0_24px_60px_-24px_rgba(5,46,34,0.35)] relative overflow-hidden">
            <span aria-hidden="true" className="absolute left-0 top-0 bottom-0 w-1 bg-[#D92D20]" />
            <p className="pm-label !text-[#B42318]">Admin console</p>
            <h1 className="type-display text-[1.75rem] text-[#0C1210] mt-1.5">Console sign in</h1>
            <p className="text-[0.9rem] text-[#5B6B61] mt-1.5 mb-7 leading-relaxed">
              Every action here is recorded against your name.
            </p>

            <form onSubmit={submit} className="grid gap-4">
              <div className="grid gap-1.5">
                <label htmlFor="email" className="type-label text-[0.82rem] text-[#33413A]">Email</label>
                <input
                  id="email"
                  name="email"
                  type="email"
                  required
                  autoComplete="username"
                  placeholder="you@primemarketpay.com"
                  className="px-3.5 py-3 rounded-xl bg-white border border-[#DCE5DF] text-[#0C1210] placeholder:text-[#9AA79E] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10"
                />
              </div>
              <div className="grid gap-1.5">
                <label htmlFor="password" className="type-label text-[0.82rem] text-[#33413A]">Password</label>
                <div className="relative">
                  <input
                    id="password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    required
                    autoComplete="current-password"
                    placeholder="Your console password"
                    className="w-full px-3.5 py-3 pr-11 rounded-xl bg-white border border-[#DCE5DF] text-[#0C1210] placeholder:text-[#9AA79E] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10"
                  />
                  <EyeToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword((v) => !v)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#7A8A80] hover:text-[#052E22]"
                  />
                </div>
              </div>

              {error && (
                <p
                  role="alert"
                  className="text-[0.86rem] leading-relaxed text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/40 rounded-xl px-3.5 py-2.5"
                >
                  {error}
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="type-label inline-flex w-full items-center justify-center gap-2 text-[0.95rem] px-5 py-3.5 rounded-full bg-[#052E22] text-white shadow-[0_14px_30px_-12px_rgba(5,46,34,0.65)] transition hover:bg-[#0A7C42] active:scale-[0.99] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {busy && (
                  <span
                    aria-hidden="true"
                    className="h-4 w-4 rounded-full border-2 border-white/35 border-t-white animate-spin"
                  />
                )}
                {busy ? "Signing in…" : "Sign in to the console"}
              </button>
            </form>
          </div>

          <p className="text-center text-[0.84rem] text-[#5B6B61] mt-5">
            Merchant instead?{" "}
            <Link href="/login" className="font-semibold text-[#0A7C42] hover:text-[#052E22] underline underline-offset-2">
              Merchant sign in
            </Link>
          </p>
          <p className="type-mono text-center text-[0.62rem] tracking-[0.12em] uppercase text-[#9AA79E] mt-3 lg:hidden">
            Authorised operators only · access is logged
          </p>
        </div>
      </div>
    </div>
  );
}
