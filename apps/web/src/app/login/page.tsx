"use client";

import { useState } from "react";
import Link from "next/link";
import { motion, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { AuthShell } from "@/components/ui/AuthShell";
import { Field } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { ArrowRight, ShieldCheck, WarningCircle, EnvelopeSimple, Lock, IdentificationCard } from "@phosphor-icons/react";

export default function LoginPage() {
  const router = useRouter();
  const still = useReducedMotion();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const f = new FormData(e.currentTarget);
    try {
      await api("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: f.get("email"), password: f.get("password") }),
      });
      // Route by approval status: only an active merchant goes to
      // the dashboard. Anyone still awaiting approval goes
      // straight to /pending — never via a dashboard flash. If
      // /me cannot be read, /dashboard's own gate decides.
      let dest = "/dashboard";
      try {
        const me = await api<{ merchant: { status: string } | null }>("/me");
        if (!me.merchant || me.merchant.status !== "active") dest = "/pending";
      } catch { /* dashboard gate handles it */ }
      router.push(dest);
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in.");
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Welcome back"
      sub="Sign in to your merchant dashboard — balance, payments and payouts in one place."
      aside={{
        quote:
          "One checkout for MoMo, card and bank. One balance, one dashboard, every cedi accounted for.",
        name: "PrimeMarket Pay",
        role: "Merchant payments, Ghana",
      }}
    >
      <form onSubmit={submit} className="grid gap-5">
        <Field label="Email" name="email" type="email" autoComplete="email" placeholder="you@business.com" required icon={<EnvelopeSimple size={18} weight="regular" aria-hidden="true" />} />
        <Field label="Password" name="password" type="password" autoComplete="current-password" placeholder="Your password" required icon={<Lock size={18} weight="regular" aria-hidden="true" />} />

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-[0.84rem]">
          <label className="flex items-center gap-2 whitespace-nowrap text-[#55645C] cursor-pointer">
            <input type="checkbox" name="remember" className="accent-[#0A7C42] w-4 h-4" />
            Keep me signed in
          </label>
          <Link href="/reset" className="whitespace-nowrap font-semibold text-[#0A7C42] hover:text-[#052E22] hover:underline">
            Forgot password
          </Link>
        </div>

        {error && (
          <motion.p
            role="alert"
            initial={still ? false : { opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className="flex items-start gap-2 text-[0.86rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5"
          >
            <WarningCircle size={16} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
            {error}
          </motion.p>
        )}

        <Button type="submit" variant="green" full size="lg" disabled={busy}>
          {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
          {busy ? "Signing in…" : "Sign in"}
          {!busy && <ArrowRight size={16} weight="bold" aria-hidden="true" />}
        </Button>
        <p className="flex items-center justify-center gap-1.5 text-[0.82rem] text-[#55645C]">
          <ShieldCheck size={14} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
          Protected sign-in for your merchant account.
        </p>
      </form>

      <div className="mt-7 border-t border-dashed border-[#DCE5DF] pt-5 text-center">
        <p className="text-[0.88rem] text-[#55645C]">No account yet?</p>
        <Button href="/register" variant="outline" full className="mt-3">
          Open an account <ArrowRight size={16} weight="bold" aria-hidden="true" />
        </Button>
        <p className="mt-5 text-[0.82rem] text-[#8A978F]">
          PrimeMarket Pay operator?{" "}
          <Link href="/admin/login" className="inline-flex items-center gap-1 font-semibold text-[#55645C] hover:text-[#052E22] hover:underline">
            <IdentificationCard size={14} weight="bold" aria-hidden="true" />
            Admin sign in
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
