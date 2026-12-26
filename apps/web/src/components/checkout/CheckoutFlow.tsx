"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import { motion, AnimatePresence, useReducedMotion } from "motion/react";
import {
  DeviceMobile, CreditCard, Bank, ShieldCheck, Lock, ArrowRight,
  CheckCircle, WarningCircle, IdentificationCard,
} from "@phosphor-icons/react";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import { API_BASE } from "@/lib/api";
import { GoldCoin } from "./GoldCoin";

/** [PM-CHECKOUT] step logging — flat key=value, phone masked, no
    OTP/secret ever logged. */
export function pmLog(event: string, fields: Record<string, string | number | boolean | null | undefined> = {}) {
  const parts = Object.entries(fields)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${k === "phone" ? String(v).replace(/\d(?=\d{2})/g, "*") : v}`);
  console.info(`[PM-CHECKOUT] ${event}${parts.length ? " " + parts.join(" ") : ""}`);
}

/**
 * CheckoutFlow — the whole payer payment flow, shared by the
 * hosted checkout page (checkout/[id]) and the payment-link page
 * (pay/[slug], inline direct push).
 *
 * One component owns the flow so the two pages can never drift
 * apart: the amount hero (principal + service fee + total, in
 * GH₵ only, never a %), the MoMo form, consent → direct prompt
 * → poll, hosted card/bank when enabled, waiting, success and
 * failure. The payer never sees the gateway's name on the MoMo
 * screen, and no fee percentage is ever printed.
 *
 * Lifecycle: created (intent exists, nothing submitted) ->
 * processing (prompt sent, awaiting PIN — do not create another
 * payment) -> successful / failed, verified by polling the intent
 * (GET /v1/checkout/{id}?cs=). Only a verified successful status
 * shows success. Polling runs every 2s in the first minute after
 * the prompt is sent, then every 5s, then every 15s (owner order,
 * 2026-11-27 — confirmation must land within ~5s of approval;
 * the server re-checks the gateway at most once per 3s per
 * charge, so a 2s poll is the fastest useful cadence).
 *
 * MoMo flow, all in place — direct prompt, no hosted redirect:
 *   1. details: phone + network. The Yebeck flow looks the number
 *      up and returns the registered account name; the direct
 *      Paystack flow skips that lookup.
 *   2. consent: the payer checks the amount and number (plus the
 *      account name when the lookup supplied one), then confirms.
 *   3. Confirm -> POST ${API_BASE}/v1/checkout/[id]/momo, which
 *      sends the prompt straight to the payer's phone -> waiting
 *      screen. The prompt is only sent after the payer confirms —
 *      never silently. An already-submitted payment (409) goes
 *      straight to the waiting screen — never a second charge. If
 *      the checkout has expired (410 checkout_expired), the payer
 *      needs a fresh payment link from the merchant.
 *
 * Direct MoMo push BY DEFAULT (owner order, 2026-11-27): on the
 * hosted checkout page the intent already knows the payer's phone
 * + network (stored at creation), so the page auto-verifies the
 * stored contact on load and lands straight on the consent screen
 * — no re-typing, no chooser. The prompt still goes out ONLY after
 * the payer taps Confirm on the consent screen: "direct by
 * default" removes the re-typing, never the payer's confirmation
 * of amount + account name. An intent with no stored phone falls
 * back to the manual form, exactly as before. The pay page's own
 * auto-verify (autoVerifyPhone, the number typed there) is
 * untouched, and so is its secondary hosted-checkout option.
 *
 * The poller pauses while the payer is on the consent screen (or a
 * verify/submit is in flight): a poll landing mid-consent would
 * flip the intent to requires_action and unmount the consent
 * screen before the payer can confirm. A requires_action intent
 * carrying a stored yebeck_ready next_action (reloaded page, or
 * back from consent) reopens the consent screen from the stored
 * phone, network and account name — a payment that was never
 * submitted is never left stranded.
 *
 * Return: after a RECORDED failed outcome, the flow returns to
 * return_url after 3 seconds and offers a "Return now" link. A
 * CONFIRMED payment never auto-redirects: the confirmation screen
 * stays until the payer taps "Start new payment" (or refreshes,
 * which starts a fresh session instead of restoring the old
 * confirmation — owner order, 2026-11-27). Pending/processing
 * never auto-redirect. The return is never proof of payment: only
 * a verified successful status shows the success screen, and the
 * flow says so.
 *
 * With no backend reachable the flow still renders: a clearly
 * labelled demo intent, and Pay explains the service isn't live
 * rather than crashing.
 *
 * Design (v7): Stripe/Paystack hosted-checkout craft in
 * PrimeMarket red #D92D20 + deep green #052E22 on mint. Merchant
 * header + amount summary (branded coin inline, receipt rows) in
 * the deep-green panel; MoMo/Card/Bank tabs in the white form
 * card — method availability comes from the checkout API. MoMo is
 * a direct prompt; card/bank use secure hosted checkout when the
 * admin has selected and configured that rail, and keep the honest
 * not-enabled state otherwise. Raw card/bank details are never
 * collected here. Step trail, trust footer, sticky mobile pay bar.
 */

interface Checkout {
  id: string;
  status: string;
  amount_minor: number;
  currency: string;
  reference: string;
  description: string | null;
  merchant_name: string;
  method: string;
  network: string | null;
  customer_hint: string | null;
  /** Not sent by the API today (verified in getCheckoutIntent);
      the test banner below arms itself if it ever appears. */
  mode?: string;
  /** The payer receipt, from GET /v1/checkout/:id (pinned at
      creation): principal + service fee, both in minor units.
      Absent on old intents — the hero then shows the total only. */
  merchant_amount?: number | null;
  fee_charged_to_customer?: number | null;
  /** Live method availability from GET /v1/checkout/:id. Absent on
      older API responses — MoMo then stays available and card/bank
      keep their honest not-enabled state. */
  methods?: { mobile_money: boolean; card: boolean; bank: boolean };
  method_reasons?: { mobile_money: string | null; card: string | null; bank: string | null };
  /** "yebeck" verifies the registered name first; "direct" sends
      the MoMo prompt straight to the phone after consent. */
  momo_flow?: "yebeck" | "direct";
  next_action: {
    type?: string;
    url?: string;
    phone?: string;
    network?: string;
    account_name?: string | null;
    ussd_fallback?: string;
    ussdFallback?: string;
    /** The prompt's expiry, as the adapter stores it (camelCase). */
    expiresAt?: string;
    expires_at?: string;
    flw_ref?: string;
    hint?: string;
    message?: string;
  } | null;
  return_url: string | null;
  /** The payment link this intent was created from, when it was
      one — the hosted checkout offers a fresh payment on the same
      link after this one completes. Null for API-created intents
      and for intents created before the slug was stored. */
  payment_link_slug?: string | null;
  expires_at: string;
}

// Ghana MNO prefix detection
const NETWORK_PREFIXES: Record<string, { name: string; color: string; short: string }> = {
  "24": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "54": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "55": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "59": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "25": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "53": { name: "MTN MoMo",    color: "#FFCC00", short: "MTN" },
  "20": { name: "Telecel Cash", color: "#E4002B", short: "TELECEL" },
  "50": { name: "Telecel Cash", color: "#E4002B", short: "TELECEL" },
  "26": { name: "AT Money",     color: "#00A0DC", short: "AT" },
  "56": { name: "AT Money",     color: "#00A0DC", short: "AT" },
  "27": { name: "AT Money",     color: "#00A0DC", short: "AT" },
  "57": { name: "AT Money",     color: "#00A0DC", short: "AT" },
};

function detectNetwork(phone: string): { name: string; color: string; short: string } | null {
  const digits = phone.replace(/\D/g, "");
  let local = digits;
  if (digits.startsWith("233") && digits.length === 12) local = digits.slice(3);
  else if (digits.startsWith("0") && digits.length === 10) local = digits.slice(1);
  if (local.length < 2) return null;
  return NETWORK_PREFIXES[local.slice(0, 2)] ?? null;
}

/** A provider throttle surfaced as an API error: the customer should
    wait and try again later, not hammer retry — every immediate retry
    burns more of the day's shared provider quota. */
function isRateLimitError(code: string, message: string): boolean {
  return code === "PROVIDER_UNAVAILABLE" || /\b429\b/.test(message) || /rate limit/i.test(message);
}

const BUSY_MESSAGE =
  "The network is busy right now — please wait a few minutes and try again. No money has been taken.";

/** The backend's network code for a detected prefix: the page
    detects "AT" from the number, the API expects "AIRTELTIGO". */
function networkCode(short: string): "MTN" | "TELECEL" | "AIRTELTIGO" | null {
  if (short === "MTN") return "MTN";
  if (short === "TELECEL") return "TELECEL";
  if (short === "AT") return "AIRTELTIGO";
  return null;
}

/** Demo intent, shown only when the backend is unreachable — so the
    flow renders sensibly with no backend instead of spinning
    forever. Clearly labelled demo wherever it appears; paying from
    it explains the service isn't live. */
function demoCheckout(id: string): Checkout {
  return {
    id,
    status: "created",
    amount_minor: 10000,
    currency: "GHS",
    reference: "DEMO-" + id.slice(0, 8).toUpperCase(),
    description: "Demo payment — no real money moves.",
    merchant_name: "Demo Merchant",
    method: "mobile_money",
    network: null,
    customer_hint: null,
    merchant_amount: 9800,
    fee_charged_to_customer: 200,
    methods: { mobile_money: true, card: false, bank: false },
    momo_flow: "yebeck",
    next_action: null,
    return_url: null,
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
}

/** A verified MoMo number: the registered account name the
    lookup returned, shown on the consent screen before anything
    is sent. Null name means the lookup couldn't confirm a name
    (transport failure, fail open) — the payer still confirms the
    number and amount. */
interface VerifiedInfo {
  accountName: string | null;
  phone: string;
  network: string;
}

/** A direct MoMo payment in flight. Kept at the flow level so the
    waiting screen survives the intent flipping to "processing"
    (which swaps the body from the form to the waiting state) — the
    payer keeps seeing the prompt instructions and the total, and
    cancelling here drops back to the generic waiting card, never
    to a fresh pay form. Cleared on a terminal status. */
interface DirectInfo {
  totalMinor: number;
  phone: string;
  network: string;
  submittedAt: number;
  /** The submit came back as already-submitted: the prompt is
      already on the phone, this tap didn't send a second one. */
  alreadySubmitted?: boolean;
}

/* Amount rendering honours the session's own currency (the API
   returns it per intent) — GH₵ / ₦ symbols, code as fallback. */
const CURRENCY_SYMBOLS: Record<string, string> = { GHS: "GH₵", NGN: "₦" };

function amountParts(amount_minor: number, currency: string) {
  return {
    symbol: CURRENCY_SYMBOLS[currency] ?? `${currency} `,
    major: Math.floor(amount_minor / 100).toLocaleString("en-GH"),
    minor: String(amount_minor % 100).padStart(2, "0"),
  };
}

function amountString(amount_minor: number, currency: string): string {
  const p = amountParts(amount_minor, currency);
  return `${p.symbol}${p.major}.${p.minor}`;
}

/** A prompt's expiry as a short local time ("6:30 PM") — the
    customer sees when the prompt on their phone stops being
    approvable, so a missing prompt is diagnosable instead of a
    silent wait. Null when the input is absent or unparseable. */
function shortTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The live prompt's expiry from the intent's await_prompt
    next_action. The Yebeck adapter stores it as `expiresAt`
    (camelCase — the Checkout type used to declare only the
    snake_case `expires_at`, which is why the waiting card never
    showed it); `expires_at` is read as a fallback for older
    stored actions. Null when no prompt is live. */
function promptExpiresAt(data: Checkout): string | null {
  const na = data.next_action;
  if (na?.type !== "await_prompt") return null;
  return na.expiresAt ?? na.expires_at ?? null;
}

/** The payer receipt: principal + service fee + total, all in
    minor units, from the pinned fields the API returns. Null when
    the fee is zero or the fields are absent — the hero then shows
    the total alone rather than a GH₵0.00 fee line. */
function receiptBreakdown(data: Checkout): { principal: number; fee: number; total: number } | null {
  if (typeof data.fee_charged_to_customer !== "number" || typeof data.merchant_amount !== "number") return null;
  if (data.fee_charged_to_customer <= 0) return null;
  return { principal: data.merchant_amount, fee: data.fee_charged_to_customer, total: data.amount_minor };
}

/** One entrance rise, staggered by delay. Motion answers the
    action; reduced motion gets the content with no travel. */
export function Rise({ delay = 0, className, children }: { delay?: number; className?: string; children: React.ReactNode }) {
  const reduced = useReducedMotion();
  return (
    <motion.div
      className={className}
      initial={reduced ? false : { opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, delay, ease: "easeOut" }}
    >
      {children}
    </motion.div>
  );
}

const TERMINAL = new Set(["succeeded", "failed", "reversed", "expired", "cancelled"]);

/** A fresh payment session exists for this checkout: it was created
    from a payment link (go back to the link) or it carries a
    return_url (go back to the shop). Without either, there is
    nothing new to start, so no "Start new payment" button. */
function canStartNew(data: Checkout): boolean {
  return Boolean(data.payment_link_slug) || Boolean(data.return_url);
}

/** While a prompt is in flight, poll every 2s in the first minute
    after it was sent — that is when most customers approve — then
    every 5s, then every 15s once the prompt is old. The server
    re-queries the gateway at most once per 3s per charge, so a 2s
    poll phase keeps the confirmation within ~5s of approval
    without hammering the gateway once the minute is up. */
function directPollDelay(submittedAt: number): number {
  const age = Date.now() - submittedAt;
  if (age < 60_000) return 2_000;
  if (age < 150_000) return 5_000;
  return 15_000;
}

/** No poll on this flow runs faster than every 5s while no prompt
    is in flight — the provider rate-limits faster polling, and
    hammering it burns the day's shared quota. */
function pollDelay(attempt: number): number {
  if (attempt < 25) return 5_000;
  return 15_000;
}

export type MomoNetwork = "MTN" | "TELECEL" | "AIRTELTIGO";

export function CheckoutFlow({
  id,
  cs,
  isReturn = false,
  autoVerifyPhone = null,
  autoVerifyNetwork = null,
  autoVerifyStored = false,
  onStartNew = undefined,
  layout = "stack",
}: {
  id: string;
  cs: string | undefined;
  /** The page was opened from a return (a reference or status in
      the URL): if the intent can't be read, show the waiting
      screen rather than spinning on Loading. */
  isReturn?: boolean;
  /** Payment-link inline flow: the number (and network) the payer
      already typed on the pay page — verify it straight away
      instead of asking for it again. */
  autoVerifyPhone?: string | null;
  autoVerifyNetwork?: MomoNetwork | null;
  /** Hosted checkout, direct by default (owner order 2026-11-27):
      the intent already carries the payer's phone + network, so
      verify the STORED contact on load and land straight on the
      consent screen — no re-typing, no chooser. The prompt still
      goes out only after the payer taps Confirm there. An intent
      with no stored phone falls back to the manual form. */
  autoVerifyStored?: boolean;
  /** Start a NEW payment session after this one is confirmed.
      Called with the confirmed checkout when the payer taps "Start
      new payment", and automatically when the flow first loads an
      already-confirmed intent (a refresh/revisit — the completed
      session is never restored, owner order 2026-11-27). The host
      decides what "new" means: the pay page resets to its fresh
      form, the hosted checkout goes back to the payment link. The
      flow only offers it when a fresh start exists — a payment-link
      slug or a return_url — so an API-created intent with neither
      shows the confirmation with no dead button. */
  onStartNew?: (data: Checkout) => void;
  /** Desktop split (summary | payment) on the hosted page; the
      pay page inline flow stacks until its own wide layout. */
  layout?: "stack" | "split";
}) {
  const [data, setData] = useState<Checkout | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  // On a return the payer may have already paid: if the intent
  // can't be read at all (backend unreachable / not yet consistent),
  // show the waiting screen rather than spinning on Loading — the
  // poll keeps trying in the background.
  const [returnPending, setReturnPending] = useState(false);
  const [direct, setDirect] = useState<DirectInfo | null>(null);
  // Hold the poller while the payer is on the consent screen (or a
  // create/submit is in flight): a poll that lands mid-consent
  // would flip the intent to requires_action and unmount the
  // consent screen before the payer can confirm. The form sets
  // this; the poller resumes the moment the hold lifts.
  const [holdPoll, setHoldPoll] = useState(false);
  const attempt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True until the first status load completes: a first load that
  // already returns a confirmed payment means this page load is a
  // refresh/revisit, not the session that paid — see the tick below.
  const firstLoadRef = useRef(true);
  const reduced = useReducedMotion();

  // A terminal status ends the direct flow: the body switches to
  // the success / failure card and the waiting screen is done.
  useEffect(() => {
    if (data && TERMINAL.has(data.status)) setDirect(null);
  }, [data]);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API_BASE}/v1/checkout/` + id + "?cs=" + encodeURIComponent(cs ?? ""), {
        cache: "no-store",
      });
      let body: Checkout & { error?: { message?: string } };
      try {
        body = await r.json();
      } catch {
        // No JSON came back — the proxy/backend is unreachable, not
        // "link not valid". Show the labelled demo checkout (except
        // on a return, where the waiting screen is the honest state
        // and the poll just keeps trying).
        if (isReturn) {
          setReturnPending(true);
        } else {
          setDemo(true);
          setData(demoCheckout(id));
        }
        return null;
      }
      if (!r.ok) {
        if (isReturn) {
          setReturnPending(true);
          return null;
        }
        setError(body?.error?.message ?? "This payment link is not valid.");
        return null;
      }
      setDemo(false);
      setReturnPending(false);
      setData((prev) => {
        if (prev?.status !== body.status) pmLog("status", { status: body.status, method: body.method, ref: body.reference });
        return body;
      });
      return body as Checkout;
    } catch {
      if (isReturn) {
        setReturnPending(true);
      } else {
        setDemo(true);
        setData(demoCheckout(id));
      }
      return null;
    }
  }, [id, cs, isReturn]);

  useEffect(() => {
    let live = true;
    const tick = async () => {
      // Consent hold (see holdPoll above): idle on a 5s timer
      // instead of loading, so the consent screen is never
      // unmounted by a poll landing mid-confirm.
      if (holdPoll) {
        timer.current = setTimeout(tick, 5_000);
        return;
      }
      const body = await load();
      if (!live) return;
      // A completed session restored by a refresh or a revisit:
      // never show the old confirmation again. When a fresh start
      // exists (payment-link slug or return_url), hand the page a
      // new session at once instead. A payment confirmed IN this
      // session (its first load was not terminal) keeps showing
      // the confirmation until the payer taps "Start new payment".
      const first = firstLoadRef.current;
      firstLoadRef.current = false;
      if (first && body && body.status === "succeeded" && onStartNew && canStartNew(body)) {
        onStartNew(body);
        return;
      }
      if (body && TERMINAL.has(body.status)) {
        // After a RECORDED failed outcome, the checkout returns to
        // return_url after 3 seconds and offers a "Return now" link
        // (on the terminal card below). A CONFIRMED payment never
        // auto-redirects — the confirmation screen stays until the
        // payer taps "Start new payment". Pending/processing never
        // auto-redirect. The return itself is never proof of
        // payment — these cards only render on a verified status.
        if (body.status === "failed" && body.return_url) {
          setTimeout(() => { window.location.href = body.return_url!; }, 3000);
        }
        return;
      }
      attempt.current += 1;
      // While a direct MoMo payment is in flight, the verified
      // status is polled every 2s in the first minute after the
      // prompt, then 5s, then 15s (directPollDelay above).
      const delay = isReturn ? 5_000 : direct ? directPollDelay(direct.submittedAt) : pollDelay(attempt.current);
      timer.current = setTimeout(tick, delay);
    };
    tick();
    return () => {
      live = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load, isReturn, direct, holdPoll, onStartNew]);

  if (error) return <ErrorCard title="Link not valid" body={error} />;
  if (!data) {
    if (isReturn && returnPending) {
      return <WaitingCard merchantName="the merchant" onRefresh={load} isReturn />;
    }
    return <Loading />;
  }

  const bodyKey = `${data.status}:${direct ? "direct" : "idle"}:${data.next_action?.type ?? ""}`;

  const split = layout === "split";
  return (
    <div className={split ? "grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,430px)_minmax(0,1fr)] lg:gap-6 [&>*]:min-w-0" : "flex flex-col gap-4"}>
      {demo && (
        <p className="flex items-start gap-2.5 rounded-2xl border border-[#E8A13A]/50 bg-[#FDF6E3] px-4 py-3 text-[0.92rem] font-semibold leading-relaxed text-[#7A5510] lg:col-span-2" role="status">
          <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>Demo checkout — the payment service isn&apos;t connected, no real money moves</span>
        </p>
      )}
      {data.mode === "test" && !demo && (
        <p className="flex items-start gap-2.5 rounded-2xl border border-[#E8A13A]/50 bg-[#FDF6E3] px-4 py-3 text-[0.92rem] font-semibold leading-relaxed text-[#7A5510]" role="status">
          <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
          <span>Test mode — practice checkout, no real money moves</span>
        </p>
      )}
      <Rise delay={0} className={split ? "lg:sticky lg:top-24" : undefined}>
        <AmountHero data={data} />
      </Rise>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={bodyKey}
          initial={reduced ? false : { opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reduced ? undefined : { opacity: 0, y: -8 }}
          transition={{ duration: 0.22, ease: "easeOut" }}
        >
          <Body
            data={data}
            cs={cs}
            onRefresh={load}
            isReturn={isReturn}
            demo={demo}
            direct={direct}
            onDirectChange={setDirect}
            onHoldPollChange={setHoldPoll}
            autoVerifyPhone={autoVerifyPhone}
            autoVerifyNetwork={autoVerifyNetwork}
            autoVerifyStored={autoVerifyStored}
            onStartNew={onStartNew}
          />
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Amount hero — the sentence is the layout. The amount, set at
 * poster scale in system type, with the branded coin inline on the
 * baseline where a word would be. One flat dark field; the
 * paper field below holds the form. The receipt underneath shows
 * the three figures in GH₵ only: principal, service fee, total.
 * ------------------------------------------------------------------ */

function AmountHero({ data }: { data: Checkout }) {
  const p = amountParts(data.amount_minor, data.currency);
  const receipt = receiptBreakdown(data);
  const initial = data.merchant_name.trim().charAt(0).toUpperCase() || "P";
  return (
    <section className="relative overflow-hidden rounded-[24px] bg-[#052E22] px-5 pt-6 pb-6 text-white shadow-[0_24px_48px_-24px_rgba(5,46,34,0.55)] sm:px-6" aria-label="Amount to pay">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
        <div className="bg-dotgrid absolute inset-0 opacity-50 [mask-image:radial-gradient(ellipse_85%_75%_at_50%_0%,black,transparent)]" />
        <div className="absolute -top-24 -right-16 h-56 w-64 rounded-full blur-3xl" style={{ background: "radial-gradient(circle, rgba(217,45,32,0.35) 0%, transparent 65%)" }} />
        <div className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#D92D20] via-[#D92D20] to-[#0A7C42]" />
      </div>
      <Rise delay={0.05}>
        <div className="relative flex items-center gap-3">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white/10 ring-1 ring-white/25 type-display text-[1.05rem] text-white" aria-hidden="true">
            {initial}
          </span>
          <span className="min-w-0">
            <span className="block text-[0.78rem] font-semibold uppercase tracking-[0.08em] text-[#9DB3A8]">Pay to</span>
            <span className="type-label block break-words text-[1rem] leading-tight text-white">{data.merchant_name}</span>
          </span>
          <span className="ml-auto hidden shrink-0 items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-[0.72rem] font-bold text-[#C8E6D5] ring-1 ring-white/15 min-[420px]:inline-flex">
            <ShieldCheck size={12} weight="bold" aria-hidden="true" /> Verified merchant
          </span>
        </div>
      </Rise>
      <Rise delay={0.12}>
        <p className="type-display relative mt-5 flex flex-wrap items-baseline gap-x-[0.14em] text-[clamp(2.55rem,12vw,3.9rem)] leading-none tracking-[-0.03em] tabular-nums text-white">
          <GoldCoin />
          <span className="whitespace-nowrap">
            {p.symbol}
            {p.major}
            <span className="text-[0.45em] text-white/70">.{p.minor}</span>
          </span>
        </p>
        {data.description && (
          <p className="relative mt-3 text-[0.95rem] leading-relaxed text-white/85">{data.description}</p>
        )}
      </Rise>
      {receipt && (
        <Rise delay={0.19}>
          <dl className="relative mt-5 rounded-2xl bg-white/[0.08] px-3 py-1.5 ring-1 ring-white/10 sm:px-4">
            <div className="flex items-baseline justify-between gap-4 py-2">
              <dt className="text-[0.92rem] text-white/85">Amount</dt>
              <dd className="whitespace-nowrap text-[0.88rem] font-semibold tabular-nums text-white sm:text-[0.92rem]">
                {amountString(receipt.principal, data.currency)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-t border-dashed border-white/15 py-2">
              <dt className="text-[0.92rem] text-white/85">Service fee</dt>
              <dd className="whitespace-nowrap text-[0.88rem] font-semibold tabular-nums text-white sm:text-[0.92rem]">
                {amountString(receipt.fee, data.currency)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-t border-dashed border-white/15 py-2">
              <dt className="min-w-0 text-[0.88rem] text-white/85 sm:text-[0.92rem]">{data.merchant_name} receives</dt>
              <dd className="whitespace-nowrap text-[0.88rem] font-semibold tabular-nums text-[#6CE9A6] sm:text-[0.92rem]">
                {amountString(receipt.principal, data.currency)}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-t border-white/15 py-2.5">
              <dt className="type-label text-[0.92rem] text-white">Total to pay</dt>
              <dd className="type-display text-[1.05rem] tabular-nums text-white">
                {amountString(receipt.total, data.currency)}
              </dd>
            </div>
          </dl>
        </Rise>
      )}
      <Rise delay={0.26}>
        <p className="type-mono relative mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.72rem] text-[#9DB3A8]">
          <span>Ref {data.reference}</span>
          <span aria-hidden="true" className="h-1 w-1 rounded-full bg-[#D92D20]" />
          <span>{data.currency}</span>
        </p>
      </Rise>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Body — switches on payment status
 * ------------------------------------------------------------------ */

function Body({ data, cs, onRefresh, isReturn, demo, direct, onDirectChange, onHoldPollChange, autoVerifyPhone, autoVerifyNetwork, autoVerifyStored, onStartNew }: {
  data: Checkout;
  cs: string | undefined;
  onRefresh: () => void;
  isReturn: boolean;
  demo: boolean;
  direct: DirectInfo | null;
  onDirectChange: (d: DirectInfo | null) => void;
  onHoldPollChange: (v: boolean) => void;
  autoVerifyPhone: string | null;
  autoVerifyNetwork: MomoNetwork | null;
  autoVerifyStored: boolean;
  onStartNew?: (data: Checkout) => void;
  /** Desktop split (summary | payment) on the hosted page; the
      pay page inline flow stacks until its own wide layout. */
  layout?: "stack" | "split";
}) {
  // A failed payment can be retried in place, on this page.
  const [retry, setRetry] = useState(false);
  const formProps = {
    data,
    cs,
    demo,
    onDirectChange,
    onRefresh,
    onHoldPollChange,
    autoVerifyPhone,
    autoVerifyNetwork,
    autoVerifyStored,
  };

  // A provider OTP step or an already-initialized hosted checkout
  // outranks the generic waiting screen, including after a reload.
  // Returning from hosted checkout is different: that return is not
  // proof of payment, so the verified-status waiting screen stands.
  if (
    (data.status === "requires_action" || data.status === "processing") &&
    data.next_action?.type === "submit_otp"
  ) {
    return <OtpCard data={data} cs={cs} onRefresh={onRefresh} />;
  }
  if (
    !isReturn &&
    (data.status === "requires_action" || data.status === "processing") &&
    data.next_action?.type === "redirect" &&
    data.next_action.url
  ) {
    return <RedirectCard data={data} url={data.next_action.url} onRefresh={onRefresh} />;
  }

  switch (data.status) {
    case "succeeded":
      return <SucceededCard data={data} onStartNew={onStartNew && canStartNew(data) ? () => onStartNew(data) : undefined} />;

    case "failed":
      if (retry) return <PaymentForm {...formProps} />;
      return (
        <StatusCard tone="bad">
          <CrossIcon />
          <h1 className="type-display text-[1.3rem] text-[#B42318] mt-3 mb-1.5">Payment not completed</h1>
          <p className="text-[0.95rem] text-[#7A271A] leading-relaxed mb-5 max-w-[38ch] mx-auto">
            Nothing was taken. The payment didn&apos;t go through — you can try again.
            {data.return_url && " Returning in 3 seconds."}
          </p>
          <button
            onClick={() => { onDirectChange(null); setRetry(true); }}
            className="inline-flex items-center gap-2 px-6 py-3.5 min-h-[50px] rounded-[14px] bg-[#052E22] text-white type-label text-[0.95rem] hover:bg-[#0A7C42] transition-colors cursor-pointer shadow-[0_10px_24px_-12px_rgba(5,46,34,0.55)]"
          >
            Try again <ArrowRight size={16} weight="bold" aria-hidden="true" />
          </button>
          {data.return_url && (
            <span className="block mt-3">
              <BackLink url={data.return_url} label="Return now" />
            </span>
          )}
        </StatusCard>
      );

    case "cancelled":
      return (
        <StatusCard tone="neutral">
          <CrossIcon />
          <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-3 mb-1.5">Payment cancelled</h1>
          <p className="text-[0.95rem] text-[#55645C] leading-relaxed mb-5 max-w-[38ch] mx-auto">
            Nothing was taken. You can start again whenever you are ready.
          </p>
          {data.return_url && <BackLink url={data.return_url} label={"Back to " + data.merchant_name} />}
        </StatusCard>
      );

    case "expired":
      return (
        <StatusCard tone="neutral">
          <ClockIcon />
          <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-3 mb-1.5">This link has expired</h1>
          <p className="text-[0.95rem] text-[#55645C] leading-relaxed mb-5 max-w-[38ch] mx-auto">
            Nothing was taken. Return to {data.merchant_name} to get a fresh payment link.
          </p>
          {data.return_url && <BackLink url={data.return_url} label={"Back to " + data.merchant_name} />}
        </StatusCard>
      );

    case "requires_action":
      // Nothing submitted yet — the page was reloaded after the
      // verify step, or the payer went back from the consent
      // screen. A stored yebeck_ready next_action reopens the
      // consent screen from the verified phone, network and
      // account name; never a waiting screen for a payment that
      // was never sent, and never a second payment created for
      // the same intent.
      if (data.next_action?.type === "yebeck_ready") {
        return (
          <PaymentForm
            {...formProps}
            initialStep="consent"
            initialVerified={{
              accountName: data.next_action.account_name ?? null,
              phone: data.next_action.phone ?? "",
              network: data.next_action.network ?? "",
            }}
          />
        );
      }
      return <WaitingCard merchantName={data.merchant_name} onRefresh={onRefresh} isReturn={isReturn} promptExpiresAt={promptExpiresAt(data)} />;

    case "unknown":
    case "manual_review":
    case "processing":
      // A direct MoMo payment in flight keeps its own waiting
      // screen (prompt instructions + total + a way to stop
      // waiting without paying again). Cancelling drops to the
      // generic waiting card — the payment stays processing and
      // can still be checked there.
      if (direct) {
        return (
          <DirectWaitingCard
            totalMinor={direct.totalMinor}
            currency={data.currency}
            merchantName={data.merchant_name}
            phone={direct.phone}
            network={direct.network}
            submittedAt={direct.submittedAt}
            alreadySubmitted={direct.alreadySubmitted}
            promptExpiresAt={promptExpiresAt(data)}
            onCancel={() => onDirectChange(null)}
            onRefresh={onRefresh}
            returnUrl={data.return_url}
          />
        );
      }
      return <WaitingCard merchantName={data.merchant_name} onRefresh={onRefresh} isReturn={isReturn} promptExpiresAt={promptExpiresAt(data)} />;

    default:
      // Back with a reference but the intent not yet terminal:
      // wait for the verified status, don't show the pay form
      // again — a second payment here could double-pay.
      if (isReturn) return <WaitingCard merchantName={data.merchant_name} onRefresh={onRefresh} isReturn={isReturn} promptExpiresAt={promptExpiresAt(data)} />;
      return <PaymentForm {...formProps} />;
  }
}

/* ------------------------------------------------------------------ *
 * Success — the verified receipt. Generic neutral styling (owner
 * order, 2026-11-27): white card, system type, dark-gray button.
 * Title + receipt rows + button, no paragraph: the amount paid,
 * the merchant, the reference and the time the page verified the
 * payment. The time is the moment THIS page observed the verified
 * successful status — the card only mounts on that status, so it
 * is never a guess and never a stored value from an old session
 * (a refresh never restores a confirmation).
 * ------------------------------------------------------------------ */

function SucceededCard({ data, onStartNew }: { data: Checkout; onStartNew?: () => void }) {
  // The moment this page verified the payment: the card mounts
  // when the polled status first reads succeeded.
  const [confirmedAt] = useState(() => new Date());
  const [shared, setShared] = useState(false);
  const receiptText = [
    "PrimeMarket Pay receipt",
    `Merchant: ${data.merchant_name}`,
    `Total paid: ${amountString(data.amount_minor, data.currency)}`,
    `Reference: ${data.reference}`,
    `Time: ${confirmedAt.toLocaleString()}`,
    "Status: Paid",
  ].join("\n");
  const shareReceipt = async () => {
    pmLog("receipt_share", { ref: data.reference });
    try {
      if (navigator.share) await navigator.share({ title: "PrimeMarket Pay receipt", text: receiptText });
      else await navigator.clipboard.writeText(receiptText);
      setShared(true);
      setTimeout(() => setShared(false), 2000);
    } catch { /* user dismissed the share sheet */ }
  };
  const downloadReceipt = () => {
    pmLog("receipt_download", { ref: data.reference });
    const url = URL.createObjectURL(new Blob([receiptText], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `primemarketpay-receipt-${data.reference}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const receipt = receiptBreakdown(data);
  const rows: [string, string][] = [
    ["Total paid", amountString(data.amount_minor, data.currency)],
    ...(receipt
      ? [
          ["Amount", amountString(receipt.principal, data.currency)],
          ["Service fee", amountString(receipt.fee, data.currency)],
        ] as [string, string][]
      : []),
    ["Merchant", data.merchant_name],
    ["Reference", data.reference],
    ...(data.network || data.method
      ? [["Method", data.network ?? data.method.replace(/_/g, " ")] as [string, string]]
      : []),
    ["Time", confirmedAt.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })],
    ["Status", "Paid"],
  ];

  return (
    <div className="rounded-[24px] border border-[#DCE5DF] bg-white px-5 py-7 text-center shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)] sm:px-6">
      <SealCheck />
      <h1 className="type-display text-[1.35rem] text-[#0C1210] mt-4 mb-1.5">Payment received</h1>
      <p className="text-[0.92rem] text-[#55645C]">Confirmed — {data.merchant_name} has been notified.</p>
      <dl className="mt-5 text-left bg-[#F2F8F4] border border-[#DCE5DF] rounded-2xl px-4 py-2">
        {rows.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-4 border-b border-dashed border-[#DCE5DF] py-2.5 last:border-b-0">
            <dt className="text-[0.9rem] font-semibold text-[#55645C] shrink-0">{k}</dt>
            <dd className={`min-w-0 break-words text-right text-[0.92rem] text-[#0C1210] ${k === "Total paid" ? "type-display text-[1.1rem] tabular-nums" : k === "Reference" ? "type-mono text-[0.8rem]" : k === "Status" ? "inline-flex items-center gap-1.5 rounded-full bg-[#E3F2E9] px-2.5 py-0.5 font-bold text-[#0A7C42]" : "font-medium tabular-nums"}`}>
              {k === "Status" && <CheckCircle size={13} weight="fill" aria-hidden="true" />}
              {v}
            </dd>
          </div>
        ))}
      </dl>
      <div className="mt-5 grid grid-cols-2 gap-2.5">
        <button type="button" onClick={() => void shareReceipt()} className="min-h-[50px] rounded-[14px] border border-[#B9CFC2] bg-white px-4 py-3 type-label text-[0.92rem] text-[#052E22] transition-colors hover:border-[#0A7C42] hover:bg-[#F2F8F4] cursor-pointer">
          {shared ? "Copied" : "Share receipt"}
        </button>
        <button type="button" onClick={downloadReceipt} className="min-h-[50px] rounded-[14px] border border-[#B9CFC2] bg-white px-4 py-3 type-label text-[0.92rem] text-[#052E22] transition-colors hover:border-[#0A7C42] hover:bg-[#F2F8F4] cursor-pointer">
          Download
        </button>
      </div>
      {onStartNew && (
        <button
          onClick={onStartNew}
          className="w-full px-6 py-3.5 min-h-[52px] rounded-[14px] bg-[#052E22] text-white type-label text-[0.98rem] hover:bg-[#0A7C42] transition-colors cursor-pointer mt-5 shadow-[0_10px_24px_-12px_rgba(5,46,34,0.55)]"
        >
          Start new payment
        </button>
      )}
      {data.return_url && (
        <span className="block mt-5">
          <BackLink url={data.return_url} label="Return now" />
        </span>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Waiting — the payment is in flight or the return is being
 * verified. Nothing here claims success: only a verified
 * successful status shows the success screen.
 * ------------------------------------------------------------------ */

function WaitingCard({ merchantName, onRefresh, isReturn, promptExpiresAt = null }: {
  merchantName: string;
  onRefresh: () => void;
  isReturn: boolean;
  /** When a prompt is already live on the payer's phone
      (reattached in-flight intent), its expiry — so the customer
      sees the prompt is real and when it stops being approvable,
      instead of waiting on a silent spinner. */
  promptExpiresAt?: string | null;
}) {
  const [checking, setChecking] = useState(false);
  const expires = shortTime(promptExpiresAt);
  return (
    <StatusCard tone="wait">
      <Spinner />
      <h1 className="type-display text-[1.3rem] text-[#052E22] mt-3 mb-1.5">Confirming your payment</h1>
      <p className="text-[0.95rem] text-[#3E4F45] leading-relaxed max-w-[40ch] mx-auto">
        {isReturn
          ? "We're confirming your payment. This page updates automatically — if money left your wallet, "
            + merchantName + " will be notified."
          : "Your payment is being processed. This page updates automatically — if money left your wallet, "
            + merchantName + " will be notified."}
      </p>
      {expires && (
        <p className="text-[0.92rem] text-[#55645C] leading-relaxed mt-3 max-w-[40ch] mx-auto">
          A prompt was already sent to your phone — approve it before {expires}. If no prompt arrived, wait for this payment to finish before starting another.
        </p>
      )}
      <p className="text-[0.92rem] text-[#55645C] leading-relaxed mt-3 max-w-[40ch] mx-auto">
        Do not create another payment — this one is still being confirmed.
      </p>
      <button
        onClick={async () => { setChecking(true); await onRefresh(); setChecking(false); }}
        disabled={checking}
        className="inline-flex items-center gap-2 px-6 py-3 min-h-[48px] rounded-[14px] border border-[#B9CFC2] bg-white text-[#052E22] type-label text-[0.95rem] hover:border-[#0A7C42] hover:bg-[#F2F8F4] transition-colors disabled:opacity-50 mt-5 cursor-pointer"
      >
        {checking ? "Checking…" : "Check status"}
      </button>
    </StatusCard>
  );
}

/* ------------------------------------------------------------------ *
 * OTP + hosted-checkout continuation
 * ------------------------------------------------------------------ */

function OtpCard({ data, cs, hint, onRefresh, onDone }: {
  data: Checkout;
  cs: string | undefined;
  hint?: string | null;
  onRefresh: () => void;
  onDone?: () => void;
}) {
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cleanOtp = otp.trim();
  const canSubmit = !busy && /^[A-Za-z0-9]{4,10}$/.test(cleanOtp);

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/v1/checkout/${data.id}/validate?cs=${encodeURIComponent(cs ?? "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ otp: cleanOtp }),
      });
      let body: {
        status?: string;
        next_action?: { type?: string; url?: string } | null;
        error?: { message?: string };
      } | null = null;
      try { body = await res.json(); } catch { body = null; }
      if (!res.ok || !body) {
        setError(body?.error?.message || "That code couldn't be accepted. Check it and try again — nothing has been taken.");
        return;
      }
      if (body.next_action?.type === "redirect" && body.next_action.url) {
        window.location.assign(body.next_action.url);
        return;
      }
      onDone?.();
      onRefresh();
    } catch {
      setError("Couldn't reach the payment service. Check your connection and try again — nothing has been taken.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-[24px] p-5 sm:p-6 border border-[#DCE5DF] shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)]">
      <span className="grid h-12 w-12 place-items-center rounded-2xl bg-[#052E22] text-[#6CE9A6]">
        <Lock size={22} weight="bold" aria-hidden="true" />
      </span>
      <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-4">Enter the code sent to you</h1>
      <p className="text-[0.95rem] text-[#55645C] leading-relaxed mt-1.5">
        {hint || data.next_action?.message || "Your payment provider asked for a one-time code to continue this payment."}
      </p>
      <p className="mt-3 text-[0.92rem] font-semibold text-[#052E22]">
        {amountString(data.amount_minor, data.currency)} to {data.merchant_name}
      </p>
      <label htmlFor="checkout-otp" className="block text-[0.9rem] font-bold text-[#0C1210] mt-5 mb-1.5">
        One-time code
      </label>
      <input
        id="checkout-otp"
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder="Enter code"
        value={otp}
        onChange={(e) => { setOtp(e.target.value.replace(/[^A-Za-z0-9]/g, "").slice(0, 10)); setError(null); }}
        onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
        aria-invalid={error ? true : undefined}
        className="w-full min-h-[54px] rounded-xl border border-[#D5E0D9] bg-[#FBFDFC] px-4 py-3.5 text-center type-mono text-[1.25rem] tracking-[0.28em] text-[#0C1210] placeholder:text-[0.95rem] placeholder:tracking-normal placeholder:text-[#8A978F] outline-none transition-all focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/15"
      />
      {error && (
        <p className="flex items-start gap-2 text-[0.92rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5 mt-4" role="alert">
          <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{error}
        </p>
      )}
      <button
        type="button"
        onClick={() => void submit()}
        disabled={!canSubmit}
        className="w-full py-4 min-h-[54px] rounded-[14px] bg-[#052E22] hover:bg-[#0A7C42] text-white type-label text-[1rem] transition-all active:scale-[0.99] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)] inline-flex items-center justify-center gap-2 mt-5"
      >
        {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
        {busy ? "Checking code…" : "Continue payment"}
        {!busy && <ArrowRight size={17} weight="bold" aria-hidden="true" />}
      </button>
      <p className="flex items-center justify-center gap-1.5 text-[0.88rem] text-[#55645C] text-center leading-relaxed mt-3">
        <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
        Never share this code with anyone calling or messaging you.
      </p>
    </div>
  );
}

function RedirectCard({ data, url, onRefresh }: {
  data: Checkout;
  url: string;
  onRefresh: () => void;
}) {
  const [checking, setChecking] = useState(false);
  return (
    <StatusCard tone="wait">
      <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-[#052E22] text-[#6CE9A6]">
        <Lock size={26} weight="bold" aria-hidden="true" />
      </span>
      <h1 className="type-display text-[1.3rem] text-[#052E22] mt-4 mb-1.5">Continue to secure payment</h1>
      <p className="text-[0.95rem] text-[#3E4F45] leading-relaxed max-w-[42ch] mx-auto">
        Your {amountString(data.amount_minor, data.currency)} payment to {data.merchant_name} is ready.
        Card or bank details are entered only on the secure payment page — never here.
      </p>
      <a
        href={url}
        className="mt-5 inline-flex w-full items-center justify-center gap-2 px-6 py-4 min-h-[54px] rounded-[14px] bg-[#052E22] text-white type-label text-[1rem] hover:bg-[#0A7C42] transition-colors shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)]"
      >
        Continue securely <ArrowRight size={17} weight="bold" aria-hidden="true" />
      </a>
      <button
        type="button"
        onClick={async () => { setChecking(true); await onRefresh(); setChecking(false); }}
        disabled={checking}
        className="mt-2.5 inline-flex w-full items-center justify-center gap-2 px-6 py-3.5 min-h-[50px] rounded-[14px] border border-[#B9CFC2] bg-white text-[#052E22] type-label text-[0.95rem] hover:border-[#0A7C42] hover:bg-[#F2F8F4] transition-colors disabled:opacity-50 cursor-pointer"
      >
        {checking ? "Checking…" : "I already paid — check status"}
      </button>
      <p className="text-[0.88rem] text-[#55645C] leading-relaxed mt-4 max-w-[42ch] mx-auto">
        Coming back to this page is not proof of payment. Success shows only after the payment is verified.
      </p>
    </StatusCard>
  );
}

/* ------------------------------------------------------------------ *
 * Direct waiting — the MoMo prompt is on the payer's phone. The
 * payment stays processing until the poll verifies it successful
 * or failed; nothing here starts a new charge. After the poll
 * window the card says plainly it is still processing and offers
 * a re-check, never a new payment. Cancelling only stops waiting
 * here — the payment keeps processing and can be checked later.
 * ------------------------------------------------------------------ */

/** 30 polls at 5s: after this long with no verified outcome, say
    so plainly instead of spinning forever. */
const DIRECT_POLL_WINDOW_MS = 150_000;

/** The prompt, ringing: gray rings pulse out from the phone while
    the payer approves on it. One static ring when motion is reduced. */
function PromptRings() {
  const reduced = useReducedMotion();
  return (
    <div className="relative mx-auto grid h-[84px] w-[84px] place-items-center" aria-hidden="true">
      {!reduced && [0, 1].map((i) => (
        <motion.span
          key={i}
          className="absolute inset-0 rounded-full border-2 border-[#0A7C42]"
          initial={{ scale: 0.55, opacity: 0.7 }}
          animate={{ scale: 1.7, opacity: 0 }}
          transition={{ duration: 2, repeat: Infinity, delay: i, ease: "easeOut" }}
        />
      ))}
      {reduced && <span className="absolute inset-2 rounded-full border-2 border-[#0A7C42]/50" />}
      <span className="relative grid h-14 w-14 place-items-center rounded-full bg-[#052E22] shadow-[0_14px_28px_-12px_rgba(5,46,34,0.6)]">
        <PhoneGlyph />
      </span>
    </div>
  );
}

function PhoneGlyph() {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" className="text-white" aria-hidden="true">
      <path
        d="M6.8 3.5c.5-.5 1.3-.5 1.8 0l1.7 1.7c.4.4.5 1.1.2 1.6l-.8 1.3c-.3.5-.2 1.1.2 1.6l2.4 2.4c.5.4 1.1.5 1.6.2l1.3-.8c.5-.3 1.2-.2 1.6.2l1.7 1.7c.5.5.5 1.3 0 1.8l-1.2 1.2c-.7.7-1.6 1-2.5.8-2.9-.6-6.4-4.1-7-7-.2-.9.1-1.8.8-2.5l1.2-1.2Z"
        fill="currentColor"
      />
    </svg>
  );
}

function DirectWaitingCard({ totalMinor, currency, merchantName, phone, network, submittedAt, alreadySubmitted = false, promptExpiresAt = null, onCancel, onRefresh, returnUrl }: {
  totalMinor: number;
  currency: string;
  merchantName: string;
  phone: string;
  network: string;
  submittedAt: number;
  alreadySubmitted?: boolean;
  /** The live prompt's expiry (from the intent's await_prompt
      next_action) — so the payer sees when the prompt on their
      phone stops being approvable. */
  promptExpiresAt?: string | null;
  onCancel: () => void;
  onRefresh: () => void;
  returnUrl: string | null;
}) {
  const [windowStart, setWindowStart] = useState(submittedAt);
  const [now, setNow] = useState(() => Date.now());
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, []);
  const stillProcessing = now - windowStart >= DIRECT_POLL_WINDOW_MS;
  const networkLabel = network === "AIRTELTIGO" ? "AT Money" : network === "TELECEL" ? "Telecel Cash" : "MTN MoMo";
  const expires = shortTime(promptExpiresAt);

  const recheck = async () => {
    setChecking(true);
    setWindowStart(Date.now());
    await onRefresh();
    setChecking(false);
  };

  return (
    <StatusCard tone="wait">
      <PromptRings />
      <h1 className="type-display text-[1.3rem] text-[#052E22] mt-3 mb-1.5">Approve the prompt on your phone</h1>
      <p className="text-[0.95rem] text-[#3E4F45] leading-relaxed max-w-[40ch] mx-auto">
        {alreadySubmitted
          ? <>This payment was already submitted — the prompt is on <span className="font-semibold">{phone}</span> ({networkLabel}). Enter your MoMo PIN to approve it.</>
          : <>A payment prompt was sent to <span className="font-semibold">{phone}</span> ({networkLabel}). Enter your MoMo PIN to approve it.</>}
      </p>
      <p className="type-display text-[1.7rem] tabular-nums text-[#0C1210] mt-4">
        {amountString(totalMinor, currency)}
      </p>
      <p className="text-[0.92rem] text-[#55645C] mt-1">
        This page updates automatically once {merchantName} is notified.
      </p>
      {expires && (
        <p className="text-[0.92rem] text-[#55645C] mt-1">
          Approve it before {expires}.
        </p>
      )}
      <div className="mx-auto mt-5 max-w-[340px]" aria-hidden="true">
        <div className="h-1.5 overflow-hidden rounded-full bg-[#EEF4F0]">
          <div className="h-full rounded-full bg-gradient-to-r from-[#D92D20] to-[#0A7C42] transition-all duration-1000" style={{ width: `${Math.min(100, Math.round(((now - windowStart) / DIRECT_POLL_WINDOW_MS) * 100))}%` }} />
        </div>
        <p className="mt-2 text-[0.8rem] font-semibold text-[#55645C]">Confirming automatically — keep this page open</p>
      </div>
      {stillProcessing && (
        <p className="text-[0.92rem] text-[#7A5510] leading-relaxed mt-4 bg-[#FDF6E3] border border-[#E8A13A]/50 rounded-2xl px-4 py-3 text-left">
          Still processing — the prompt may not have arrived, but do not pay again yet. Tap Check again; a new prompt is only sent after this payment finishes or expires. If money left your wallet, {merchantName} will be notified.
        </p>
      )}
      <div className="flex flex-col gap-2.5 mt-5">
        {stillProcessing && (
          <button
            onClick={recheck}
            disabled={checking}
            className="w-full px-6 py-3.5 min-h-[50px] rounded-[14px] bg-[#052E22] text-white type-label text-[0.95rem] hover:bg-[#0A7C42] transition-colors disabled:opacity-50 cursor-pointer"
          >
            {checking ? "Checking…" : "Check again"}
          </button>
        )}
        <button
          onClick={onCancel}
          className="w-full px-6 py-3.5 min-h-[50px] rounded-[14px] border border-[#B9CFC2] bg-white text-[#052E22] type-label text-[0.95rem] hover:border-[#0A7C42] hover:bg-[#F2F8F4] transition-colors cursor-pointer"
        >
          Cancel — I&apos;ll check later
        </button>
        {returnUrl && (
          <BackLink url={returnUrl} label={"Back to " + merchantName} />
        )}
      </div>
      <p className="text-[0.88rem] text-[#55645C] leading-relaxed mt-4 max-w-[40ch] mx-auto">
        Cancelling only stops waiting here — the payment stays processing and can be checked later. Do not pay again.
      </p>
    </StatusCard>
  );
}

/* ------------------------------------------------------------------ *
 * Payment form — Mobile Money only, all three networks by direct
 * prompt: details -> verify (account name) -> consent -> submit
 * -> waiting. No hosted redirect anywhere.
 * ------------------------------------------------------------------ */

const MOMO_NETWORKS: { code: MomoNetwork; label: string; full: string; logo: string }[] = [
  { code: "MTN", label: "MTN", full: "MTN MoMo", logo: "MTN" },
  { code: "TELECEL", label: "Telecel", full: "Telecel Cash", logo: "TELECEL" },
  { code: "AIRTELTIGO", label: "AT", full: "AT Money", logo: "AT" },
];

/** Normalize to the 10-digit local form the backend submits
    (0XXXXXXXXX). International 233XXXXXXXXX is accepted too. */
function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10 && digits.startsWith("0")) return digits;
  if (digits.length === 12 && digits.startsWith("233")) return "0" + digits.slice(3);
  return null;
}

type FormStep = "details" | "consent" | "otp" | "waiting" | "paused" | "expired";

function PaymentForm({ data, cs, demo, initialStep, initialVerified, autoVerifyPhone, autoVerifyNetwork, autoVerifyStored, onDirectChange, onRefresh, onHoldPollChange }: {
  data: Checkout;
  cs: string | undefined;
  demo: boolean;
  /** The expired screen, when the intent itself already expired. */
  initialStep?: FormStep;
  /** A verified number carried back from a stored yebeck_ready
      next_action (page reloaded after verify) — reopen consent
      straight from it. */
  initialVerified?: VerifiedInfo | null;
  /** The number (and network) the payer already typed on the pay
      page — verify it straight away instead of asking again. */
  autoVerifyPhone?: string | null;
  autoVerifyNetwork?: MomoNetwork | null;
  /** Hosted checkout, direct by default: verify the contact the
      intent was created with, instead of asking the payer to
      re-type it. See runVerifyStored below. */
  autoVerifyStored?: boolean;
  onDirectChange: (d: DirectInfo | null) => void;
  onRefresh: () => void;
  onHoldPollChange: (v: boolean) => void;
}) {
  const [phone, setPhone] = useState(
    autoVerifyPhone ?? initialVerified?.phone ?? (data.customer_hint ? data.customer_hint.replace(/\*/g, "") : ""),
  );
  // MTN is the default network. Typing a number auto-picks its
  // network until the payer taps a network themselves.
  const [networkSel, setNetworkSel] = useState<MomoNetwork>(
    autoVerifyNetwork ?? (initialVerified?.network as MomoNetwork) ?? "MTN",
  );
  const networkTouched = useRef(false);
  const [step, setStep] = useState<FormStep>(initialStep ?? "details");
  const [verified, setVerified] = useState<VerifiedInfo | null>(initialVerified ?? null);
  const [submittedAt, setSubmittedAt] = useState<number>(0);
  const [alreadySubmitted, setAlreadySubmitted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [submitErr, setSubmitErr] = useState<string | null>(null);
  const [busyCooldown, setBusyCooldown] = useState(false);
  const methods = data.methods ?? { mobile_money: true, card: false, bank: false };
  const directFlow = data.momo_flow === "direct";
  const [method, setMethod] = useState<"momo" | "card" | "bank">(
    methods.mobile_money ? "momo" : methods.card ? "card" : methods.bank ? "bank" : "momo",
  );
  const [email, setEmail] = useState("");
  const [otpHint, setOtpHint] = useState<string | null>(null);
  const reduced = useReducedMotion();

  const normalizedPhone = normalizePhone(phone);
  const networkFull = MOMO_NETWORKS.find((n) => n.code === networkSel)?.full ?? networkSel;
  const receipt = receiptBreakdown(data);

  // Hold the page poller while a create/submit is in flight or the
  // payer is on the consent screen: a poll landing in that window
  // would flip the intent to requires_action and unmount this form
  // before the payer can confirm. The hold lifts the moment the
  // step leaves consent (or loading ends).
  useEffect(() => {
    onHoldPollChange(step === "consent" || step === "otp" || loading);
  }, [step, loading, onHoldPollChange]);

  // Auto-pick the network from the number's prefix until the payer
  // chooses one by hand.
  useEffect(() => {
    if (networkTouched.current) return;
    const detected = detectNetwork(phone);
    if (!detected) return;
    const code = networkCode(detected.short);
    if (code) setNetworkSel(code);
  }, [phone]);

  /** Verify the number (step 1): look the MoMo account up and
      show the registered name on the consent screen. Nothing is
      charged here — the prompt only goes out after the payer
      confirms the name and amount. */
  const runVerify = async (): Promise<void> => {
    setLoading(true);
    setErr(null);
    if (demo) {
      // Demo preview: there is no backend behind the proxy, so say
      // so straight away instead of waiting on a dead connection.
      setErr("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
      setLoading(false);
      return;
    }
    if (directFlow) {
      // Direct MoMo push: no account-name lookup exists on this
      // rail. Consent still shows the exact amount, number and
      // network before the prompt is sent.
      setVerified({ accountName: null, phone: normalizedPhone!, network: networkSel });
      setStep("consent");
      setLoading(false);
      return;
    }
    try {
      // Straight at the API host — this public route is
      // authenticated by client_secret, so no session cookie rides
      // along and the API's public `*` CORS answer applies.
      // cs rides in the query string (as well as the body) because
      // the backend authenticates this public route by client_secret.
      const res = await fetch(`${API_BASE}/v1/checkout/${data.id}/yebeck?cs=${encodeURIComponent(cs ?? "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          phone: normalizedPhone,
          network: networkSel,
          cs: cs ?? "",
        }),
      });
      let body: {
        account_name?: string | null;
        error?: { code?: string; message?: string };
      } | null = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (!res.ok || !body) {
        const code = typeof body?.error?.code === "string" ? body.error.code : "";
        const message = typeof body?.error?.message === "string" ? body.error.message : "";
        if (code === "backend_unavailable" || !body) {
          // No backend behind the proxy (or it answered unreadably):
          // say plainly the service isn't live. No money has moved.
          setErr("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
          return;
        }
        if (code === "account_not_found") {
          // FAIL OPEN (owner order 2026-11-27, PERMANENT): the
          // account-name lookup is advisory-only and must never
          // block a payment. The backend no longer returns this
          // code — it answers 201 with account_name null — but if
          // it ever did, proceed to consent with no verified name,
          // exactly like the 201-with-null-name path. The MoMo
          // prompt itself is the final check.
          setVerified({ accountName: null, phone: normalizedPhone!, network: networkSel });
          setStep("consent");
          return;
        }
        if (isRateLimitError(code, message)) {
          // A throttle rejection sent nothing — but the customer must
          // not re-submit straight into it: busy message + 60s button
          // cooldown, same as the payment-link page.
          setErr(BUSY_MESSAGE);
          setBusyCooldown(true);
          setTimeout(() => setBusyCooldown(false), 60_000);
          return;
        }
        setErr(message || "Payment couldn't be started. Please try again.");
        return;
      }
      // 200 (already verified for this intent) or 201: the number
      // is verified — show the registered name and the amount and
      // let the payer confirm before anything is sent.
      setVerified({ accountName: body.account_name ?? null, phone: normalizedPhone!, network: networkSel });
      setStep("consent");
    } catch {
      setErr("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
    } finally {
      setLoading(false);
    }
  };
  // The pay page hands the number over already typed: verify it
  // once, straight away, so the payer lands on consent without
  // re-typing. Guarded to run exactly once.
  const runVerifyRef = useRef(runVerify);
  runVerifyRef.current = runVerify;
  const autoVerifiedRef = useRef(false);
  useEffect(() => {
    if (!autoVerifyPhone || autoVerifiedRef.current) return;
    if (!normalizedPhone) return;
    autoVerifiedRef.current = true;
    void runVerifyRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoVerifyPhone, normalizedPhone]);

  /** Verify the STORED contact (hosted checkout, direct by
      default): the intent was created with the payer's phone +
      network, so POST /yebeck with an empty body and let the API
      fall back to the stored contact. The response carries the
      verified phone + network + account name — the form fills from
      the RESPONSE, because the masked customer_hint can never be
      verified from. The prompt still goes out only after the payer
      taps Confirm on the consent screen: this removes the
      re-typing, never the confirmation. Any failure leaves the
      manual form in place, so the payer can type a number. */
  const runVerifyStored = async (): Promise<void> => {
    setLoading(true);
    setErr(null);
    if (demo) {
      setLoading(false);
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/v1/checkout/${data.id}/yebeck?cs=${encodeURIComponent(cs ?? "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      let body: {
        phone?: string;
        network?: string;
        account_name?: string | null;
        error?: { code?: string; message?: string };
      } | null = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (!res.ok || !body || !body.phone || !body.network) {
        const code = typeof body?.error?.code === "string" ? body.error.code : "";
        const message = typeof body?.error?.message === "string" ? body.error.message : "";
        if (code === "backend_unavailable" || !body) {
          setErr("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
          return;
        }
        if (code === "account_not_found") {
          // FAIL OPEN (owner order 2026-11-27, PERMANENT): same as
          // runVerify — the lookup must never block a payment. The
          // backend answers 201 with account_name null instead of
          // this code, so this is a dead branch in practice. If it
          // ever fired with a phone + network in the body, go to
          // consent with no verified name; without them there is
          // no full number to consent with, so leave the manual
          // form in place with NO blocking error — the payer types
          // the number and pays. Either way the lookup never blocks.
          const fallbackPhone = body?.phone ? normalizePhone(body.phone) : null;
          const fallbackNetwork = (["MTN", "TELECEL", "AIRTELTIGO"] as const).includes(body?.network as "MTN" | "TELECEL" | "AIRTELTIGO")
            ? (body?.network as MomoNetwork)
            : null;
          if (fallbackPhone && fallbackNetwork) {
            setPhone(fallbackPhone);
            setNetworkSel(fallbackNetwork);
            setVerified({ accountName: null, phone: fallbackPhone, network: fallbackNetwork });
            setStep("consent");
          }
          return;
        }
        if (isRateLimitError(code, message)) {
          setErr(BUSY_MESSAGE);
          setBusyCooldown(true);
          setTimeout(() => setBusyCooldown(false), 60_000);
          return;
        }
        setErr(message || "Payment couldn't be started. Please try again.");
        return;
      }
      const storedPhone = normalizePhone(body.phone);
      const storedNetwork = (["MTN", "TELECEL", "AIRTELTIGO"] as const).includes(body.network as "MTN" | "TELECEL" | "AIRTELTIGO")
        ? (body.network as MomoNetwork)
        : null;
      if (!storedPhone || !storedNetwork) {
        setErr("Payment couldn't be started. Please try again.");
        return;
      }
      setPhone(storedPhone);
      setNetworkSel(storedNetwork);
      setVerified({ accountName: body.account_name ?? null, phone: storedPhone, network: storedNetwork });
      setStep("consent");
    } catch {
      setErr("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
    } finally {
      setLoading(false);
    }
  };
  // Hosted checkout, direct by default: the intent already knows
  // the payer (a network and a masked customer hint came back with
  // it) — verify the stored contact once, straight away, so the
  // payer lands on the consent screen without re-typing. Guarded
  // to run exactly once, and only while the form is still on the
  // details step with nothing verified yet — never over a consent
  // screen that is already open, and never on a demo intent (no
  // hint there) or an intent with no stored phone.
  const runVerifyStoredRef = useRef(runVerifyStored);
  runVerifyStoredRef.current = runVerifyStored;
  const storedAutoVerifiedRef = useRef(false);
  useEffect(() => {
    if (directFlow || !autoVerifyStored || storedAutoVerifiedRef.current) return;
    if (!data.network || !data.customer_hint) return;
    if (step !== "details" || verified) return;
    storedAutoVerifiedRef.current = true;
    void runVerifyStoredRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directFlow, autoVerifyStored, data.network, data.customer_hint, step, verified]);

  const handlePay = async () => {
    pmLog("momo_details_submit", { network: networkSel, phone: normalizedPhone ?? phone });
    if (!methods.mobile_money) {
      setErr("Mobile Money is not available for this payment right now. Nothing has been taken.");
      return;
    }
    if (!normalizedPhone) {
      setErr("Enter your mobile money number — 10 digits starting with 0.");
      return;
    }
    if (email.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      setErr("Enter a valid email for the receipt, or leave it blank.");
      return;
    }
    await runVerify();
  };

  /** Confirm (step 2): submit the number through /momo. The
      prompt is only sent now, after the payer confirmed the
      amount and the account name on the consent screen — never
      silently. */
  const handleConfirm = async () => {
    if (!verified || !normalizedPhone) return;
    pmLog("momo_consent_confirm", { network: networkSel, phone: normalizedPhone, amount_minor: data.amount_minor });
    setLoading(true);
    setSubmitErr(null);
    try {
      const res = await fetch(`${API_BASE}/v1/checkout/${data.id}/momo?cs=${encodeURIComponent(cs ?? "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: normalizedPhone, network: networkSel, ...(email.trim() ? { email: email.trim() } : {}) }),
      });
      let body: {
        status?: string;
        already_submitted?: boolean;
        next_action?: { type?: string; url?: string; hint?: string; message?: string } | null;
        error?: { code?: string; message?: string };
      } | null = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.status === 409) {
        // The prompt is already on the phone — this tap didn't
        // send a second one. Straight to the waiting screen.
        const now = Date.now();
        setSubmittedAt(now);
        setAlreadySubmitted(true);
        onDirectChange({ totalMinor: data.amount_minor, phone: normalizedPhone, network: networkSel, submittedAt: now, alreadySubmitted: true });
        setStep("waiting");
        onRefresh();
        return;
      }
      if (res.status === 410 && body?.error?.code === "checkout_expired") {
        // The checkout expired before the prompt could be sent.
        // Nothing was taken; the payer needs a fresh payment link
        // from the merchant.
        setStep("expired");
        return;
      }
      if (!res.ok || !body) {
        const message = typeof body?.error?.message === "string" ? body.error.message : "";
        setSubmitErr(message || "The prompt couldn't be sent. Check the number and try again — nothing has been taken.");
        return;
      }
      if (body.next_action?.type === "submit_otp") {
        setOtpHint(body.next_action.message ?? body.next_action.hint ?? null);
        setStep("otp");
        return;
      }
      if (body.next_action?.type === "redirect" && body.next_action.url) {
        window.location.assign(body.next_action.url);
        return;
      }
      if (typeof body.status === "string") {
        // processing (fresh or already submitted) — straight to
        // the waiting screen, never a second charge. A terminal
        // status here just lets the poller flip the page to the
        // receipt on the next check.
        const now = Date.now();
        const wasSubmitted = body.already_submitted === true || body.status === "processing";
        setSubmittedAt(now);
        setAlreadySubmitted(wasSubmitted);
        onDirectChange({ totalMinor: data.amount_minor, phone: normalizedPhone, network: networkSel, submittedAt: now, alreadySubmitted: wasSubmitted });
        setStep("waiting");
        onRefresh();
        return;
      }
      setSubmitErr("The prompt couldn't be sent. Check the number and try again — nothing has been taken.");
    } catch {
      setSubmitErr("Couldn't reach the payment service. Check your connection and try again — nothing has been taken.");
    } finally {
      setLoading(false);
    }
  };

  const payLabel = busyCooldown
    ? "Network busy — try again shortly"
    : loading
      ? directFlow ? "Preparing confirmation…" : "Checking the number…"
      : "Continue";
  const payButtonCls =
    "w-full py-4 min-h-[54px] rounded-[14px] bg-[#052E22] hover:bg-[#0A7C42] text-white type-label text-[1rem] transition-all active:scale-[0.99] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)] inline-flex items-center justify-center gap-2";
  const canPay = !loading && !busyCooldown && methods.mobile_money && normalizedPhone !== null;

  let content: React.ReactNode;

  /* --- Consent: the verified name and the exact amount, before anything is sent --- */
  if (step === "consent" && verified) {
    const rows: [string, string, boolean][] = [
      ...(receipt
        ? [
            ["Amount", amountString(receipt.principal, data.currency), false],
            ["Service fee", amountString(receipt.fee, data.currency), false],
          ] as [string, string, boolean][]
        : []),
      ["Total to pay", amountString(data.amount_minor, data.currency), true],
      ...(verified.accountName
        ? [["Account name", verified.accountName, false] as [string, string, boolean]]
        : []),
      ["Number", `${normalizedPhone} (${networkFull})`, false],
      ...(email.trim() ? [["Receipt email", email.trim(), false] as [string, string, boolean]] : []),
    ];
    content = (
      <div className="flex flex-col gap-3">
        <div className="bg-white rounded-[24px] p-5 sm:p-6 border border-[#DCE5DF] shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)]">
          <StepTrail current={2} />
          <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-4">Check before you confirm</h1>
          <p className="text-[0.95rem] text-[#55645C] leading-relaxed mt-1.5">
            A prompt for <span className="font-bold text-[#0C1210]">{amountString(data.amount_minor, data.currency)}</span> will
            be sent to <span className="font-bold text-[#0C1210]">{normalizedPhone}</span> ({networkFull}).
            Approve it on your phone with your MoMo PIN{directFlow ? " within 3 minutes" : ""}.
          </p>
          {verified.accountName && (
            <div className="mt-4 flex items-center gap-3 rounded-2xl border border-[#BFE3D2] bg-[#EAF6F0] px-4 py-3">
              <IdentificationCard size={22} weight="regular" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
              <span className="min-w-0">
                <span className="block text-[0.72rem] font-bold uppercase tracking-[0.08em] text-[#0A7C42]">Registered name</span>
                <span className="type-label block truncate text-[0.98rem] text-[#052E22]">{verified.accountName}</span>
              </span>
              <CheckCircle size={19} weight="fill" className="ml-auto shrink-0 text-[#0A7C42]" aria-hidden="true" />
            </div>
          )}
          <dl className="mt-4 bg-[#F2F8F4] border border-[#DCE5DF] rounded-2xl px-4 py-2">
            {rows.map(([k, v, big]) => (
              <div key={k} className="flex items-baseline justify-between gap-4 border-b border-dashed border-[#DCE5DF] py-2.5 last:border-b-0">
                <dt className="text-[0.9rem] font-semibold text-[#55645C] shrink-0">{k}</dt>
                <dd className={`min-w-0 break-words text-right text-[#0C1210] ${big ? "type-display text-[1.25rem] tabular-nums" : "text-[0.92rem] font-medium tabular-nums"}`}>{v}</dd>
              </div>
            ))}
          </dl>
          {submitErr && (
            <p className="flex items-start gap-2 text-[0.92rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5 mt-4" role="alert">
              <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{submitErr}
            </p>
          )}
          <button
            onClick={handleConfirm}
            disabled={loading}
            className={`${payButtonCls} mt-5`}
          >
            <Lock size={16} weight="bold" aria-hidden="true" />
            {loading ? "Sending the prompt…" : `Confirm — pay ${amountString(data.amount_minor, data.currency)}`}
          </button>
          <button
            onClick={() => { setStep("details"); setSubmitErr(null); }}
            disabled={loading}
            className="w-full py-3.5 min-h-[50px] rounded-[14px] border border-[#B9CFC2] bg-white text-[#052E22] type-label text-[0.95rem] hover:border-[#0A7C42] hover:bg-[#F2F8F4] transition-colors disabled:opacity-50 cursor-pointer mt-2.5"
          >
            Back — change number
          </button>
          <p className="flex items-center justify-center gap-1.5 text-[0.88rem] text-[#55645C] text-center leading-relaxed mt-3">
            <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
            Nothing is charged until you approve the prompt on your phone.
          </p>
        </div>
      </div>
    );
  } else if (step === "otp" && verified) {
    content = (
      <OtpCard
        data={data}
        cs={cs}
        hint={otpHint}
        onRefresh={onRefresh}
        onDone={() => {
          const now = Date.now();
          setSubmittedAt(now);
          setAlreadySubmitted(false);
          onDirectChange({ totalMinor: data.amount_minor, phone: normalizedPhone ?? phone, network: networkSel, submittedAt: now, alreadySubmitted: false });
          setStep("waiting");
        }}
      />
    );
  } else if (step === "waiting" && verified) {
    /* --- Waiting: the prompt is on the phone --- */
    content = (
      <DirectWaitingCard
        totalMinor={data.amount_minor}
        currency={data.currency}
        merchantName={data.merchant_name}
        phone={normalizedPhone ?? phone}
        network={networkSel}
        submittedAt={submittedAt}
        alreadySubmitted={alreadySubmitted}
        promptExpiresAt={promptExpiresAt(data)}
        onCancel={() => setStep("paused")}
        onRefresh={onRefresh}
        returnUrl={data.return_url}
      />
    );
  } else if (step === "paused" && verified) {
    /* --- Paused: stopped waiting, payment still processing, no new charge --- */
    content = (
      <StatusCard tone="wait">
        <ClockIcon />
        <h1 className="type-display text-[1.3rem] text-[#052E22] mt-3 mb-1.5">Still processing</h1>
        <p className="text-[0.95rem] text-[#3E4F45] leading-relaxed max-w-[40ch] mx-auto">
          Your payment of {amountString(data.amount_minor, data.currency)} is still processing — do not pay again.
          If money left your wallet, {data.merchant_name} will be notified.
        </p>
        <button
          onClick={() => {
            const now = Date.now();
            setSubmittedAt(now);
            onDirectChange({ totalMinor: data.amount_minor, phone: normalizedPhone ?? phone, network: networkSel, submittedAt: now, alreadySubmitted });
            setStep("waiting");
            onRefresh();
          }}
          className="inline-flex items-center gap-2 px-6 py-3.5 min-h-[50px] rounded-[14px] bg-[#052E22] text-white type-label text-[0.95rem] hover:bg-[#0A7C42] transition-colors cursor-pointer mt-5"
        >
          Check status <ArrowRight size={16} weight="bold" aria-hidden="true" />
        </button>
        {data.return_url && (
          <span className="block mt-3">
            <BackLink url={data.return_url} label={"Back to " + data.merchant_name} />
          </span>
        )}
      </StatusCard>
    );
  } else if (step === "expired") {
    /* --- Expired: the checkout expired before the prompt was sent --- */
    content = (
      <StatusCard tone="neutral">
        <ClockIcon />
        <h1 className="type-display text-[1.3rem] text-[#0C1210] mt-3 mb-1.5">This payment has expired</h1>
        <p className="text-[0.95rem] text-[#55645C] leading-relaxed mb-5 max-w-[38ch] mx-auto">
          Nothing was taken. Return to {data.merchant_name} to get a fresh payment link.
        </p>
        {data.return_url && <BackLink url={data.return_url} label={"Back to " + data.merchant_name} />}
      </StatusCard>
    );
  } else {
    /* --- Details: method tabs driven by live availability. MoMo
           is a direct prompt; card/bank are secure hosted checkout
           when enabled, otherwise an honest not-enabled state. --- */
    content = (
      <div className="flex flex-col gap-3 pb-28 sm:pb-0">
        <div className="bg-white rounded-[24px] border border-[#DCE5DF] px-5 py-6 sm:px-6 shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)]">
          <div className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#EEF4F0]" role="tablist" aria-label="Payment method">
            {([
              ["momo", "MoMo", "Mobile Money", DeviceMobile, methods.mobile_money],
              ["card", "Card", "Card", CreditCard, methods.card],
              ["bank", "Bank", "Bank transfer", Bank, methods.bank],
            ] as const).map(([k, label, full, Icon, available]) => (
              <button key={k} type="button" role="tab" aria-selected={method === k} aria-label={available ? full : `${full} unavailable`} onClick={() => { setMethod(k); pmLog("method_select", { method: k, available }); }}
                className={`relative flex min-h-[46px] items-center justify-center gap-1 rounded-xl px-1 py-2.5 text-[0.9rem] font-bold transition-all cursor-pointer ${method === k ? "bg-[#052E22] text-white shadow-[0_8px_18px_-10px_rgba(5,46,34,0.7)]" : available ? "text-[#55645C] hover:text-[#052E22] hover:bg-white" : "text-[#8A978F] hover:bg-white"}`}>
                <Icon size={16} weight="bold" aria-hidden="true" className="shrink-0" />
                <span className="whitespace-nowrap">{label}</span>
                {!available && <span className="rounded-full bg-[#FDF6E3] px-1.5 py-0.5 text-[0.62rem] font-bold uppercase tracking-wide text-[#7A5510]">Off</span>}
                {method === k && <span aria-hidden="true" className="absolute bottom-1 h-[3px] w-5 rounded-full bg-[#D92D20]" />}
              </button>
            ))}
          </div>
          {method !== "momo" ? (
            <div className="mt-6">
              <CardBankForm
                method={method}
                amountLabel={amountString(data.amount_minor, data.currency)}
                merchantName={data.merchant_name}
                reference={data.reference}
                enabled={method === "card" ? methods.card : methods.bank}
                checkoutId={data.id}
                cs={cs}
                demo={demo}
              />
            </div>
          ) : !methods.mobile_money ? (
            <div className="mt-6 rounded-2xl border border-[#E8A13A]/50 bg-[#FDF6E3] px-4 py-4" role="status">
              <p className="flex items-start gap-2 text-[0.95rem] font-semibold leading-relaxed text-[#7A5510]">
                <WarningCircle size={18} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
                <span>{data.method_reasons?.mobile_money ? `Mobile Money: ${data.method_reasons.mobile_money}` : "Mobile Money is not available for this payment right now."} Nothing has been taken{methods.card || methods.bank ? " — choose Card or Bank above." : "."}</span>
              </p>
            </div>
          ) : (<>
          <div className="mt-6">
            <StepTrail current={1} />
          </div>
          {/* Phone + network — the number goes to our backend,
              which verifies the account name, then sends the prompt
              to the phone after the payer confirms. */}
          <Rise delay={0.05}>
          <label htmlFor="checkout-phone" className="block text-[0.9rem] font-bold text-[#0C1210] mt-5 mb-1.5">
            Mobile money number
          </label>
          <div className={`flex items-center overflow-hidden rounded-xl border bg-[#FBFDFC] transition-all focus-within:bg-white focus-within:ring-4 ${err ? "border-[#D92D20] focus-within:border-[#D92D20] focus-within:ring-[#D92D20]/15" : "border-[#D5E0D9] hover:border-[#B9CFC2] focus-within:border-[#0A7C42] focus-within:ring-[#0A7C42]/15"}`}>
            <span className="type-mono shrink-0 border-r border-[#DCE5DF] bg-[#F2F8F4] px-3 py-3.5 text-[0.82rem] font-bold text-[#052E22]" aria-hidden="true">GH</span>
            <input
              id="checkout-phone"
              type="tel"
              inputMode="numeric"
              autoComplete="tel"
              placeholder="024 XXX XXXX"
              value={phone}
              onChange={(e) => { setPhone(e.target.value); setErr(null); }}
              aria-invalid={err ? true : undefined}
              className="min-w-0 flex-1 bg-transparent px-3.5 py-3.5 text-[1rem] tabular-nums tracking-wide text-[#0C1210] placeholder:text-[#8A978F] outline-none"
            />
            {normalizedPhone && (
              <CheckCircle size={19} weight="fill" className="mr-3 shrink-0 text-[#0A7C42]" aria-hidden="true" />
            )}
          </div>
          <p className="mt-1.5 text-[0.8rem] text-[#55645C]">{directFlow ? "The prompt will be sent straight to this number after you confirm." : "The number the prompt will be sent to. We check the registered name next."}</p>
          </Rise>
          <Rise delay={0.12}>
          <p className="text-[0.9rem] font-bold text-[#0C1210] mt-5 mb-1.5" id="checkout-network-label">
            Network
          </p>
          <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-labelledby="checkout-network-label">
            {MOMO_NETWORKS.map((n) => (
              <button
                key={n.code}
                type="button"
                role="radio"
                aria-checked={networkSel === n.code}
                onClick={() => { networkTouched.current = true; setNetworkSel(n.code); setErr(null); }}
                className={`relative rounded-2xl border px-2 py-3.5 flex flex-col items-center gap-1.5 transition-all cursor-pointer ${
                  networkSel === n.code
                    ? "border-[#0A7C42] bg-[#EAF6F0] ring-4 ring-[#0A7C42]/15"
                    : "border-[#DCE5DF] bg-white hover:border-[#B9CFC2] hover:bg-[#F2F8F4]"
                }`}
              >
                {networkSel === n.code && (
                  <CheckCircle size={16} weight="fill" className="absolute right-1.5 top-1.5 text-[#0A7C42]" aria-hidden="true" />
                )}
                <NetworkLogo network={n.logo} className="h-5 w-auto max-w-full" />
                <span className="text-[0.92rem] font-bold text-[#0C1210] leading-none">{n.label}</span>
              </button>
            ))}
          </div>
          </Rise>
          <Rise delay={0.16}>
          <label htmlFor="checkout-email" className="block text-[0.9rem] font-bold text-[#0C1210] mt-5 mb-1.5">
            Email for receipt <span className="font-semibold text-[#55645C]">(optional)</span>
          </label>
          <input
            id="checkout-email"
            type="email"
            inputMode="email"
            autoComplete="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => { setEmail(e.target.value); setErr(null); }}
            className="w-full min-h-[50px] rounded-xl border border-[#D5E0D9] bg-[#FBFDFC] px-3.5 py-3 text-[1rem] text-[#0C1210] placeholder:text-[#8A978F] outline-none transition-all hover:border-[#B9CFC2] focus:border-[#0A7C42] focus:bg-white focus:ring-4 focus:ring-[#0A7C42]/15"
          />
          </Rise>
          <Rise delay={0.19}>
          {err && (
            <p className="flex items-start gap-2 text-[0.92rem] font-medium text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-xl px-3.5 py-2.5 mt-4" role="alert">
              <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{err}
            </p>
          )}
          </Rise>
          <Rise delay={0.26}>
          <button onClick={handlePay} disabled={!canPay} className={`${payButtonCls} hidden sm:inline-flex mt-5`}>
            {loading && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
            {payLabel}
            {!loading && !busyCooldown && <ArrowRight size={17} weight="bold" aria-hidden="true" />}
          </button>
          <p className="flex items-center justify-center gap-1.5 text-[0.88rem] text-[#55645C] text-center leading-relaxed mt-3">
            <DeviceMobile size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
            {directFlow ? "You confirm the amount and number first — then the prompt goes straight to your phone." : "We’ll check the name first — the prompt is only sent after you confirm."}
          </p>
          </Rise>
          </>)}
        </div>

        <TrustFooter />

        {/* Sticky pay action — small screens only; the total and
            the same button, pinned where the thumb already is. */}
        {method === "momo" && methods.mobile_money && (
          <div className="sm:hidden fixed bottom-0 inset-x-0 z-30 border-t border-[#DCE5DF] bg-white/95 backdrop-blur px-4 pt-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] shadow-[0_-12px_32px_-16px_rgba(5,46,34,0.35)]">
            <div className="mx-auto flex w-full max-w-[480px] items-center gap-3">
              <span className="shrink-0">
                <span className="block text-[0.68rem] font-bold uppercase tracking-[0.08em] text-[#55645C]">Total</span>
                <span className="type-display block text-[1.05rem] tabular-nums text-[#0C1210]">{amountString(data.amount_minor, data.currency)}</span>
              </span>
              <button onClick={handlePay} disabled={!canPay} className={`${payButtonCls} flex-1`}>
                {loading && <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />}
                {payLabel}
                {!loading && !busyCooldown && <ArrowRight size={17} weight="bold" aria-hidden="true" />}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={step}
        initial={reduced ? false : { opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        exit={reduced ? undefined : { opacity: 0, y: -8 }}
        transition={{ duration: 0.22, ease: "easeOut" }}
      >
        {content}
      </motion.div>
    </AnimatePresence>
  );
}

/* ------------------------------------------------------------------ *
 * Step trail + trust footer
 * ------------------------------------------------------------------ */

function StepTrail({ current }: { current: 1 | 2 }) {
  const steps = ["Number", "Confirm", "Approve"];
  return (
    <ol className="grid grid-cols-3" aria-label={`Step ${current} of 3`}>
      {steps.map((label, i) => {
        const n = i + 1;
        const done = n < current;
        const now = n === current;
        return (
          <li key={label} className="relative flex flex-col items-center gap-1.5 text-center">
            {n > 1 && (
              <span aria-hidden="true" className={`absolute right-1/2 top-3 h-[2px] w-full -translate-y-1/2 rounded-full ${done || now ? "bg-[#0A7C42]" : "bg-[#DCE5DF]"}`} />
            )}
            <span className={`relative z-10 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[0.72rem] font-bold ${done ? "bg-[#0A7C42] text-white" : now ? "bg-[#052E22] text-white ring-4 ring-[#D92D20]/20" : "bg-[#EEF4F0] text-[#8A978F]"}`} aria-hidden="true">
              {done ? <CheckCircle size={13} weight="fill" /> : n}
            </span>
            <span className={`whitespace-nowrap text-[0.74rem] font-bold ${now ? "text-[#052E22]" : done ? "text-[#0A7C42]" : "text-[#8A978F]"}`}>
              {label}
              {now && <span className="sr-only"> (current step)</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function TrustFooter() {
  return (
    <div className="rounded-[20px] border border-[#DCE5DF] bg-white px-5 py-4">
      <p className="flex items-start gap-2.5 text-[0.88rem] leading-relaxed text-[#3E4F45]">
        <ShieldCheck size={18} weight="bold" className="mt-0.5 shrink-0 text-[#0A7C42]" aria-hidden="true" />
        <span>
          <b className="text-[#052E22]">Secured by PrimeMarket Pay.</b>{" "}
          Your MoMo PIN is entered only on your phone — never on this page.
        </span>
      </p>
      <p className="mt-3 text-[0.86rem] text-[#55645C]">
        Need help with this payment? <a href="/docs/payments" className="font-bold text-[#0A7C42] underline underline-offset-2">Payment help</a>
        {" "}— or contact the merchant with your reference.
      </p>
      <p className="type-mono mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-dashed border-[#DCE5DF] pt-3 text-[0.68rem] uppercase tracking-[0.1em] text-[#8A978F]">
        <span>MTN MoMo</span>
        <span aria-hidden="true" className="h-1 w-1 rounded-full bg-[#D92D20]" />
        <span>Telecel Cash</span>
        <span aria-hidden="true" className="h-1 w-1 rounded-full bg-[#D92D20]" />
        <span>AT Money</span>
        <span aria-hidden="true" className="h-1 w-1 rounded-full bg-[#D92D20]" />
        <span>Visa</span>
        <span aria-hidden="true" className="h-1 w-1 rounded-full bg-[#D92D20]" />
        <span>Mastercard</span>
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Primitives
 * ------------------------------------------------------------------ */

function StatusCard({ tone, children }: { tone: "ok" | "wait" | "bad" | "neutral"; children: React.ReactNode }) {
  const cls = {
    ok:      "bg-[#EAF6F0] border-[#BFE3D2] text-[#0A7C42]",
    wait:    "bg-white border-[#DCE5DF] text-[#0A7C42] shadow-[0_24px_48px_-28px_rgba(5,46,34,0.35)]",
    bad:     "bg-[#FEF3F2] border-[#F5C6C2] text-[#D92D20]",
    neutral: "bg-white border-[#DCE5DF] text-[#55645C] shadow-[0_24px_48px_-28px_rgba(5,46,34,0.3)]",
  }[tone];
  return (
    <div className={`rounded-[24px] border px-5 py-7 text-center sm:px-6 ${cls}`}>
      {children}
    </div>
  );
}

function BackLink({ url, label }: { url: string; label: string }) {
  return (
    <a
      href={url}
      className="inline-flex items-center gap-2 px-6 py-3 min-h-[48px] rounded-[14px] border border-[#B9CFC2] bg-white text-[#052E22] type-label text-[0.95rem] hover:border-[#0A7C42] hover:bg-[#F2F8F4] transition-colors"
    >
      {label}
    </a>
  );
}

function ErrorCard({ title, body }: { title: string; body: string }) {
  return (
    <StatusCard tone="bad">
      <CrossIcon />
      <h1 className="type-display text-[1.35rem] text-[#B42318] mt-3 mb-1.5">{title}</h1>
      <p className="text-[0.95rem] text-[#7A271A] leading-relaxed max-w-[40ch] mx-auto">{body}</p>
      <p className="text-[0.88rem] text-[#7A271A]/80 leading-relaxed mt-3">Check the link is complete, or ask the merchant for a fresh payment link. Nothing has been taken.</p>
    </StatusCard>
  );
}

function Loading() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-label="Loading checkout">
      <div className="overflow-hidden rounded-[24px] bg-[#052E22] px-6 py-7">
        <div className="flex items-center gap-3">
          <div className="h-11 w-11 rounded-full bg-white/15 animate-pulse" />
          <div className="grid gap-2">
            <div className="h-2.5 w-16 rounded-full bg-white/20 animate-pulse" />
            <div className="h-3.5 w-32 rounded-full bg-white/25 animate-pulse" />
          </div>
        </div>
        <div className="mt-6 h-12 w-52 max-w-full rounded-2xl bg-white/15 animate-pulse" />
        <div className="mt-4 h-3 w-28 rounded-full bg-white/15 animate-pulse" />
      </div>
      <div className="rounded-[24px] border border-[#DCE5DF] bg-white p-5 sm:p-6">
        <div className="h-11 rounded-xl bg-[#EEF4F0] animate-pulse" />
        <div className="mt-5 h-3 w-36 rounded-full bg-[#EEF4F0] animate-pulse" />
        <div className="mt-2 h-[52px] rounded-xl bg-[#EEF4F0] animate-pulse" />
        <div className="mt-4 grid grid-cols-3 gap-2">
          <div className="h-16 rounded-2xl bg-[#EEF4F0] animate-pulse" />
          <div className="h-16 rounded-2xl bg-[#EEF4F0] animate-pulse" />
          <div className="h-16 rounded-2xl bg-[#EEF4F0] animate-pulse" />
        </div>
        <div className="mt-5 h-[52px] rounded-[14px] bg-[#052E22]/15 animate-pulse" />
      </div>
      <p className="text-center text-[0.88rem] font-medium text-[#55645C]">Loading secure checkout…</p>
    </div>
  );
}

function Spinner() {
  return (
    <div
      className="w-[46px] h-[46px] mx-auto rounded-full border-[3.5px] border-current/25 border-t-current animate-spin"
      role="img"
      aria-label="Loading"
    />
  );
}

/** Mint seal with the check drawn in — the success moment. */
function SealCheck() {
  const reduced = useReducedMotion();
  return (
    <motion.svg width="78" height="78" viewBox="0 0 78 78" className="mx-auto" role="img" aria-label="Payment confirmed">
      <circle cx="39" cy="39" r="36.5" fill="#0A7C42" opacity="0.12" />
      <motion.circle
        cx="39" cy="39" r="33" fill="none" stroke="#0A7C42" strokeWidth="3"
        initial={reduced ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.7, ease: "easeOut" }}
      />
      <motion.path
        d="M25 40.5 L35 50 L54 30"
        fill="none" stroke="#052E22" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round"
        initial={reduced ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: 0.45, delay: 0.5, ease: "easeOut" }}
      />
      <circle cx="39" cy="39" r="36.5" fill="none" stroke="#D92D20" strokeWidth="1.5" strokeDasharray="3 7" opacity="0.55" />
    </motion.svg>
  );
}

function CrossIcon() {
  return (
    <svg width="46" height="46" viewBox="0 0 46 46" className="mx-auto" role="img" aria-label="Failed">
      <circle cx="23" cy="23" r="20" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <path d="M16 16 L30 30 M30 16 L16 30" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg width="46" height="46" viewBox="0 0 46 46" className="mx-auto" role="img" aria-label="Expired">
      <circle cx="23" cy="23" r="20" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <path d="M23 13v10l7 4" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}


/** Card / bank tabs. Fully designed, honest state: the charging
 *  endpoint for these rails is NOT wired, so the form formats and
 *  validates locally (Luhn, expiry in the future, account shape),
 *  shows the not-enabled state up front, and on submit says so
 *  plainly — it never fakes a charge or a success screen, and it
 *  never sends card/bank details anywhere. When enabled, this
 *  component collects only an email and redirects to secure hosted
 *  checkout; raw details are entered there, never here. Exported
 *  for the payment-link page so both surfaces share one honest form. */
export function CardBankForm({ method, amountLabel, merchantName, reference, enabled = false, checkoutId, cs, demo = false, onHostedSubmit }: {
  method: "card" | "bank";
  amountLabel: string;
  merchantName: string;
  reference?: string;
  enabled?: boolean;
  checkoutId?: string;
  cs?: string;
  demo?: boolean;
  /** Payment-link pre-intent path: create the intent for this
      method, then redirect hosted. Returns an error message to
      show verbatim, or null when it redirected. */
  onHostedSubmit?: (email: string, name: string) => Promise<string | null>;
}) {
  const [fields, setFields] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [hostedEmail, setHostedEmail] = useState("");
  const [hostedName, setHostedName] = useState("");
  const [hostedBusy, setHostedBusy] = useState(false);
  const [hostedError, setHostedError] = useState<string | null>(null);

  const formatNumber = (v: string) => v.replace(/\D/g, "").slice(0, 19).replace(/(\d{4})(?=\d)/g, "$1 ");
  const formatExpiry = (v: string) => {
    const d = v.replace(/\D/g, "").slice(0, 4);
    return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
  };
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    let v = e.target.value;
    if (k === "number") v = formatNumber(v);
    if (k === "expiry") v = formatExpiry(v);
    if (k === "cvc") v = v.replace(/\D/g, "").slice(0, 4);
    if (k === "account") v = v.replace(/[^\d ]/g, "").slice(0, 19);
    setFields((f) => ({ ...f, [k]: v }));
    setErrors((er) => ({ ...er, [k]: "" }));
    setMsg(null);
  };

  const luhnOk = (num: string) => {
    let sum = 0;
    let dbl = false;
    for (let i = num.length - 1; i >= 0; i--) {
      let d = Number(num[i]);
      if (dbl) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
      dbl = !dbl;
    }
    return num.length >= 15 && sum % 10 === 0;
  };

  const submit = () => {
    const er: Record<string, string> = {};
    if (method === "card") {
      const num = (fields.number ?? "").replace(/\s/g, "");
      if (!/^\d{15,19}$/.test(num)) er.number = "Enter the full card number.";
      else if (!luhnOk(num)) er.number = "That card number doesn't look right — check it and try again.";
      const exp = fields.expiry ?? "";
      if (!/^\d{2}\/\d{2}$/.test(exp)) er.expiry = "Expiry as MM/YY.";
      else {
        const [mm, yy] = exp.split("/").map(Number);
        const end = new Date(2000 + yy, mm, 0, 23, 59, 59);
        if (mm < 1 || mm > 12) er.expiry = "Month must be 01–12.";
        else if (end < new Date()) er.expiry = "This card has expired.";
      }
      if (!/^\d{3,4}$/.test(fields.cvc ?? "")) er.cvc = "3-digit code on the back.";
      if (!(fields.name ?? "").trim()) er.name = "Name on the card.";
    } else {
      if (!fields.bank) er.bank = "Choose your bank.";
      if (!/^\d{8,16}$/.test((fields.account ?? "").replace(/\s/g, ""))) er.account = "Enter your bank account number (8–16 digits).";
      if (!(fields.name ?? "").trim()) er.name = "Name on the account.";
    }
    setErrors(er);
    if (Object.keys(er).length > 0) return;
    setMsg(`${method === "card" ? "Card" : "Bank"} payments are not enabled for ${merchantName} yet. Nothing has been taken — please pay with Mobile Money, or ask the merchant to enable this method.`);
  };

  const inputCls = (k: string) =>
    `w-full min-h-[50px] text-[1rem] py-3 px-3.5 rounded-xl border bg-[#FBFDFC] text-[#0C1210] placeholder:text-[#8A978F] outline-none transition-all focus:bg-white focus:ring-4 ${
      errors[k]
        ? "border-[#D92D20] focus:border-[#D92D20] focus:ring-[#D92D20]/15"
        : "border-[#D5E0D9] hover:border-[#B9CFC2] focus:border-[#0A7C42] focus:ring-[#0A7C42]/15"
    }`;
  const labelCls = "block text-[0.9rem] font-bold text-[#0C1210] mb-1.5 mt-4 first:mt-0";
  const errCls = "flex items-center gap-1.5 text-[0.8rem] font-medium text-[#B42318] mt-1.5";
  const brand = /^4/.test(fields.number ?? "") ? "VISA" : /^5[1-5]|^2[2-7]/.test(fields.number ?? "") ? "Mastercard" : "Card";

  if (enabled) {
    const label = method === "card" ? "Card" : "Bank transfer";
    const startHosted = async () => {
      const cleanEmail = hostedEmail.trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) {
        setHostedError("Enter your email for the receipt.");
        return;
      }
      if (demo || (!checkoutId && !onHostedSubmit)) {
        setHostedError("Checkout isn't live yet — the payment service isn't connected. No money has been taken.");
        return;
      }
      setHostedBusy(true);
      setHostedError(null);
      pmLog("hosted_start", { method });
      try {
        if (onHostedSubmit) {
          const err = await onHostedSubmit(cleanEmail, hostedName.trim());
          if (err) setHostedError(err);
          return;
        }
        const res = await fetch(`${API_BASE}/v1/checkout/${checkoutId}/paystack?cs=${encodeURIComponent(cs ?? "")}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method, email: cleanEmail }),
        });
        let body: {
          status?: string;
          next_action?: { type?: string; url?: string } | null;
          error?: { message?: string };
        } | null = null;
        try { body = await res.json(); } catch { body = null; }
        if (!res.ok || !body) {
          setHostedError(body?.error?.message || "Secure checkout couldn't be started. Nothing has been taken.");
          return;
        }
        if (body.next_action?.url) {
          window.location.assign(body.next_action.url);
          return;
        }
        if (body.status === "succeeded") {
          window.location.reload();
          return;
        }
        setHostedError("Secure checkout couldn't be started. Nothing has been taken.");
      } catch {
        setHostedError("Couldn't reach the payment service. Check your connection and try again — nothing has been taken.");
      } finally {
        setHostedBusy(false);
      }
    };

    return (
      <div>
        <div className="relative overflow-hidden rounded-[20px] bg-[#052E22] px-5 py-5 text-white shadow-[0_20px_40px_-20px_rgba(5,46,34,0.65)]">
          <div className="bg-dotgrid absolute inset-0 opacity-40 [mask-image:radial-gradient(ellipse_80%_80%_at_80%_0%,black,transparent)]" />
          <div className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
          <div className="relative flex items-start gap-3.5">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-white/10 ring-1 ring-white/20 text-[#6CE9A6]">
              {method === "card" ? <CreditCard size={22} weight="bold" aria-hidden="true" /> : <Bank size={22} weight="bold" aria-hidden="true" />}
            </span>
            <span className="min-w-0">
              <span className="type-display block text-[1.08rem] leading-tight">Secure {label.toLowerCase()} payment</span>
              <span className="mt-1 block text-[0.9rem] leading-relaxed text-white/85">
                {method === "card" ? "Card details" : "Bank details"} are entered only on the secure payment page — never on this page.
              </span>
            </span>
          </div>
          <ol className="relative mt-5 grid gap-2 text-[0.88rem] leading-relaxed text-white/90">
            {[
              "Enter your email for the receipt.",
              `Continue to the secure ${label.toLowerCase()} page and confirm there.`,
              "Return here — success shows only after verification.",
            ].map((step, i) => (
              <li key={step} className="flex items-start gap-2.5">
                <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#D92D20] text-[0.68rem] font-bold text-white" aria-hidden="true">{i + 1}</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
        </div>

        <label className={labelCls} htmlFor={`pm-hosted-${method}-name`}>Your name <span className="font-semibold text-[#55645C]">(optional)</span></label>
        <input
          id={`pm-hosted-${method}-name`}
          type="text"
          autoComplete="name"
          placeholder="Full name"
          className={inputCls("hostedName")}
          value={hostedName}
          onChange={(e) => setHostedName(e.target.value)}
        />
        <label className={labelCls} htmlFor={`pm-hosted-${method}-email`}>Email for receipt</label>
        <input
          id={`pm-hosted-${method}-email`}
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@example.com"
          className={inputCls("hostedEmail")}
          value={hostedEmail}
          onChange={(e) => { setHostedEmail(e.target.value); setHostedError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") void startHosted(); }}
          aria-invalid={hostedError ? true : undefined}
        />
        {reference && (
          <p className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-dashed border-[#B9CFC2] bg-[#F2F8F4] px-3.5 py-3">
            <span className="text-[0.85rem] font-semibold text-[#55645C]">Payment reference</span>
            <span className="type-mono min-w-0 truncate text-[0.85rem] font-bold text-[#052E22]">{reference}</span>
          </p>
        )}
        {hostedError && (
          <p className="flex items-start gap-2 text-[0.92rem] font-medium leading-relaxed text-[#B42318] bg-[#FEF3F2] border border-[#F5C6C2] rounded-2xl px-4 py-3 mt-4" role="alert">
            <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{hostedError}
          </p>
        )}
        <button
          type="button"
          onClick={() => void startHosted()}
          disabled={hostedBusy}
          className="w-full py-4 min-h-[54px] rounded-[14px] bg-[#052E22] hover:bg-[#0A7C42] text-white type-label text-[1rem] transition-all active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer mt-5 inline-flex items-center justify-center gap-2 shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)]"
        >
          {hostedBusy ? (
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />
          ) : (
            <Lock size={16} weight="bold" aria-hidden="true" />
          )}
          {hostedBusy ? "Opening secure checkout…" : `Continue securely — ${amountLabel}`}
        </button>
        <p className="flex items-center justify-center gap-1.5 text-[0.86rem] text-[#55645C] text-center mt-3">
          <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
          Secured by PrimeMarket Pay. Nothing is taken until you confirm.
        </p>
      </div>
    );
  }

  return (
    <div>
      <p className="flex items-start gap-2 rounded-xl border border-[#E8A13A]/50 bg-[#FDF6E3] px-3.5 py-2.5 text-[0.88rem] font-medium leading-relaxed text-[#7A5510]" role="status">
        <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />
        <span>
          {method === "card" ? "Card" : "Bank"} payments are <b>not enabled for {merchantName} yet</b>.
          You can check your details here — nothing will be charged. Mobile Money is ready now.
        </span>
      </p>

      {method === "card" ? (<>
        {/* Card preview — mirrors what is typed, nothing leaves the page. */}
        <div aria-hidden="true" className="relative mt-5 overflow-hidden rounded-[20px] bg-[#052E22] px-5 py-5 text-white shadow-[0_20px_40px_-20px_rgba(5,46,34,0.65)]">
          <div className="bg-dotgrid absolute inset-0 opacity-40 [mask-image:radial-gradient(ellipse_80%_80%_at_80%_0%,black,transparent)]" />
          <div className="absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#D92D20] to-[#0A7C42]" />
          <div className="relative flex items-start justify-between gap-3">
            <svg width="38" height="28" viewBox="0 0 38 28" fill="none" aria-hidden="true">
              <rect x="1" y="1" width="36" height="26" rx="5" stroke="#EAF6F0" strokeWidth="1.6" opacity="0.85" />
              <path d="M1 10h12M1 18h12M25 10h12M25 18h12M13 1v26M25 1v26" stroke="#EAF6F0" strokeWidth="1.2" opacity="0.6" />
            </svg>
            <span className="type-display text-[0.95rem] italic tracking-wide">{brand}</span>
          </div>
          <p className="type-mono relative mt-5 text-[1.02rem] tracking-[0.08em] tabular-nums sm:text-[1.12rem]">
            {fields.number ? fields.number.padEnd(19, "•").slice(0, 19) : "•••• •••• •••• ••••"}
          </p>
          <div className="relative mt-4 flex items-end justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-[0.62rem] font-bold uppercase tracking-[0.12em] text-[#9DB3A8]">Card holder</span>
              <span className="block truncate text-[0.88rem] font-semibold uppercase tracking-wide">{fields.name?.trim() || "Your name"}</span>
            </span>
            <span className="shrink-0 text-right">
              <span className="block text-[0.62rem] font-bold uppercase tracking-[0.12em] text-[#9DB3A8]">Expires</span>
              <span className="type-mono block text-[0.88rem] tabular-nums">{fields.expiry || "MM/YY"}</span>
            </span>
          </div>
        </div>

        <label className={labelCls} htmlFor="pm-card-number">Card number</label>
        <input id="pm-card-number" inputMode="numeric" autoComplete="cc-number" placeholder="4242 4242 4242 4242" className={`${inputCls("number")} type-mono tracking-wide`} value={fields.number ?? ""} onChange={set("number")} aria-invalid={errors.number ? true : undefined} />
        {errors.number && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.number}</p>}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="pm-card-expiry">Expiry</label>
            <input id="pm-card-expiry" inputMode="numeric" autoComplete="cc-exp" placeholder="MM/YY" className={`${inputCls("expiry")} type-mono`} value={fields.expiry ?? ""} onChange={set("expiry")} aria-invalid={errors.expiry ? true : undefined} />
            {errors.expiry && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.expiry}</p>}
          </div>
          <div>
            <label className={labelCls} htmlFor="pm-card-cvc">CVC</label>
            <input id="pm-card-cvc" inputMode="numeric" autoComplete="cc-csc" placeholder="123" className={`${inputCls("cvc")} type-mono`} value={fields.cvc ?? ""} onChange={set("cvc")} aria-invalid={errors.cvc ? true : undefined} />
            {errors.cvc && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.cvc}</p>}
          </div>
        </div>
        <label className={labelCls} htmlFor="pm-card-name">Name on card</label>
        <input id="pm-card-name" autoComplete="cc-name" placeholder="Full name" className={inputCls("name")} value={fields.name ?? ""} onChange={set("name")} aria-invalid={errors.name ? true : undefined} />
        {errors.name && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.name}</p>}
        <p className="flex items-center gap-1.5 text-[0.86rem] text-[#55645C] mt-3">
          <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
          Visa and Mastercard. 3-D Secure is handled by the card provider.
        </p>
      </>) : (<>
        <ol className="mt-5 grid gap-2.5" aria-label="How bank payment works">
          {[
            "Choose your bank and enter the account details.",
            "Confirm the transfer in your bank app — nothing moves before that.",
            reference ? `Use reference ${reference} so ${merchantName} can match your payment.` : `${merchantName} matches your payment by its reference.`,
          ].map((step, i) => (
            <li key={step} className="flex items-start gap-3 rounded-xl border border-[#DCE5DF] bg-[#F2F8F4] px-3.5 py-3 text-[0.9rem] leading-relaxed text-[#3E4F45]">
              <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[#052E22] text-[0.72rem] font-bold text-white" aria-hidden="true">{i + 1}</span>
              <span className="min-w-0 break-words">{step}</span>
            </li>
          ))}
        </ol>

        <label className={labelCls} htmlFor="pm-bank">Bank</label>
        <select id="pm-bank" className={inputCls("bank")} value={fields.bank ?? ""} onChange={set("bank")} aria-invalid={errors.bank ? true : undefined}>
          <option value="" disabled>Choose your bank</option>
          {["Absa Bank Ghana", "Access Bank Ghana", "CalBank", "Ecobank Ghana", "Fidelity Bank Ghana", "GCB Bank", "Stanbic Bank Ghana", "Standard Chartered Ghana", "Zenith Bank Ghana"].map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
        {errors.bank && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.bank}</p>}
        <label className={labelCls} htmlFor="pm-bank-account">Account number</label>
        <input id="pm-bank-account" inputMode="numeric" placeholder="Account number" className={`${inputCls("account")} type-mono tracking-wide`} value={fields.account ?? ""} onChange={set("account")} aria-invalid={errors.account ? true : undefined} />
        {errors.account && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.account}</p>}
        <label className={labelCls} htmlFor="pm-bank-name">Account name</label>
        <input id="pm-bank-name" placeholder="Name on the account" className={inputCls("name")} value={fields.name ?? ""} onChange={set("name")} aria-invalid={errors.name ? true : undefined} />
        {errors.name && <p className={errCls} role="alert"><WarningCircle size={14} weight="fill" aria-hidden="true" />{errors.name}</p>}
        {reference && (
          <p className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-dashed border-[#B9CFC2] bg-[#F2F8F4] px-3.5 py-3">
            <span className="text-[0.85rem] font-semibold text-[#55645C]">Payment reference</span>
            <span className="type-mono min-w-0 truncate text-[0.85rem] font-bold text-[#052E22]">{reference}</span>
          </p>
        )}
      </>)}

      {msg && (
        <p className="flex items-start gap-2 text-[0.92rem] font-medium leading-relaxed text-[#7A5510] bg-[#FDF6E3] border border-[#E8A13A]/50 rounded-2xl px-4 py-3 mt-4" role="alert">
          <WarningCircle size={17} weight="fill" aria-hidden="true" className="mt-0.5 shrink-0" />{msg}
        </p>
      )}
      <button type="button" onClick={submit} className="w-full py-4 min-h-[54px] rounded-[14px] bg-[#052E22] hover:bg-[#0A7C42] text-white type-label text-[1rem] transition-all active:scale-[0.99] cursor-pointer mt-5 inline-flex items-center justify-center gap-2 shadow-[0_14px_28px_-14px_rgba(5,46,34,0.6)]">
        <Lock size={16} weight="bold" aria-hidden="true" />
        Pay {amountLabel}
      </button>
      <p className="flex items-center justify-center gap-1.5 text-[0.86rem] text-[#55645C] text-center mt-3">
        <ShieldCheck size={15} weight="bold" className="shrink-0 text-[#0A7C42]" aria-hidden="true" />
        Secured by PrimeMarket Pay. Nothing is taken until you confirm.
      </p>
    </div>
  );
}
