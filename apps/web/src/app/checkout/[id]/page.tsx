"use client";

import React, { use } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck } from "@phosphor-icons/react";
import { Wordmark } from "@/components/ui/Mark";
import { CheckoutFlow } from "@/components/checkout/CheckoutFlow";
import { LockGlyph } from "@/components/checkout/LockGlyph";

/**
 * PrimeMarket Pay hosted checkout page — /checkout/[id].
 *
 * The full checkout experience: merchant, amount (principal +
 * service fee + total, in GH₵ only), the MoMo form and the live
 * prompt status, running the same direct MoMo push underneath.
 * Direct MoMo push BY DEFAULT (owner order, 2026-11-27): the
 * intent already knows the payer's phone + network, so the page
 * auto-verifies the stored contact on load and lands straight on
 * the consent screen — the payer checks the amount and the
 * registered account name and confirms, and only then does the
 * prompt go to their phone to approve with their MoMo PIN. An
 * intent with no stored phone falls back to the manual form.
 * No hosted redirect anywhere — this page IS the hosted checkout,
 * and the prompt goes straight to the phone.
 *
 * The flow itself lives in components/checkout/CheckoutFlow,
 * shared with the payment-link page's inline direct push so the
 * two can never drift apart. This page is only the shell: header,
 * footer, and the return detection (a reference or status in the
 * URL — read only to know a return happened, never trusted as
 * proof of payment; the verified status comes from the poll).
 *
 * Design (v7): Stripe/Paystack hosted-checkout craft in
 * PrimeMarket red + deep green on mint — merchant header and
 * amount summary in the deep-green panel (branded coin inline),
 * MoMo/Card/Bank tabs in the white form card, trust footer.
 * Card/bank charging is not wired: designed, validated, and
 * honestly labelled not enabled for the merchant.
 */

/** Params a return to our return_url may carry. Legacy: no rail
    sends the payer to an external payment page any more (direct
    MoMo prompt only), so these are read only to know a return
    happened — never trusted as proof of payment; the verified
    status comes from the backend poll. */
const RETURN_PARAMS = [
  "ref",
  "reference",
  "txn_ref",
  "tx_ref",
  "transaction_id",
];

function firstParam(v: string | string[] | undefined): string | null {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length > 0) return v[0];
  return null;
}

export default function CheckoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = use(params);
  const sp = use(searchParams);
  const router = useRouter();
  const cs = firstParam(sp.cs) ?? undefined;
  // A return carries a reference (or a status) in the URL. The
  // reference only says "a payment was attempted" — the verified
  // outcome still comes from the poll.
  const returnRef =
    RETURN_PARAMS.map((k) => firstParam(sp[k])).find((v) => v !== null) ?? null;
  const isReturn = returnRef !== null || firstParam(sp.status) !== null;

  return (
    <div className="min-h-[100dvh] bg-[#F2F8F4] flex flex-col relative">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-56 bg-[radial-gradient(ellipse_75%_100%_at_50%_0%,rgba(10,124,66,0.12),transparent)]" />
      <header className="sticky top-0 z-30 border-b border-[#DCE5DF] bg-white/92 backdrop-blur">
        <div className="w-full max-w-[1060px] mx-auto px-4 py-3 flex items-center gap-3">
          <Wordmark size={26} />
          <span className="ml-auto inline-flex items-center gap-1.5 shrink-0 rounded-full bg-[#EAF6F0] px-3 py-1.5 ring-1 ring-[#BFE3D2]">
            <LockGlyph />
            <span className="text-[0.85rem] text-[#052E22] font-bold whitespace-nowrap">Secure<span className="hidden min-[420px]:inline"> checkout</span></span>
            <span className="relative flex w-2 h-2" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full rounded-full bg-[#0A7C42] opacity-60 animate-ping" />
              <span className="relative inline-flex rounded-full w-2 h-2 bg-[#0A7C42]" />
            </span>
          </span>
        </div>
        <div aria-hidden="true" className="h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
      </header>

      <main className="relative flex-1 w-full max-w-[1060px] mx-auto px-4 py-5 sm:py-7 flex flex-col gap-4">
        <CheckoutFlow
          id={id}
          cs={cs}
          isReturn={isReturn}
          autoVerifyStored
          layout="split"
          onStartNew={(data) => {
            // A NEW payment session after this one completes (owner
            // order, 2026-11-27): back to the payment link this
            // checkout came from — a fresh form there — or back to
            // the shop. The flow only offers the button (and only
            // auto-starts on a refresh) when one of those exists.
            if (data.payment_link_slug) router.push(`/pay/${data.payment_link_slug}`);
            else if (data.return_url) window.location.href = data.return_url;
          }}
        />
      </main>

      <footer className="relative border-t border-[#DCE5DF] bg-white px-5 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-center">
        <p className="flex items-start justify-center gap-2 text-[0.9rem] text-[#3E4F45] max-w-[46ch] mx-auto leading-relaxed">
          <ShieldCheck size={17} weight="bold" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
          <span>Never share your PIN on this page. Mobile money is approved on your phone.</span>
        </p>
        <p className="mt-3 text-[0.88rem] text-[#55645C]">
          Need help? <a href="/docs/payments" className="font-bold text-[#0A7C42] underline underline-offset-2">Payment help</a> · <a href="mailto:support@primemarketpay.com" className="font-bold text-[#0A7C42] underline underline-offset-2">support@primemarketpay.com</a>
        </p>
        <p className="type-mono mt-3 text-[0.68rem] uppercase tracking-[0.12em] text-[#8A978F]">
          Powered by PrimeMarket Pay
        </p>
      </footer>
    </div>
  );
}

