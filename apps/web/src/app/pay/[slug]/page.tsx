"use client";

import React, { use, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  DeviceMobile, CreditCard, Bank, ShieldCheck, ArrowRight, ArrowUpRight,
  CheckCircle, WarningCircle, Storefront, LinkBreak, Clock,
} from "@phosphor-icons/react";
import { Wordmark } from "@/components/ui/Mark";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import { GoldCoin } from "@/components/checkout/GoldCoin";
import { CheckoutFlow, CardBankForm, Rise, pmLog, type MomoNetwork } from "@/components/checkout/CheckoutFlow";
import { LockGlyph } from "@/components/checkout/LockGlyph";
import { api, ApiError } from "@/lib/api";

/**
 * The public payment-link page: /pay/<slug>
 *
 * What a customer sees when they open a merchant's link or scan
 * their QR code. Two ways to pay, one number:
 *
 *   (a) Pay with Mobile Money — primary, default, first. The
 *       number goes in here, the prompt goes straight to the
 *       phone, and the whole flow (verify → consent → prompt →
 *       poll) runs inline on this page, in the shared CheckoutFlow.
 *   (b) Continue on the hosted checkout page — secondary. The
 *       same payment on PrimeMarket Pay's full hosted checkout page
 *       (checkout/[id]): merchant, amount, order summary, MoMo
 *       form and status, running the same direct push underneath.
 *       Never an external or third-party page.
 *
 * Method tabs (v7): MoMo live (above), Card/Bank render the
 * shared designed form with its honest not-enabled state — no
 * intent is created for them and nothing is charged.
 *
 * This page never touches a card or an API key; the slug is the
 * whole credential, and paying can only ever pay the merchant who
 * owns the link.
 *
 * If a prompt for the number is already live, the API answers 429
 * payment_in_progress and this page REATTACHES — it hands the
 * customer to the in-flight intent's flow (or tells them to
 * approve the prompt already on their phone). It never rotates its
 * idempotency key to force a second payment past that lock: stacked
 * prompts are how customers get double-debited.
 */

interface LinkInfo {
  slug: string;
  merchant_name: string;
  title: string;
  description: string | null;
  amount_minor: number | null;
  currency: string;
  methods?: { mobile_money: boolean; card: boolean; bank: boolean };
  method_reasons?: { mobile_money: string | null; card: string | null; bank: string | null };
}

const INPUT =
  "w-full min-h-[52px] rounded-xl border border-[#D5E0D9] bg-[#FBFDFC] px-4 py-3.5 text-[1rem] tabular-nums tracking-wide text-[#0C1210] placeholder:text-[#8A978F] outline-none transition-all hover:border-[#B9CFC2] focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/15";
const LABEL = "block text-[0.9rem] font-bold text-[#0C1210] mb-1.5";

/** A provider throttle surfaced as an API error: the customer should
    wait and try again later, not hammer retry — every immediate retry
    burns more of the day's shared provider quota. */
function isRateLimitError(code: string, message: string): boolean {
  return code === "PROVIDER_UNAVAILABLE" || /\b429\b/.test(message) || /rate limit/i.test(message);
}

const BUSY_MESSAGE =
  "The network is busy right now — please wait a few minutes and try again. No money has been taken.";

function detectNetwork(phone: string): string | null {
  const p = phone.replace(/\D/g, "");
  const local = p.startsWith("233") ? `0${p.slice(3)}` : p;
  const prefix = local.slice(0, 3);
  if (["024", "025", "053", "054", "055", "059"].includes(prefix)) return "MTN";
  if (["020", "050"].includes(prefix)) return "TELECEL";
  if (["026", "027", "056", "057"].includes(prefix)) return "AT";
  return null;
}

/** The flow's network code: the page detects "AT", the API
    expects "AIRTELTIGO". */
function flowNetwork(short: string | null): MomoNetwork {
  if (short === "TELECEL") return "TELECEL";
  if (short === "AT") return "AIRTELTIGO";
  return "MTN";
}

function amountParts(amountMinor: number) {
  return {
    major: Math.floor(amountMinor / 100).toLocaleString("en-GH"),
    minor: String(amountMinor % 100).padStart(2, "0"),
  };
}

function amountString(amountMinor: number): string {
  const p = amountParts(amountMinor);
  return `GH₵${p.major}.${p.minor}`;
}

/** A lift/retry time as a short local time ("6:30 PM", or
    "tomorrow, 6:30 PM" when it is not today). Null when the input
    is absent or unparseable — the caller then falls back to the
    API's own message instead of showing a broken time. */
function shortLiftTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return time;
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow, ${time}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

