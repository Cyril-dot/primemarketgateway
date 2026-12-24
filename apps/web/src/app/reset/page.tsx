import Link from "next/link";
import { AuthShell } from "@/components/ui/AuthShell";
// SSR icon entries: this page is a server component, and the
// main phosphor entry calls createContext (client-only).
import { EnvelopeSimple } from "@phosphor-icons/react/dist/ssr/EnvelopeSimple";
import { ShieldCheck } from "@phosphor-icons/react/dist/ssr/ShieldCheck";
import { Key } from "@phosphor-icons/react/dist/ssr/Key";
import { ArrowRight } from "@phosphor-icons/react/dist/ssr/ArrowRight";

/**
 * Password reset.
 *
 * There is deliberately no self-serve reset form here: PrimeMarket Pay
 * has no email delivery wired up yet, so a "we emailed you a link"
 * flow would be a promise the platform cannot keep. Resets are
 * completed by the team instead — the merchant writes from their
 * registered address, support verifies it is really them, and a
 * new password is set on the account. This page exists so the
 * sign-in page's "Forgot password" link lands somewhere true.
 */
export default function ResetPage() {
  return (
    <AuthShell
      title="Reset your password"
      sub="Resets are completed by our team, so an account is never handed over on an unverified request."
      aside={{
        quote:
          "One checkout for MoMo, card and bank. One balance, one dashboard, every cedi accounted for.",
        name: "PrimeMarket Pay",
        role: "Merchant payments, Ghana",
      }}
    >
      <div className="grid gap-5">
        <ol className="grid gap-3 text-[0.92rem] text-[#55645C] leading-relaxed list-none">
          <li className="flex gap-3.5 rounded-2xl border border-[#DCE5DF] bg-[#F2F8F4] px-4 py-3.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#052E22] text-white">
              <EnvelopeSimple size={17} weight="regular" aria-hidden="true" />
            </span>
            <span>
              <b className="type-label block text-[0.9rem] text-[#0C1210]">1. Email us</b>
              Email <strong className="break-all text-[#052E22]">support@primemarketpay.com</strong> from the
              address you registered with, and say you need a password reset.
            </span>
          </li>
          <li className="flex gap-3.5 rounded-2xl border border-[#DCE5DF] bg-[#F2F8F4] px-4 py-3.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#0A7C42] text-white">
              <ShieldCheck size={17} weight="bold" aria-hidden="true" />
            </span>
            <span>
              <b className="type-label block text-[0.9rem] text-[#0C1210]">2. We verify it is you</b>
              We verify the request is really from you — a payment account is worth the two minutes this takes.
            </span>
          </li>
          <li className="flex gap-3.5 rounded-2xl border border-[#DCE5DF] bg-[#F2F8F4] px-4 py-3.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#D92D20] text-white">
              <Key size={17} weight="regular" aria-hidden="true" />
            </span>
            <span>
              <b className="type-label block text-[0.9rem] text-[#0C1210]">3. New password set</b>
              We set a new password on your account and confirm by reply. Sign in, and you are back.
            </span>
          </li>
        </ol>

        <a
          href="mailto:support@primemarketpay.com?subject=Password%20reset%20request"
          className="type-label inline-flex min-h-[52px] items-center justify-center gap-2 text-center text-[0.95rem] px-5 py-3.5 rounded-[14px] bg-[#052E22] text-white hover:bg-[#0A7C42] transition-colors shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)]"
        >
          <EnvelopeSimple size={17} weight="regular" aria-hidden="true" />
          Email support
          <ArrowRight size={16} weight="bold" aria-hidden="true" />
        </a>

        <p className="text-[0.86rem] text-[#55645C] text-center">
          Remembered it after all?{" "}
          <Link href="/login" className="font-semibold text-[#0A7C42] hover:text-[#052E22] hover:underline">
            Back to sign in
          </Link>
        </p>
      </div>
    </AuthShell>
  );
}