export default function PayPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const router = useRouter();
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "invalid" | "unavailable">("loading");
  const [phone, setPhone] = useState("");
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Which option the payer chose: null until they tap one.
  const [paying, setPaying] = useState<"inline" | "hosted" | null>(null);
  // Method tab. MoMo is live (inline prompt / hosted checkout);
  // card/bank render the shared designed form with its honest
  // not-enabled state — no intent is created for them.
  const [method, setMethod] = useState<"momo" | "card" | "bank">("momo");
  // After a throttle rejection the Pay buttons cool down for 60s:
  // the buttons, not just the message, are what stop a frustrated
  // customer from re-submitting straight into the same throttle.
  const [busyCooldown, setBusyCooldown] = useState(false);
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (busyTimer.current) clearTimeout(busyTimer.current);
  }, []);
  // A prompt for this number is already live at the telco: the API
  // refused a second initiation (429 payment_in_progress) and the
  // only correct move is to point the customer at the prompt they
  // already have — never to stack another one on top of it.
  const [inProgress, setInProgress] = useState(false);
  // When the last /pay refusal named a time — a blockade's lift
  // time (number_blocked) or an in-flight payment's retry time
  // (payment_in_progress) — it rides here so the page shows the
  // real reason and the real wait instead of a generic "try again
  // later". Both come from the API's own 429 details, never
  // invented on the page.
  const [retryAt, setRetryAt] = useState<string | null>(null);
  // The inline direct push, once its intent exists: the shared
  // checkout flow renders here, in place of the options.
  const [intent, setIntent] = useState<{ id: string; cs: string } | null>(null);
  const [returned, setReturned] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [flowPhone, setFlowPhone] = useState("");
  const [flowNet, setFlowNet] = useState<MomoNetwork>("MTN");
  const idemRef = useRef<string>("");
  if (!idemRef.current && typeof crypto !== "undefined") idemRef.current = crypto.randomUUID();

  // Start a NEW payment session after one completes (owner order,
  // 2026-11-27): the confirmation screen's "Start new payment"
  // button, and a refresh/revisit that restores an already-confirmed
  // intent, both land here. A fresh idempotency key (the old one is
  // consumed by the completed payment), a blank form, no banners —
  // the merchant and the link stay, only the payment starts over.
  // The old session is never restored: the intent lives in memory
  // only, so a refresh already drops it, and this reset drops it
  // without one.
  const startNewPayment = useCallback(() => {
    if (typeof crypto !== "undefined") idemRef.current = crypto.randomUUID();
    try { sessionStorage.removeItem(`pm-pay-intent-${slug}`); } catch { /* storage unavailable */ }
    setReturned(false);
    setIntent(null);
    setPhone("");
    setAmount("");
    setFlowPhone("");
    setInProgress(false);
    setRetryAt(null);
    setError(null);
    setPaying(null);
    setMethod("momo");
  }, [slug]);

  useEffect(() => {
    let live = true;
    // Public route — the slug is the capability, no session.
    // A credentialed fetch here is blocked by the browser: the
    // server answers public routes with a bare `*`, which a
    // credentials:"include" request may not use.
    api<LinkInfo>(`/payment_links/${slug}`, { credentials: "omit" })
      .then((d) => {
        if (!live) return;
        setInfo(d);
        setState("ready");
        pmLog("paylink_loaded", { slug, methods: d.methods ? `momo:${d.methods.mobile_money},card:${d.methods.card},bank:${d.methods.bank}` : "unknown" });
        const m = d.methods;
        if (m && !m.mobile_money) setMethod(m.card ? "card" : m.bank ? "bank" : "momo");
        // Return from hosted card/bank (or a reopened link within
        // 30 minutes): reattach to the intent created before the
        // redirect and show only its VERIFIED outcome. The return
        // params themselves are never proof of payment.
        try {
          const raw = sessionStorage.getItem(`pm-pay-intent-${slug}`);
          if (raw) {
            const stored = JSON.parse(raw) as { id?: string; cs?: string; at?: number };
            if (stored.id && stored.cs && stored.at && Date.now() - stored.at < 30 * 60_000) {
              pmLog("paylink_reattach", { slug });
              setReturned(true);
              setIntent({ id: stored.id, cs: stored.cs });
            } else {
              sessionStorage.removeItem(`pm-pay-intent-${slug}`);
            }
          }
        } catch { /* storage unavailable — fresh form stands */ }
      })
      .catch((e) => {
        if (!live) return;
        setState(e instanceof ApiError && e.status === 404 ? "invalid" : "unavailable");
      });
    return () => {
      live = false;
    };
  }, [slug]);

  // The network is read off the number itself — no picker. The
  // customer just types the number and pays.
  const detectedNetwork = detectNetwork(phone);

  const openAmount = info?.amount_minor === null;
  const amountMinor = openAmount ? Math.round(Number(amount) * 100) : info?.amount_minor ?? 0;
  const amountValid = openAmount ? Number.isFinite(amountMinor) && amountMinor >= 100 : true;
  const phoneValid = phone.replace(/\D/g, "").length >= 9;
  const canPay = state === "ready" && phoneValid && amountValid && !paying && !busyCooldown;

  /** Create the intent for the link, then hand it to the option
      the payer chose: inline (the flow renders here) or hosted
      (navigate to the hosted checkout page). */
  const startPayment = async (choice: "inline" | "hosted") => {
    if (!canPay || !info) return;
    setError(null);
    setRetryAt(null);
    setPaying(choice);
    pmLog("paylink_momo_start", { slug, choice, phone: phone.trim() });
    try {
      // Public route (slug + idempotency key) — no session, so no
      // credentials: the server answers `*` and a credentialed
      // fetch is blocked at the preflight.
      const res = await api<{ id: string; client_secret: string }>(`/payment_links/${slug}/pay`, {
        method: "POST",
        credentials: "omit",
        headers: { "Idempotency-Key": idemRef.current },
        body: JSON.stringify({
          phone: phone.trim(),
          network: detectedNetwork ?? "MTN",
          ...(openAmount ? { amount_minor: amountMinor } : {}),
        }),
      });
      if (choice === "hosted") {
        router.push(`/checkout/${res.id}?cs=${encodeURIComponent(res.client_secret)}`);
        return;
      }
      setFlowPhone(phone.trim());
      setFlowNet(flowNetwork(detectedNetwork));
      setIntent({ id: res.id, cs: res.client_secret });
      setPaying(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 429 && e.code === "payment_in_progress") {
        // A prompt for this number is already live (the API holds
        // the lock for the prompt's whole approvable life). Do NOT
        // rotate the idempotency key and do NOT mint a new payment —
        // that is exactly how customers ended up with stacked
        // prompts and double debits. Reattach instead: the API names
        // the in-flight intent, and when it is THIS merchant's
        // intent it also hands back the checkout credential, so the
        // customer lands on the flow that is already polling that
        // prompt's status. Without the credential (the in-flight
        // intent belongs to another merchant) just tell them to
        // approve the prompt already on their phone.
        const intentId = typeof e.details.intent_id === "string" ? e.details.intent_id : null;
        const cs = typeof e.details.client_secret === "string" ? e.details.client_secret : null;
        // The refusal names when a new payment may start — keep it,
        // so the reattached flow can say so instead of waiting
        // silently on a prompt that may never have arrived.
        const retry = typeof e.details.retry_at === "string" ? e.details.retry_at : null;
        if (intentId && cs) {
          if (choice === "hosted") {
            router.push(`/checkout/${intentId}?cs=${encodeURIComponent(cs)}`);
            return;
          }
          setRetryAt(retry);
          setFlowPhone(phone.trim());
          setFlowNet(flowNetwork(detectedNetwork));
          setIntent({ id: intentId, cs });
          setPaying(null);
          return;
        }
        setRetryAt(retry);
        setInProgress(true);
        setPaying(null);
        return;
      }
      // A blocked number (429 number_blocked): the phone guard
      // refused the payment after repeated failed initiations, and
      // the API names when the block lifts (details.blocked_until).
      // Show the block and the lift time plainly — never the
      // "network is busy" message, which would send the customer
      // retrying straight into the same refusal. No busy cooldown:
      // a blockade is not a throttle, and the button stays usable
      // so a retry past the lift time works.
      if (e instanceof ApiError && e.status === 429 && e.code === "number_blocked") {
        const lift = shortLiftTime(typeof e.details.blocked_until === "string" ? e.details.blocked_until : null);
        setError(
          lift
            ? `This number is temporarily blocked after several failed payments. Try again after ${lift}.`
            : "This number is temporarily blocked after several failed payments. Please try again later.",
        );
        setPaying(null);
        return;
      }
      // A throttle rejection is not a completed attempt — nothing was
      // sent — but the customer must not re-submit straight into it:
      // show the busy message and cool the buttons down for 60s.
      if (e instanceof ApiError && isRateLimitError(e.code, e.message)) {
        idemRef.current = crypto.randomUUID();
        setError(BUSY_MESSAGE);
        setPaying(null);
        setBusyCooldown(true);
        if (busyTimer.current) clearTimeout(busyTimer.current);
        busyTimer.current = setTimeout(() => setBusyCooldown(false), 60_000);
        return;
      }
      // A completed attempt (paid, failed or rejected) consumes the
      // idempotency key — the next try is a NEW payment and must not
      // replay the old outcome.
      idemRef.current = crypto.randomUUID();
      setError(e instanceof ApiError ? e.message : "The payment could not be started. Please try again.");
      setPaying(null);
    }
  };

  /** Card/bank pre-intent fix (v10): create the intent for the
      chosen method on this link, stash it for the return, then go
      to the secure hosted page from next_action. Errors verbatim;
      duplicate taps guarded by `paying`. */
  const startHostedMethod = async (m: "card" | "bank", email: string, name: string): Promise<string | null> => {
    if (!info || paying) return "Please wait — your payment is already starting.";
    if (openAmount && !amountValid) return "Enter an amount of at least GH\u20b51.00.";
    setPaying("hosted");
    setError(null);
    pmLog("paylink_hosted_start", { slug, method: m, amount_minor: amountMinor });
    try {
      const res = await api<{ id: string; client_secret: string; status?: string; next_action?: { type?: string; url?: string } | null }>(
        `/payment_links/${slug}/pay`,
        {
          method: "POST",
          credentials: "omit",
          headers: { "Idempotency-Key": idemRef.current },
          body: JSON.stringify({
            method: m,
            email,
            ...(name ? { name } : {}),
            ...(phone.trim() ? { phone: phone.trim() } : {}),
            ...(openAmount ? { amount_minor: amountMinor } : {}),
          }),
        },
      );
      try {
        sessionStorage.setItem(`pm-pay-intent-${slug}`, JSON.stringify({ id: res.id, cs: res.client_secret, at: Date.now() }));
      } catch { /* return reattach is best-effort */ }
      if (res.next_action?.url) {
        pmLog("paylink_hosted_redirect", { slug, method: m });
        window.location.assign(res.next_action.url);
        return null;
      }
      // No redirect came back: land on the shared flow, which polls
      // the verified status instead of claiming anything.
      setIntent({ id: res.id, cs: res.client_secret });
      setPaying(null);
      return null;
    } catch (e) {
      idemRef.current = crypto.randomUUID();
      setPaying(null);
      const message = e instanceof ApiError ? e.message : "The payment could not be started. Please try again.";
      pmLog("paylink_hosted_failed", { slug, method: m, message });
      return message;
    }
  };

  const copyPageLink = async () => {
    try {
      if (navigator.share) await navigator.share({ title: info?.title ?? "Payment link", url: window.location.href });
      else await navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch { /* dismissed */ }
  };


  return (
    <main className="relative min-h-dvh bg-[#F2F8F4] text-[#0C1210] px-4 pb-28 pt-0 sm:pb-14">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-56 bg-[radial-gradient(ellipse_75%_100%_at_50%_0%,rgba(10,124,66,0.12),transparent)]" />
      <div className="relative mx-auto w-full max-w-[1060px]">
        <Rise delay={0}>
        <header className="sticky top-0 z-30 -mx-4 border-b border-[#DCE5DF] bg-white/92 px-4 backdrop-blur mb-5">
          <div className="mx-auto w-full max-w-[1060px] flex items-center gap-3 py-3">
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
          <div aria-hidden="true" className="-mx-4 h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
        </header>
        </Rise>

        {state === "loading" && (
          <div role="status" aria-label="Loading payment link">
            <div className="overflow-hidden rounded-[24px] bg-[#052E22] px-6 py-7">
              <div className="flex items-center gap-3">
                <div className="h-11 w-11 rounded-full bg-white/15 animate-pulse" />
                <div className="grid gap-2">
                  <div className="h-3.5 w-32 rounded-full bg-white/25 animate-pulse" />
                  <div className="h-2.5 w-20 rounded-full bg-white/20 animate-pulse" />
                </div>
              </div>
              <div className="mt-6 h-12 w-52 max-w-full rounded-2xl bg-white/15 animate-pulse" />
            </div>
            <div className="mt-4 rounded-[24px] border border-[#DCE5DF] bg-white p-5 sm:p-6">
              <div className="h-11 rounded-xl bg-[#EEF4F0] animate-pulse" />
              <div className="mt-5 h-[52px] rounded-xl bg-[#EEF4F0] animate-pulse" />
              <div className="mt-4 h-[54px] rounded-[14px] bg-[#052E22]/15 animate-pulse" />
            </div>
            <p className="mt-4 text-center text-[0.88rem] font-medium text-[#55645C]">Loading secure checkout…</p>
          </div>
        )}

        {state === "invalid" && (
          <div className="rounded-[24px] bg-white border border-[#F5C6C2] p-6 sm:p-8 text-center shadow-[0_24px_48px_-28px_rgba(5,46,34,0.3)]">
            <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-[#FEF3F2] text-[#D92D20]">
              <LinkBreak size={26} weight="regular" aria-hidden="true" />
            </span>
            <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-4">This payment link is not valid</h1>
            <p className="text-[0.95rem] text-[#55645C] mt-2 leading-relaxed max-w-[40ch] mx-auto">
              The link may have been turned off by the merchant, or the address is incomplete.
              Ask the merchant for a new link or QR code. Nothing has been taken.
            </p>
          </div>
        )}

        {state === "unavailable" && (
          <div className="rounded-[24px] bg-white border border-[#DCE5DF] p-6 sm:p-8 text-center shadow-[0_24px_48px_-28px_rgba(5,46,34,0.3)]">
            <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-[#EAF6F0] text-[#0A7C42]">
              <Clock size={26} weight="regular" aria-hidden="true" />
            </span>
            <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-4">Payments are briefly unavailable</h1>
            <p className="text-[0.95rem] text-[#55645C] mt-2 leading-relaxed max-w-[40ch] mx-auto">
              We couldn&apos;t load this payment link. Please try again in a few minutes — nothing has been taken.
            </p>
            <button type="button" onClick={() => window.location.reload()} className="mt-5 inline-flex min-h-[48px] items-center gap-2 rounded-[14px] bg-[#052E22] px-6 py-3 type-label text-[0.95rem] text-white transition-colors hover:bg-[#0A7C42] cursor-pointer">
              Try again <ArrowRight size={16} weight="bold" aria-hidden="true" />
            </button>
          </div>
        )}

        {state === "ready" && info && intent && (
          <>
            {retryAt && (
              <div className="flex items-start gap-2.5 rounded-[20px] border border-[#E8A13A]/50 bg-[#FDF6E3] px-5 py-4 mb-4" role="status">
                <WarningCircle size={18} weight="fill" className="mt-0.5 shrink-0 text-[#B54708]" aria-hidden="true" />
                <p className="text-[0.95rem] text-[#7A5510] leading-relaxed">
                  A prompt for this number is already on its way — approve it on your phone.
                  {shortLiftTime(retryAt) ? ` If no prompt arrived, you can start a new payment after ${shortLiftTime(retryAt)}.` : ""}
                </p>
              </div>
            )}
            {returned && (
              <div className="flex items-start gap-2.5 rounded-[20px] border border-[#BFE3D2] bg-[#EAF6F0] px-5 py-4 mb-4" role="status">
                <ShieldCheck size={18} weight="bold" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
                <p className="text-[0.95rem] text-[#052E22] leading-relaxed">
                  Confirming your payment — success shows only after verification. Please do not pay again.
                </p>
              </div>
            )}
            <CheckoutFlow id={intent.id} cs={intent.cs} isReturn={returned} autoVerifyPhone={returned ? null : flowPhone} autoVerifyNetwork={flowNet} onStartNew={startNewPayment} layout="split" />
          </>
        )}

        {state === "ready" && info && !intent && (
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,430px)_minmax(0,1fr)] lg:gap-6 [&>*]:min-w-0">
            {/* Merchant + amount — deep-green summary panel,
                branded coin inline with the amount. */}
            <section className="relative overflow-hidden rounded-[24px] bg-[#052E22] px-5 pt-6 pb-6 text-white shadow-[0_24px_48px_-24px_rgba(5,46,34,0.55)] sm:px-6" aria-label="Payment details">
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_85%_75%_at_50%_0%,black,transparent)]" />
                <div className="absolute -top-24 -right-16 h-56 w-64 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.35) 0%, transparent 65%)" }} />
                <div className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
              </div>
              <Rise delay={0.05}>
              <div className="relative flex items-center gap-3">
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white/10 ring-1 ring-white/25 type-display text-[1.05rem] text-white" aria-hidden="true">
                  {info.merchant_name.trim().charAt(0).toUpperCase()}
                </span>
                <span className="min-w-0">
                  <span className="block text-[0.72rem] font-bold uppercase tracking-[0.08em] text-[#9DB3A8]">Pay to</span>
                  <h1 className="type-label break-words text-[1rem] leading-tight text-white">{info.merchant_name}</h1>
                </span>
                <span className="ml-auto hidden shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[0.72rem] font-bold text-[#C8E6D5] ring-1 ring-white/15 min-[420px]:inline-flex">
                  <Storefront size={12} weight="bold" aria-hidden="true" /> Payment link
                </span>
              </div>
              </Rise>
              {!openAmount && (
                <Rise delay={0.12}>
                <p className="type-display relative mt-5 flex flex-wrap items-baseline gap-x-[0.14em] text-[clamp(2.55rem,12vw,3.9rem)] leading-none tracking-[-0.03em] tabular-nums text-white">
                  <GoldCoin />
                  <span className="whitespace-nowrap">
                    GH₵{amountParts(info.amount_minor!).major}
                    <span className="text-[0.45em] text-white/70">.{amountParts(info.amount_minor!).minor}</span>
                  </span>
                </p>
                </Rise>
              )}
              <Rise delay={0.19}>
              <p className="relative mt-4 truncate font-semibold text-white">{info.title}</p>
              {info.description && <p className="relative mt-1 text-[0.95rem] text-white/85 leading-relaxed">{info.description}</p>}
              {openAmount && <p className="relative mt-1 text-[0.95rem] text-white/85 leading-relaxed">Enter the amount below, then choose how to pay.</p>}
              </Rise>
              <div className="relative mt-5 flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[0.72rem] font-bold text-[#C8E6D5] ring-1 ring-white/15">
                  <ShieldCheck size={12} weight="bold" aria-hidden="true" /> Verified merchant
                </span>
                <button type="button" onClick={() => void copyPageLink()} className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-[0.82rem] font-bold text-[#052E22] transition-colors hover:bg-[#EAF6F0] cursor-pointer">
                  {copiedLink ? "Link copied" : "Share this link"}
                </button>
              </div>
            </section>

            {inProgress ? (
              <div className="rounded-[24px] border border-[#E8A13A]/50 bg-[#FDF6E3] px-5 py-6 text-center lg:col-start-2">
                <span className="mx-auto grid h-14 w-14 place-items-center rounded-full bg-[#052E22] text-white">
                  <DeviceMobile size={26} weight="regular" aria-hidden="true" />
                </span>
                <h2 className="type-display text-[1.25rem] text-[#052E22] mt-4">Check your phone</h2>
                <p className="text-[0.95rem] text-[#7A5510] mt-2 leading-relaxed max-w-[42ch] mx-auto">
                  A payment prompt for this number is already on its way. Approve it with your MoMo PIN to
                  finish paying — please don&apos;t start another payment, or you could be charged twice.
                </p>
                <p className="text-[0.92rem] text-[#7A5510] mt-3 leading-relaxed max-w-[42ch] mx-auto">
                  Nothing arrived yet? Prompts can take a little while on a slow network. You can safely
                  close this page — the payment completes when you approve the prompt.
                  {retryAt && shortLiftTime(retryAt) ? ` You can start a new payment after ${shortLiftTime(retryAt)}.` : ""}
                </p>
              </div>
            ) : (
            <>
              <section className="rounded-[24px] bg-white border border-[#DCE5DF] px-5 py-6 sm:px-6 shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)]" aria-label="Choose how to pay">
                <div className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#EEF4F0]" role="tablist" aria-label="Payment method">
                  {([
                    ["momo", "MoMo", "Mobile Money", DeviceMobile, info.methods?.mobile_money ?? true],
                    ["card", "Card", "Card", CreditCard, info.methods?.card ?? false],
                    ["bank", "Bank", "Bank transfer", Bank, info.methods?.bank ?? false],
                  ] as const).map(([k, label, full, Icon, available]) => (
                    <button key={k} type="button" role="tab" aria-selected={method === k} aria-label={available ? full : `${full} unavailable`} onClick={() => { setMethod(k); pmLog("paylink_method_select", { slug, method: k, available }); }}
                      className={`relative flex min-h-[46px] items-center justify-center gap-1 rounded-xl px-1 py-2.5 text-[0.9rem] font-bold transition-all cursor-pointer ${method === k ? "bg-[#052E22] text-white shadow-[0_8px_18px_-10px_rgba(5,46,34,0.7)]" : available ? "text-[#55645C] hover:text-[#052E22] hover:bg-white" : "text-[#8A978F] hover:bg-white"}`}>
                      <Icon size={16} weight="bold" aria-hidden="true" className="shrink-0" />
                      <span className="whitespace-nowrap">{label}</span>
                      {!available && <span className="rounded-full bg-[#FDF6E3] px-1.5 py-0.5 text-[0.62rem] font-bold uppercase tracking-wide text-[#7A5510]">Off</span>}
                      {method === k && <span aria-hidden="true" className="absolute bottom-1 h-[3px] w-5 rounded-full bg-[#D92D20]" />}
                    </button>
                  ))}
                </div>

                {((method === "momo" && !(info.methods?.mobile_money ?? true)) || (method === "card" && !(info.methods?.card ?? false)) || (method === "bank" && !(info.methods?.bank ?? false))) && (
                  <p className="mt-4 text-[0.9rem] font-semibold text-[#7A5510]" role="status">
                    {method === "momo" ? "Mobile Money" : method === "card" ? "Card" : "Bank"}: {info.method_reasons?.[method === "momo" ? "mobile_money" : method] ?? "Not available right now."} Nothing has been taken.
                  </p>
                )}
                {method !== "momo" ? (
                  <div className="mt-6">
                    {openAmount && (
                      <div className="mb-5">
                        <label className={LABEL} htmlFor="pay-amount-alt">Amount (GHS)</label>
                        <div className="flex items-center gap-2 rounded-xl border border-[#D5E0D9] bg-[#FBFDFC] px-4 transition-all focus-within:border-[#0A7C42] focus-within:bg-white focus-within:ring-4 focus-within:ring-[#0A7C42]/15">
                          <span className="type-display text-[1.15rem] text-[#55645C]" aria-hidden="true">GH₵</span>
                          <input
                            id="pay-amount-alt"
                            className="w-full min-w-0 bg-transparent py-3.5 type-display text-[1.25rem] tabular-nums text-[#0C1210] placeholder:text-[#8A978F] outline-none"
                            value={amount}
                            onChange={(e) => setAmount(e.target.value)}
                            placeholder="0.00"
                            inputMode="decimal"
                          />
                        </div>
                      </div>
                    )}
                    <CardBankForm
                      method={method}
                      amountLabel={openAmount ? (amountValid && amountMinor > 0 ? amountString(amountMinor) : "GH₵0.00") : amountString(info.amount_minor!)}
                      merchantName={info.merchant_name}
                      enabled={method === "card" ? (info.methods?.card ?? false) : (info.methods?.bank ?? false)}
                      onHostedSubmit={(email, name) => startHostedMethod(method, email, name)}
                    />
                  </div>
                ) : (<>
                <Rise delay={0.26}>
                <h2 className="type-display text-[1.25rem] text-[#0C1210] mt-6">Pay with Mobile Money</h2>
                <p className="text-[0.95rem] text-[#55645C] leading-relaxed mt-1">
                  A prompt goes straight to your phone — approve it with your MoMo PIN.
                </p>
                </Rise>
                <form
                  onSubmit={(ev) => {
                    ev.preventDefault();
                    void startPayment("inline");
                  }}
                  className="grid gap-4 mt-5"
                >
                  {openAmount && (
                    <div>
                      <label className={LABEL} htmlFor="pay-amount">Amount (GHS)</label>
                      <div className="flex items-center gap-2 rounded-xl border border-[#D5E0D9] bg-[#FBFDFC] px-4 transition-all hover:border-[#B9CFC2] focus-within:border-[#0A7C42] focus-within:bg-white focus-within:ring-4 focus-within:ring-[#0A7C42]/15">
                        <span className="type-display text-[1.15rem] text-[#55645C]" aria-hidden="true">GH₵</span>
                        <input
                          id="pay-amount"
                          className="w-full min-w-0 bg-transparent py-3.5 type-display text-[1.35rem] tabular-nums text-[#0C1210] placeholder:text-[#8A978F] outline-none"
                          value={amount}
                          onChange={(e) => setAmount(e.target.value)}
                          placeholder="0.00"
                          inputMode="decimal"
                          required
                        />
                      </div>
                      <div className="mt-2.5 flex flex-wrap gap-2" aria-label="Quick amounts">
                        {[20, 50, 100, 200].map((v) => (
                          <button
                            key={v}
                            type="button"
                            onClick={() => setAmount(String(v))}
                            aria-pressed={amount === String(v)}
                            className={`min-h-[38px] rounded-full border px-3.5 py-1.5 text-[0.85rem] font-bold tabular-nums transition-colors cursor-pointer ${amount === String(v) ? "border-[#0A7C42] bg-[#EAF6F0] text-[#052E22]" : "border-[#DCE5DF] bg-white text-[#55645C] hover:border-[#0A7C42] hover:text-[#052E22]"}`}
                          >
                            GH₵{v}
                          </button>
                        ))}
                      </div>
                      {amount && !amountValid && (
                        <p className="flex items-center gap-1.5 text-[0.82rem] font-medium text-[#B42318] mt-2" role="alert">
                          <WarningCircle size={14} weight="fill" aria-hidden="true" /> Minimum amount is GH₵1.00.
                        </p>
                      )}
                    </div>
                  )}
                  <Rise delay={0.33}>
                  <div>
                    <label className={LABEL} htmlFor="pay-phone">Mobile money number</label>
                    <input
                      id="pay-phone"
                      className={INPUT}
                      value={phone}
                      onChange={(e) => {
                        setPhone(e.target.value);
                        // A different number is a different payment: the
                        // in-progress panel was about the old number's
                        // prompt, so it no longer applies.
                        setInProgress(false);
                        setError(null);
                      }}
                      placeholder="053 000 0000"
                      inputMode="tel"
                      autoComplete="tel"
                      required
                    />
                    {detectedNetwork && (
                      <p className="mt-2">
                        <span className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-[#EAF6F0] px-2.5 py-1 text-[0.85rem] font-bold text-[#052E22] ring-1 ring-[#BFE3D2]">
                          <NetworkLogo network={detectedNetwork} className="h-4 w-auto shrink-0" />
                          <span className="truncate">{detectedNetwork === "MTN" ? "MTN MoMo" : detectedNetwork === "TELECEL" ? "Telecel Cash" : "AT Money"} — detected</span>
                          <CheckCircle size={14} weight="fill" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
                        </span>
                      </p>
                    )}
                  </div>
                  </Rise>

                  {error && (
                    <p className="flex items-start gap-2 text-[0.92rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5" role="alert">
                      <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{error}
                    </p>
                  )}

                  <Rise delay={0.4}>
                  <button
                    type="submit"
                    disabled={!canPay}
                    className="hidden w-full items-center justify-center gap-2 rounded-[14px] bg-[#052E22] hover:bg-[#0A7C42] text-white type-label text-[1rem] py-4 min-h-[54px] transition-all active:scale-[0.99] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)] sm:inline-flex"
                  >
                    {paying === "inline" && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                    {busyCooldown ? "Network busy — try again shortly" : paying === "inline" ? "Sending prompt…" : openAmount ? (amountValid && amountMinor > 0 ? `Pay ${amountString(amountMinor)}` : "Pay") : `Pay ${amountString(info.amount_minor!)}`}
                    {!paying && !busyCooldown && <ArrowRight size={17} weight="bold" aria-hidden="true" />}
                  </button>
                  <p className="flex items-center justify-center gap-1.5 text-[0.88rem] text-[#55645C] text-center leading-relaxed mt-3">
                    <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
                    We check the registered name before anything is sent.
                  </p>
                  </Rise>
                </form>
                </>)}
              </section>

              {method === "momo" && (
              <section aria-label="Hosted checkout" className="lg:col-start-2">
                <Rise delay={0.47}>
                <button
                  type="button"
                  onClick={() => void startPayment("hosted")}
                  disabled={!canPay}
                  className="flex w-full items-center gap-3 rounded-[20px] border border-[#DCE5DF] bg-white px-5 py-4 text-left transition-all hover:border-[#0A7C42] hover:bg-[#F2F8F4] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#EAF6F0] text-[#0A7C42]">
                    <ArrowUpRight size={18} weight="bold" aria-hidden="true" />
                  </span>
                  <span className="min-w-0">
                    <span className="type-label block text-[0.95rem] text-[#0C1210]">
                      {paying === "hosted" ? "Opening checkout…" : "Continue on the hosted checkout page"}
                    </span>
                    <span className="block text-[0.85rem] leading-snug text-[#55645C]">Same payment, same prompt — on the full checkout instead.</span>
                  </span>
                  {paying === "hosted"
                    ? <span className="ml-auto h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[#B9CFC2] border-t-[#0A7C42]" aria-hidden="true" />
                    : <ArrowRight size={17} weight="bold" className="ml-auto shrink-0 text-[#0A7C42]" aria-hidden="true" />}
                </button>
                </Rise>
              </section>
              )}

              {/* Sticky pay action — small screens, MoMo tab only. */}
              {method === "momo" && (
                <div className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[#DCE5DF] bg-white/95 backdrop-blur px-4 pt-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] shadow-[0_-12px_32px_-16px_rgba(5,46,34,0.35)]">
                  <div className="mx-auto flex w-full max-w-[520px] items-center gap-3">
                    <span className="shrink-0">
                      <span className="block text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#55645C]">{openAmount ? "Amount" : "Total"}</span>
                      <span className="type-display block text-[1.05rem] tabular-nums text-[#0C1210]">
                        {openAmount ? (amountValid && amountMinor > 0 ? amountString(amountMinor) : "GH₵0.00") : amountString(info.amount_minor!)}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void startPayment("inline")}
                      disabled={!canPay}
                      className="inline-flex min-h-[54px] flex-1 items-center justify-center gap-2 rounded-[14px] bg-[#052E22] px-4 py-4 type-label text-[1rem] text-white shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)] transition-all active:scale-[0.99] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                    >
                      {paying === "inline" && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                      {busyCooldown ? "Network busy" : paying === "inline" ? "Sending…" : "Pay now"}
                      {!paying && !busyCooldown && <ArrowRight size={17} weight="bold" aria-hidden="true" />}
                    </button>
                  </div>
                </div>
              )}
            </>
            )}
          </div>
        )}

        <Rise delay={0.54}>
        <div className="mt-6 text-center">
          <p className="flex items-center justify-center gap-1.5 text-[0.9rem] font-semibold text-[#3E4F45]">
            <ShieldCheck size={16} weight="bold" className="text-[#0A7C42]" aria-hidden="true" />
            Secured by PrimeMarket Pay
          </p>
          <p className="mt-1.5 text-[0.85rem] text-[#55645C]">Never share your PIN on this page — approve on your phone.</p>
          <p className="type-mono mt-3 text-[0.68rem] uppercase tracking-[0.12em] text-[#8A978F]">MTN MoMo · Telecel Cash · AT Money · Visa · Mastercard</p>
        </div>
        </Rise>
      </div>
    </main>
  );
}
