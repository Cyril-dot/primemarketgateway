"use client";

/**
 * Integration console (owner order 2026-12-26).
 *
 * The full documented contract in one borderless page, run against
 * the LIVE API exactly as an integrator would:
 *   1. Connect        GET  /v1/account
 *   2. Collect test   POST /v1/payment_intents → /checkout/{id}/momo
 *                     (direct MoMo prompt) or /paystack (hosted
 *                     card/bank), /validate for the first-time SMS
 *                     OTP, GET /checkout/{id} polled every 5s
 *   3. Payment links  POST/GET /v1/payment_links, public /pay/{slug}
 *   4. Webhooks       POST/GET /v1/webhook_endpoints,
 *                     GET /v1/webhook_deliveries, plus a fully local
 *                     signature simulator (WebCrypto HMAC-SHA256
 *                     over `t.rawBody`, header t=…,v1=…)
 *   5. Code generator Node snippets with process.env placeholders
 *   6. Payout         POST/GET /v1/payout_requests — next-day rule,
 *                     admin authorizes, nothing sends from here
 *   7. Checklist      ticks from real results in this session
 *
 * The merchant API key lives in React state only — browser memory.
 * It is never written to storage, never logged, never put into a
 * generated snippet, and Clear key wipes every piece of state on
 * the page. Step log lines mask the phone and never carry the key,
 * the OTP, or a webhook secret. Fields the live API does not return
 * yet are handled gracefully so an older backend still works.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";

const API_BASE =
  process.env.NEXT_PUBLIC_PRIMEMARKETPAY_API_URL ?? "https://primemarketgateway.onrender.com";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

type Phase =
  | "idle"
  | "testing_key"
  | "key_ok"
  | "creating"
  | "prompting"
  | "otp"
  | "waiting_pin"
  | "hosted"
  | "succeeded"
  | "failed";

interface Intent {
  id: string;
  client_secret: string;
  status: string;
  amount: number;
  merchant_amount: number;
  fee_charged_to_customer?: number;
  reference: string;
  checkout_url?: string;
}

interface Account {
  merchant_id: string;
  mode: string;
  merchant_name?: string | null;
  balances?: {
    payable_minor: number;
    payout_minor: number;
    currency?: string;
  } | null;
  payout?: {
    available_minor: number;
    pending_opens_tomorrow_minor: number;
    processing_minor: number;
    awaiting_authorization_minor: number;
    opens_at?: string | null;
    rule?: string | null;
  } | null;
}

interface PaymentLink {
  id: string;
  slug: string;
  title: string;
  amount_minor: number | null;
  path?: string;
  is_active?: boolean;
  payments_count?: number;
  collected_minor?: number;
}

interface WebhookEndpoint {
  id: string;
  url: string;
  events?: string[];
  active?: boolean;
  created_at?: string;
  secret_last_four?: string;
}

interface WebhookDelivery {
  id: string;
  event_type?: string;
  url?: string;
  attempts?: number;
  delivered_at?: string | null;
  last_status?: number | null;
  dead_at?: string | null;
  created_at?: string;
}

interface PayoutRequest {
  id: string;
  amount_minor: number;
  status: string;
  eligible_at?: string | null;
  requested_at?: string;
  account?: string;
  account_name?: string;
  network?: string;
}

type Json = Record<string, any>;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length > 4 ? `********${digits.slice(-2)}` : "****";
}

function ghs(minor: number | null | undefined): string {
  if (minor == null || !Number.isFinite(minor)) return "—";
  return `GH₵${(minor / 100).toFixed(2)}`;
}

function parseCedis(value: string): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

function errText(body: Json | null | undefined, fallback: string): string {
  const msg = body?.error?.message ?? body?.message ?? fallback;
  const code = body?.error?.code;
  return code ? `${msg} (${code})` : msg;
}

function fmtDate(value?: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return hex(sig);
}

/** Constant-time-ish compare: never exits early on a mismatch. */
function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      return true;
    } catch {
      return false;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Small building blocks                                               */
/* ------------------------------------------------------------------ */

const inputCls =
  "h-12 w-full rounded-xl border border-[#dce5df] bg-white px-3.5 text-[0.95rem] text-[#0C1210] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10 disabled:bg-[#f4f8f5] disabled:text-[#7a8a80]";
const labelCls = "mb-1.5 block text-[0.82rem] font-semibold text-[#374151]";
const btnRed =
  "inline-flex h-12 items-center justify-center rounded-xl bg-[#D92D20] px-5 text-[0.95rem] font-bold text-white transition hover:bg-[#b42318] active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100";
const btnGreen =
  "inline-flex h-12 items-center justify-center rounded-xl bg-[#052E22] px-5 text-[0.95rem] font-bold text-white transition hover:bg-[#0a4231] active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100";
const btnGhost =
  "inline-flex h-11 items-center justify-center rounded-xl border border-[#dce5df] bg-white px-4 text-[0.88rem] font-semibold text-[#052E22] transition hover:border-[#052E22] active:scale-[0.98] disabled:opacity-40 disabled:active:scale-100";

function IconCheck({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function IconCopy({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={btnGhost}
      onClick={async () => {
        if (await copyText(text)) {
          setDone(true);
          setTimeout(() => setDone(false), 1600);
        }
      }}
    >
      {done ? <IconCheck /> : <IconCopy />}
      <span className="ml-1.5">{done ? "Copied" : label}</span>
    </button>
  );
}

function Section({
  id,
  step,
  title,
  intro,
  children,
  sectionRef,
}: {
  id: string;
  step: string;
  title: string;
  intro?: string;
  children: React.ReactNode;
  sectionRef?: React.RefObject<HTMLElement | null>;
}) {
  return (
    <section id={id} ref={sectionRef} className="scroll-mt-28 border-t border-[#dce5df] py-8 sm:py-10">
      <p className="text-[0.74rem] font-bold uppercase tracking-[0.16em] text-[#D92D20]">{step}</p>
      <h2 className="mt-1.5 text-[1.35rem] font-extrabold leading-tight text-[#052E22] sm:text-[1.6rem]">
        {title}
      </h2>
      {intro && <p className="mt-2 max-w-2xl text-[0.93rem] leading-relaxed text-[#4b5563]">{intro}</p>}
      <div className="mt-5">{children}</div>
    </section>
  );
}

function NeedKey({ what }: { what: string }) {
  return (
    <p className="rounded-xl bg-[#f4f8f5] px-4 py-3 text-[0.9rem] font-medium text-[#4b5563]">
      Connect your merchant key above first — {what} needs it.
    </p>
  );
}

function ErrorNote({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p className="mt-3 rounded-xl bg-[#fdeceb] px-4 py-3 text-[0.9rem] font-medium text-[#8c1d12]" role="alert">
      {text}
    </p>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0 rounded-xl bg-[#f4f8f5] px-4 py-3.5">
      <p className="text-[0.74rem] font-bold uppercase tracking-[0.1em] text-[#7a8a80]">{label}</p>
      <p className="mt-1 truncate text-[1.15rem] font-extrabold text-[#052E22]">{value}</p>
      {sub && <p className="mt-0.5 text-[0.8rem] text-[#4b5563]">{sub}</p>}
    </div>
  );
}

const NAV = [
  ["connect", "Connect"],
  ["collect", "Collect"],
  ["link", "Payment link"],
  ["webhooks", "Webhooks"],
  ["code", "Code"],
  ["payout", "Payout"],
  ["checklist", "Checklist"],
] as const;

const WEBHOOK_EVENTS = ["payment_intent.succeeded", "payment_intent.failed"] as const;

/* ------------------------------------------------------------------ */
/* Code generator snippets (key is always a process.env placeholder)   */
/* ------------------------------------------------------------------ */

function collectSnippet(amountMinor: number, reference: string, phone: string, network: string): string {
  return [
    "// PrimeMarket Pay — collect with a direct MoMo prompt (Node 18+).",
    "// Set PRIMEMARKETPAY_API_KEY in your server environment. Never",
    "// ship the key to a browser or mobile app.",
    "",
    'const API = "https://primemarketgateway.onrender.com";',
    "const KEY = process.env.PRIMEMARKETPAY_API_KEY;",
    "",
    "async function api(path, options = {}) {",
    "  const res = await fetch(API + path, {",
    "    ...options,",
    "    headers: {",
    '      "content-type": "application/json",',
    '      authorization: "Bearer " + KEY,',
    "      ...(options.headers || {}),",
    "    },",
    "  });",
    "  const body = await res.json().catch(() => ({}));",
    "  if (!res.ok) throw new Error(body?.error?.message || res.status);",
    "  return body;",
    "}",
    "",
    "// 1. Create the payment intent. The Idempotency-Key makes a",
    "//    retry safe — reuse it for the same order, never rotate it.",
    'const intent = await api("/v1/payment_intents", {',
    '  method: "POST",',
    '  headers: { "idempotency-key": "' + reference + '" },',
    "  body: JSON.stringify({",
    "    amount: " + amountMinor + ", // minor units (pesewas)",
    '    currency: "GHS",',
    '    reference: "' + reference + '",',
    '    method: "mobile_money",',
    '    network: "' + network + '",',
    '    customer: { phone: "' + phone + '" },',
    "  }),",
    "});",
    "// intent.amount is the customer total: your amount plus the",
    "// customer fee on top (per-merchant %, platform default 3% —",
    "// GH₵100 prompts GH₵103; a custom 5% prompts GH₵105). You are",
    "// credited intent.merchant_amount in full, with no deduction.",
    "",
    "// 2. Send the MoMo prompt straight to the customer's phone.",
    "//    No checkout page, no redirect.",
    "const cs = encodeURIComponent(intent.client_secret);",
    'let step = await api("/v1/checkout/" + intent.id + "/momo?cs=" + cs, {',
    '  method: "POST",',
    '  body: JSON.stringify({ phone: "' + phone + '", network: "' + network + '" }),',
    "});",
    "",
    "// 3. First payment on a number: an SMS code is sent. Collect it",
    "//    from the customer and validate — only then does the PIN",
    "//    prompt land. The code is NOT the customer's MoMo PIN.",
    'if (step.next_action?.type === "submit_otp") {',
    "  const otp = await askCustomerForSmsCode(); // your UI collects it",
    '  step = await api("/v1/checkout/" + intent.id + "/validate?cs=" + cs, {',
    '    method: "POST",',
    "    body: JSON.stringify({ otp }),",
    "  });",
    "}",
    "",
    "// 4. Poll for confirmation every 5 seconds (webhook is the",
    "//    primary signal — see the handler snippet). Never re-charge",
    "//    on a timeout; check status first.",
    "for (let i = 0; i < 60; i++) {",
    '  const check = await api("/v1/checkout/" + intent.id + "?cs=" + cs);',
    '  if (check.status === "succeeded") {',
    "    // Fulfil the order here, once. Dedupe on the reference.",
    "    break;",
    "  }",
    '  if (check.status === "failed" || check.status === "cancelled") break;',
    "  await new Promise((r) => setTimeout(r, 5000));",
    "}",
  ].join("\n");
}

function webhookSnippet(): string {
  return [
    "// PrimeMarket Pay — webhook handler (Express).",
    "// Register the endpoint once (console above or POST",
    "// /v1/webhook_endpoints) and store the whsec_ secret it returns",
    "// in PRIMEMARKETPAY_WEBHOOK_SECRET. It is shown only once.",
    "",
    'import express from "express";',
    'import crypto from "node:crypto";',
    "",
    "const app = express();",
    "",
    "// The RAW body is required — the signature is over the exact",
    "// bytes received. Parse JSON only after verifying.",
    'app.post("/webhooks/primemarketpay", express.raw({ type: "*/*" }), (req, res) => {',
    '  const header = req.headers["x-primemarketpay-signature"] ?? "";',
    "  const parts = Object.fromEntries(",
    '    header.split(",").map((p) => p.split("=").map((s) => s.trim())),',
    "  );",
    "  const t = parts.t;",
    "  const v1 = parts.v1;",
    "  if (!t || !v1) return res.sendStatus(400);",
    "",
    "  // Reject stale deliveries (older than 5 minutes).",
    "  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return res.sendStatus(400);",
    "",
    "  const expected = crypto",
    '    .createHmac("sha256", process.env.PRIMEMARKETPAY_WEBHOOK_SECRET)',
    '    .update(t + "." + req.body.toString("utf8"))',
    '    .digest("hex");',
    "",
    "  const ok =",
    "    expected.length === v1.length &&",
    "    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));",
    "  if (!ok) return res.sendStatus(400);",
    "",
    "  const event = JSON.parse(req.body.toString(\"utf8\"));",
    "  // Delivery is at-least-once: dedupe on event.id + event.type",
    "  // before crediting anything. event.data.amount is your",
    "  // merchant_amount, never the grossed customer total.",
    '  if (event.type === "payment_intent.succeeded") {',
    "    // Mark the order paid — once.",
    "  }",
    "",
    "  res.sendStatus(200); // answer fast, do heavy work after",
    "});",
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export default function PreviewPage() {
  /* Connect */
  const [apiKey, setApiKey] = useState("");
  const [account, setAccount] = useState<Account | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  /* Collect (existing flow, kept working) */
  const [amount, setAmount] = useState("5.00");
  const [phone, setPhone] = useState("");
  const [network, setNetwork] = useState("MTN");
  const [method, setMethod] = useState<"mobile_money" | "card" | "bank">("mobile_money");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /* Payment links */
  const [linkTitle, setLinkTitle] = useState("");
  const [linkAmount, setLinkAmount] = useState("20.00");
  const [links, setLinks] = useState<PaymentLink[]>([]);
  const [createdLink, setCreatedLink] = useState<PaymentLink | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkStatus, setLinkStatus] = useState<Record<string, string>>({});

  /* Webhooks */
  const [hookUrl, setHookUrl] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>([...WEBHOOK_EVENTS]);
  const [endpoints, setEndpoints] = useState<WebhookEndpoint[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [hookBusy, setHookBusy] = useState(false);
  const [hookError, setHookError] = useState<string | null>(null);

  /* Signature simulator (fully local) */
  const [simPayload, setSimPayload] = useState("");
  const [simHeader, setSimHeader] = useState("");
  const [simSecret, setSimSecret] = useState("");
  const [simVerdict, setSimVerdict] = useState<{ ok: boolean; lines: string[] } | null>(null);

  /* Code generator */
  const [codeAmount, setCodeAmount] = useState("5.00");
  const [codeReference, setCodeReference] = useState("order-1234");
  const [codePhone, setCodePhone] = useState("0244123456");
  const [codeNetwork, setCodeNetwork] = useState("MTN");
  const [codeTab, setCodeTab] = useState<"collect" | "webhook">("collect");

  /* Payout */
  const [payAmount, setPayAmount] = useState("");
  const [payAccount, setPayAccount] = useState("");
  const [payName, setPayName] = useState("");
  const [payNetwork, setPayNetwork] = useState("MTN");
  const [payouts, setPayouts] = useState<PayoutRequest[]>([]);
  const [payoutBusy, setPayoutBusy] = useState(false);
  const [payoutError, setPayoutError] = useState<string | null>(null);
  const [payoutNote, setPayoutNote] = useState<string | null>(null);

  /* Checklist session facts */
  const [otpState, setOtpState] = useState<"unknown" | "not_needed" | "handled">("unknown");
  const [simVerified, setSimVerified] = useState(false);
  const [payoutViewed, setPayoutViewed] = useState(false);
  const [payoutRequested, setPayoutRequested] = useState(false);
  const payoutSectionRef = useRef<HTMLElement | null>(null);

  const connected = account !== null;
  const busy = ["testing_key", "creating", "prompting"].includes(phase);

  const step = useCallback((line: string) => {
    const stamped = `[PM-CONSOLE] ${line}`;
    // Console mirrors the panel; neither ever carries key/OTP/secret.
    console.log(stamped);
    setLog((prev) => [...prev.slice(-59), stamped]);
  }, []);

  const stopPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  /* Tick "payout viewed" when the section actually scrolls into view. */
  useEffect(() => {
    const el = payoutSectionRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setPayoutViewed(true);
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const call = useCallback(
    async (path: string, init: RequestInit = {}, auth = false): Promise<{ status: number; body: Json }> => {
      const res = await fetch(`${API_BASE}${path}`, {
        ...init,
        cache: "no-store",
        credentials: "omit",
        headers: {
          "content-type": "application/json",
          ...(auth ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await res.text();
      let body: Json = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = { error: { code: "bad_response", message: text.slice(0, 200) } };
      }
      return { status: res.status, body };
    },
    [apiKey],
  );

  function fail(body: Json | null, fallback: string) {
    setMessage(errText(body, fallback));
    setPhase("failed");
    step(`failed code=${body?.error?.code ?? "unknown"}`);
  }

  /* ------------------------------ Connect ------------------------------ */

  const loadLinks = useCallback(async () => {
    try {
      const { status, body } = await call("/v1/payment_links", {}, true);
      if (status === 200 && Array.isArray(body.data)) setLinks(body.data);
      else if (status !== 200) setLinkError(errText(body, "Could not load payment links."));
    } catch {
      setLinkError("Could not reach the live API to load payment links.");
    }
  }, [call]);

  const loadWebhooks = useCallback(async () => {
    try {
      const [eps, dels] = await Promise.all([
        call("/v1/webhook_endpoints", {}, true),
        call("/v1/webhook_deliveries", {}, true),
      ]);
      if (eps.status === 200 && Array.isArray(eps.body.data)) setEndpoints(eps.body.data);
      else if (eps.status !== 200) setHookError(errText(eps.body, "Could not load webhook endpoints."));
      if (dels.status === 200 && Array.isArray(dels.body.data)) setDeliveries(dels.body.data);
    } catch {
      setHookError("Could not reach the live API to load webhooks.");
    }
  }, [call]);

  const loadPayouts = useCallback(async () => {
    try {
      const { status, body } = await call("/v1/payout_requests", {}, true);
      if (status === 200 && Array.isArray(body.data)) setPayouts(body.data);
      else if (status !== 200) setPayoutError(errText(body, "Could not load payout requests."));
    } catch {
      setPayoutError("Could not reach the live API to load payout requests.");
    }
  }, [call]);

  async function testKey() {
    if (!apiKey.trim()) return;
    setPhase("testing_key");
    setConnectError(null);
    setMessage(null);
    step("test_connection GET /v1/account");
    try {
      const { status, body } = await call("/v1/account", {}, true);
      if (status !== 200) {
        setPhase("idle");
        setConnectError(errText(body, "Key check failed."));
        step(`key_rejected code=${body?.error?.code ?? status}`);
        return;
      }
      setAccount(body as Account);
      setPhase("key_ok");
      step(`key_ok merchant=${body.merchant_id} mode=${body.mode}`);
      void loadLinks();
      void loadWebhooks();
      void loadPayouts();
    } catch {
      setPhase("idle");
      setConnectError("Could not reach the live API. Check your connection and try again.");
    }
  }

  async function refreshAccount() {
    try {
      const { status, body } = await call("/v1/account", {}, true);
      if (status === 200) {
        setAccount(body as Account);
        step("account_refreshed GET /v1/account");
      }
    } catch {
      /* keep the last known figures */
    }
  }

  /** Clear key wipes ALL state on the page, back to a fresh console. */
  function clearAll() {
    stopPolling();
    setApiKey("");
    setAccount(null);
    setConnectError(null);
    setAmount("5.00");
    setPhone("");
    setNetwork("MTN");
    setMethod("mobile_money");
    setEmail("");
    setOtp("");
    setPhase("idle");
    setIntent(null);
    setMessage(null);
    setLog([]);
    setLinkTitle("");
    setLinkAmount("20.00");
    setLinks([]);
    setCreatedLink(null);
    setLinkError(null);
    setLinkStatus({});
    setHookUrl("");
    setHookEvents([...WEBHOOK_EVENTS]);
    setEndpoints([]);
    setDeliveries([]);
    setNewSecret(null);
    setHookError(null);
    setSimPayload("");
    setSimHeader("");
    setSimSecret("");
    setSimVerdict(null);
    setCodeAmount("5.00");
    setCodeReference("order-1234");
    setCodePhone("0244123456");
    setCodeNetwork("MTN");
    setCodeTab("collect");
    setPayAmount("");
    setPayAccount("");
    setPayName("");
    setPayNetwork("MTN");
    setPayouts([]);
    setPayoutError(null);
    setPayoutNote(null);
    setOtpState("unknown");
    setSimVerified(false);
    setPayoutViewed(false);
    setPayoutRequested(false);
  }

  /* ------------------------------ Collect ------------------------------ */

  const poll = useCallback(
    (it: Intent) => {
      stopPolling();
      let tries = 0;
      const tick = async () => {
        tries += 1;
        try {
          const { body } = await call(
            `/v1/checkout/${it.id}?cs=${encodeURIComponent(it.client_secret)}`,
          );
          const status = body?.status ?? "unknown";
          step(`poll status=${status}`);
          if (status === "succeeded") {
            stopPolling();
            setPhase("succeeded");
            setMessage(`Payment confirmed. Merchant credited ${ghs(it.merchant_amount)} in full.`);
            void refreshAccount();
          } else if (status === "failed" || status === "cancelled") {
            stopPolling();
            setPhase("failed");
            setMessage(body?.error?.message ?? "Payment not completed. Nothing was taken — you can try again.");
          } else if (tries >= 60) {
            stopPolling();
            setPhase("failed");
            setMessage("Confirmation timed out after 5 minutes. Check the merchant dashboard before paying again — never pay twice.");
          }
        } catch {
          step("poll network_error");
        }
      };
      void tick();
      pollRef.current = setInterval(tick, 5000);
    },
    // refreshAccount reads the current key; poll only runs post-connect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [call, step, stopPolling],
  );

  async function pay() {
    const minor = parseCedis(amount);
    if (!connected || minor === null) {
      if (minor === null) setMessage("Enter an amount above GH₵0.");
      return;
    }
    if (method === "mobile_money" && !phone.trim()) {
      setMessage("Enter the MoMo number to prompt.");
      return;
    }
    if (method !== "mobile_money" && !email.trim()) {
      setMessage("Card and bank checkout need the customer email.");
      return;
    }
    stopPolling();
    setMessage(null);
    setOtp("");
    setPhase("creating");
    const reference = `preview-${Date.now().toString(36)}`;
    step(
      `create_intent amount_minor=${minor} method=${method}` +
        (method === "mobile_money" ? ` network=${network} phone=${maskPhone(phone)}` : ""),
    );
    try {
      const created = await call(
        "/v1/payment_intents",
        {
          method: "POST",
          headers: { "idempotency-key": reference },
          body: JSON.stringify({
            amount: minor,
            currency: "GHS",
            reference,
            method: method === "bank" ? "bank_transfer" : method,
            ...(method === "mobile_money" ? { network } : {}),
            customer: {
              ...(phone.trim() ? { phone: phone.trim() } : {}),
              ...(email.trim() ? { email: email.trim() } : {}),
            },
            description: "PrimeMarket Pay integration console test",
          }),
        },
        true,
      );
      if (created.status !== 201) return fail(created.body, "Could not create the payment.");
      const it = created.body as Intent;
      setIntent(it);
      step(
        `intent_created id=${it.id} status=${it.status} total=${ghs(it.amount)} merchant=${ghs(it.merchant_amount)}`,
      );

      if (method === "mobile_money") {
        setPhase("prompting");
        step("send_prompt POST /v1/checkout/{id}/momo");
        const prompt = await call(
          `/v1/checkout/${it.id}/momo?cs=${encodeURIComponent(it.client_secret)}`,
          {
            method: "POST",
            body: JSON.stringify({
              phone: phone.trim(),
              network,
              ...(email.trim() ? { email: email.trim() } : {}),
            }),
          },
        );
        if (prompt.status !== 201 && prompt.status !== 200) {
          return fail(prompt.body, "The prompt could not be sent.");
        }
        const next = prompt.body?.next_action?.type ?? "await_prompt";
        step(`prompt_answered status=${prompt.body?.status} next_action=${next}`);
        if (next === "submit_otp") {
          // First payment on this number: an SMS code is sent. The
          // integrator MUST collect it and validate — only then
          // does the PIN prompt land.
          setPhase("otp");
          setMessage("First payment on this number — enter the SMS code just sent. It is not your MoMo PIN.");
        } else {
          setOtpState((s) => (s === "handled" ? s : "not_needed"));
          setPhase("waiting_pin");
          setMessage(`Approve the ${ghs(it.amount)} prompt on your phone with your MoMo PIN.`);
        }
        poll(it);
      } else {
        setOtpState((s) => (s === "handled" ? s : "not_needed"));
        setPhase("hosted");
        step(`start_hosted POST /v1/checkout/{id}/paystack method=${method}`);
        const hosted = await call(
          `/v1/checkout/${it.id}/paystack?cs=${encodeURIComponent(it.client_secret)}`,
          { method: "POST", body: JSON.stringify({ method, email: email.trim() }) },
        );
        const url = hosted.body?.next_action?.url;
        if (!url) return fail(hosted.body, "Hosted checkout could not start.");
        step("hosted_redirect opening");
        setMessage("Opening secure hosted checkout in a new tab. This page keeps polling for confirmation.");
        window.open(url, "_blank", "noopener");
        poll(it);
      }
    } catch {
      fail(null, "Could not reach the live API. Nothing was charged from this screen.");
    }
  }

  async function submitOtp() {
    if (!intent || !otp.trim()) return;
    step("otp_submitted POST /v1/checkout/{id}/validate");
    try {
      const { status, body } = await call(
        `/v1/checkout/${intent.id}/validate?cs=${encodeURIComponent(intent.client_secret)}`,
        { method: "POST", body: JSON.stringify({ otp: otp.trim() }) },
      );
      setOtp("");
      if (status !== 200) {
        // Wrong code: show the provider message verbatim, keep
        // the box open for another try.
        const msg = body?.error?.message ?? "That code was not accepted.";
        setMessage(`${msg} Check the SMS and enter the code again.`);
        step(`otp_rejected code=${body?.error?.code ?? "otp_invalid"}`);
        return;
      }
      const next = body?.next_action?.type ?? "await_prompt";
      step(`otp_answered status=${body?.status} next_action=${next}`);
      if (next === "submit_otp") {
        setMessage("Another code was sent — enter the new SMS code.");
      } else {
        setOtpState("handled");
        setPhase("waiting_pin");
        setMessage(`Code accepted. Now approve the ${ghs(intent.amount)} prompt on your phone with your MoMo PIN.`);
      }
    } catch {
      setMessage("Could not reach the live API to submit the code. Try again.");
    }
  }

  function resetCollect() {
    stopPolling();
    setPhase(connected ? "key_ok" : "idle");
    setIntent(null);
    setMessage(null);
    setOtp("");
    step("reset");
  }

  /* --------------------------- Payment links --------------------------- */

  function publicLinkUrl(link: PaymentLink): string {
    const path = link.path ?? `/pay/${link.slug}`;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return `${origin}${path.startsWith("/") ? path : `/${path}`}`;
  }

  async function createLink() {
    const minor = parseCedis(linkAmount);
    if (!linkTitle.trim()) return setLinkError("Give the link a title — the customer sees it.");
    if (minor === null) return setLinkError("Enter an amount above GH₵0.");
    setLinkBusy(true);
    setLinkError(null);
    step(`create_payment_link amount_minor=${minor}`);
    try {
      const { status, body } = await call(
        "/v1/payment_links",
        { method: "POST", body: JSON.stringify({ title: linkTitle.trim(), amount_minor: minor }) },
        true,
      );
      if (status !== 201 && status !== 200) {
        setLinkError(errText(body, "Could not create the payment link."));
        step(`payment_link_failed code=${body?.error?.code ?? status}`);
        return;
      }
      const link = body as PaymentLink;
      setCreatedLink(link);
      step(`payment_link_created slug=${link.slug}`);
      void loadLinks();
    } catch {
      setLinkError("Could not reach the live API. The link was not created.");
    } finally {
      setLinkBusy(false);
    }
  }

  async function checkLinkStatus(link: PaymentLink) {
    setLinkStatus((s) => ({ ...s, [link.slug]: "Checking…" }));
    step(`check_payment_link slug=${link.slug}`);
    try {
      const { status, body } = await call(`/v1/payment_links/${encodeURIComponent(link.slug)}`);
      if (status !== 200) {
        setLinkStatus((s) => ({ ...s, [link.slug]: errText(body, "Status check failed.") }));
        return;
      }
      const active = body.is_active ?? link.is_active;
      const collected = body.collected_minor ?? link.collected_minor;
      const count = body.payments_count ?? link.payments_count;
      setLinkStatus((s) => ({
        ...s,
        [link.slug]:
          `${active === false ? "Inactive" : "Active"} · ${ghs(body.amount_minor ?? link.amount_minor)}` +
          (count != null ? ` · ${count} payment${count === 1 ? "" : "s"}` : "") +
          (collected != null ? ` · collected ${ghs(collected)}` : ""),
      }));
      void loadLinks();
    } catch {
      setLinkStatus((s) => ({ ...s, [link.slug]: "Could not reach the live API." }));
    }
  }

  /* ------------------------------ Webhooks ------------------------------ */

  async function registerWebhook() {
    if (!hookUrl.trim()) return setHookError("Enter the HTTPS URL that will receive events.");
    if (hookEvents.length === 0) return setHookError("Pick at least one event.");
    setHookBusy(true);
    setHookError(null);
    setNewSecret(null);
    step("register_webhook POST /v1/webhook_endpoints");
    try {
      const { status, body } = await call(
        "/v1/webhook_endpoints",
        { method: "POST", body: JSON.stringify({ url: hookUrl.trim(), events: hookEvents }) },
        true,
      );
      if (status !== 201 && status !== 200) {
        setHookError(errText(body, "Could not register the webhook."));
        step(`webhook_failed code=${body?.error?.code ?? status}`);
        return;
      }
      if (body.secret) setNewSecret(String(body.secret));
      step(`webhook_registered id=${body.id ?? "unknown"}`);
      void loadWebhooks();
    } catch {
      setHookError("Could not reach the live API. The webhook was not registered.");
    } finally {
      setHookBusy(false);
    }
  }

  /** Fully local: nothing typed here leaves the browser. */
  async function verifySignature() {
    const lines: string[] = [];
    const parts = Object.fromEntries(
      simHeader.split(",").map((p) => {
        const i = p.indexOf("=");
        return i === -1 ? [p.trim(), ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
      }),
    );
    const t = parts.t ?? "";
    const v1 = (parts.v1 ?? "").toLowerCase();
    if (!simPayload.trim()) lines.push("Paste the raw payload exactly as received — one changed space breaks the signature.");
    if (!t || !v1) lines.push("Signature header must look like: t=1735689600,v1=abc123…");
    if (!simSecret.trim()) lines.push("Paste the whsec_ signing secret for this endpoint.");
    if (lines.length > 0) {
      setSimVerdict({ ok: false, lines });
      return;
    }
    try {
      const expected = await hmacSha256Hex(simSecret.trim(), `${t}.${simPayload}`);
      const match = safeEqual(expected, v1);
      const ageSeconds = Math.floor(Date.now() / 1000) - Number(t);
      const fresh = Number.isFinite(ageSeconds) && Math.abs(ageSeconds) <= 300;
      lines.push(
        match
          ? "Signature matches — HMAC-SHA256 over t.rawBody checks out."
          : "Signature does NOT match. Check the secret, and that the payload is the raw body byte for byte (not re-serialised JSON).",
      );
      if (Number.isFinite(ageSeconds)) {
        lines.push(
          fresh
            ? `Timestamp is ${Math.abs(ageSeconds)}s ${ageSeconds >= 0 ? "old" : "in the future"} — inside the 5-minute window.`
            : `Timestamp is ${Math.abs(ageSeconds)}s ${ageSeconds >= 0 ? "old" : "in the future"} — outside the 5-minute window. Reject it as a possible replay.`,
        );
      } else {
        lines.push("Timestamp t= is not a number — reject the delivery.");
      }
      const ok = match && fresh;
      lines.push(ok ? "Verdict: accept this delivery." : "Verdict: reject this delivery.");
      setSimVerdict({ ok, lines });
      if (match) {
        setSimVerified(true);
        step("webhook_signature_verified local_simulator");
      } else {
        step("webhook_signature_rejected local_simulator");
      }
    } catch {
      setSimVerdict({ ok: false, lines: ["WebCrypto is not available in this browser context, so the signature could not be checked locally."] });
    }
  }

  /** Offline test data: sample event signed locally with a sample secret. */
  async function generateSample() {
    const rand = hex(crypto.getRandomValues(new Uint8Array(18)).buffer);
    const secret = `whsec_sample_${rand}`;
    const t = Math.floor(Date.now() / 1000);
    const payload = JSON.stringify(
      {
        id: `evt_sample_${rand.slice(0, 12)}`,
        type: "payment_intent.succeeded",
        created_at: new Date(t * 1000).toISOString(),
        data: {
          id: "pi_sample_123",
          reference: codeReference || "order-1234",
          status: "succeeded",
          amount: parseCedis(codeAmount) ?? 500,
          currency: "GHS",
        },
      },
      null,
      2,
    );
    const v1 = await hmacSha256Hex(secret, `${t}.${payload}`);
    setSimPayload(payload);
    setSimHeader(`t=${t},v1=${v1}`);
    setSimSecret(secret);
    setSimVerdict(null);
    step("webhook_sample_generated local_only");
  }

  /* ------------------------------- Payout ------------------------------- */

  async function requestPayout() {
    const minor = parseCedis(payAmount);
    if (minor === null) return setPayoutError("Enter an amount above GH₵0.");
    if (!payAccount.trim()) return setPayoutError("Enter the MoMo account number to pay out to.");
    if (!payName.trim()) return setPayoutError("Enter the account name on that MoMo number.");
    setPayoutBusy(true);
    setPayoutError(null);
    setPayoutNote(null);
    step(`request_payout amount_minor=${minor} network=${payNetwork} account=${maskPhone(payAccount)}`);
    try {
      const { status, body } = await call(
        "/v1/payout_requests",
        {
          method: "POST",
          body: JSON.stringify({
            amount_minor: minor,
            account: payAccount.trim(),
            account_name: payName.trim(),
            network: payNetwork,
          }),
        },
        true,
      );
      if (status !== 201 && status !== 200) {
        setPayoutError(errText(body, "Could not create the payout request."));
        step(`payout_failed code=${body?.error?.code ?? status}`);
        return;
      }
      setPayoutRequested(true);
      setPayoutNote(
        body.message ??
          `Request received — ${ghs(body.amount_minor ?? minor)}, status ${body.status ?? "awaiting_authorization"}. ` +
            `Eligible ${fmtDate(body.eligible_at)}. An admin authorizes it before any money moves; nothing was sent from here.`,
      );
      step(`payout_requested id=${body.id ?? "unknown"} status=${body.status ?? "awaiting_authorization"}`);
      void loadPayouts();
      void refreshAccount();
    } catch {
      setPayoutError("Could not reach the live API. No payout request was created.");
    } finally {
      setPayoutBusy(false);
    }
  }

  /* ----------------------------- Derived ----------------------------- */

  const deliverySeen = deliveries.some((d) => d.delivered_at);
  const checklist: { label: string; done: boolean; hint: string }[] = [
    { label: "Connected with merchant key", done: connected, hint: "Test connection in section 1" },
    { label: "Payment intent created", done: intent !== null, hint: "Run a collect test in section 2" },
    {
      label: otpState === "handled" ? "SMS OTP handled" : "SMS OTP handled (or not needed)",
      done: otpState !== "unknown",
      hint: "First payment on a number asks for the SMS code",
    },
    { label: "Prompt approved — payment succeeded", done: phase === "succeeded", hint: "Approve the PIN prompt on the phone" },
    { label: "Payment link created", done: createdLink !== null, hint: "Create one in section 3" },
    {
      label: "Webhook verified",
      done: simVerified || deliverySeen,
      hint: "Verify a signature in the simulator, or see a delivered webhook",
    },
    {
      label: "Payout viewed or requested",
      done: payoutViewed || payoutRequested,
      hint: "Open section 6 — next-day rule, admin authorizes",
    },
  ];
  const doneCount = checklist.filter((c) => c.done).length;

  const snippet = useMemo(() => {
    if (codeTab === "webhook") return webhookSnippet();
    return collectSnippet(
      parseCedis(codeAmount) ?? 500,
      codeReference.trim() || "order-1234",
      codePhone.trim() || "0244123456",
      codeNetwork,
    );
  }, [codeTab, codeAmount, codeReference, codePhone, codeNetwork]);

  const payout = account?.payout ?? null;
  const balances = account?.balances ?? null;

  /* ------------------------------- Render ------------------------------- */

  return (
    <main className="min-h-dvh bg-white">
      {/* Header */}
      <div className="bg-[#052E22] text-white">
        <div className="mx-auto w-full max-w-6xl px-4 pb-8 pt-10 sm:px-6 sm:pt-14">
          <p className="text-[0.78rem] font-bold uppercase tracking-[0.16em] text-[#f0a49d]">
            PrimeMarket Pay · Integration console
          </p>
          <h1 className="mt-2 max-w-2xl text-[1.9rem] font-extrabold leading-[1.12] sm:text-[2.6rem]">
            Test the whole integration live
          </h1>
          <p className="mt-3 max-w-2xl text-[0.97rem] leading-relaxed text-[#cfe6da]">
            Connect your merchant key, collect a real payment, create a payment link,
            register and verify webhooks, copy working code, and see how payouts run —
            the documented contract, end to end, against the live API. Your key stays in
            this tab&apos;s memory only: never stored, never logged.
          </p>
          <div className="mt-6 flex flex-wrap gap-2.5">
            <Link
              href="/docs/integration"
              className="inline-flex h-11 items-center rounded-full bg-[#D92D20] px-5 text-[0.9rem] font-bold text-white transition hover:bg-[#b42318] active:scale-[0.98]"
            >
              API integration guide
            </Link>
            <a
              href="/primemarket-pay-integration-guide.pdf"
              download
              className="inline-flex h-11 items-center rounded-full border border-white/35 px-5 text-[0.9rem] font-bold text-white transition hover:border-white active:scale-[0.98]"
            >
              Guide (PDF)
            </a>
            <a
              href="/primemarket-pay-integration-guide.md"
              download
              className="inline-flex h-11 items-center rounded-full border border-white/35 px-5 text-[0.9rem] font-bold text-white transition hover:border-white active:scale-[0.98]"
            >
              Guide (Markdown)
            </a>
            <a
              href="/docs/primemarketpay-postman-collection.json"
              download
              className="inline-flex h-11 items-center rounded-full border border-white/35 px-5 text-[0.9rem] font-bold text-white transition hover:border-white active:scale-[0.98]"
            >
              Postman collection
            </a>
          </div>
          <p className="mt-5 text-[0.82rem] text-[#9fc4ae]">
            Live API <span className="font-mono text-[#cfe6da]">{API_BASE}</span>
            {connected && (
              <>
                {" "}· Connected as{" "}
                <span className="font-semibold text-white">
                  {account.merchant_name ?? account.merchant_id}
                </span>{" "}
                ({account.mode} mode)
              </>
            )}
          </p>
        </div>
      </div>

      {/* Sticky section nav */}
      <nav
        aria-label="Console sections"
        className="sticky top-0 z-20 border-b border-[#dce5df] bg-white"
      >
        <div className="mx-auto flex w-full max-w-6xl gap-2 overflow-x-auto px-4 py-3 sm:px-6 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {NAV.map(([id, label]) => (
            <a
              key={id}
              href={`#${id}`}
              className="shrink-0 rounded-full border border-[#dce5df] px-4 py-2 text-[0.85rem] font-semibold text-[#052E22] transition hover:border-[#0A7C42] hover:text-[#0A7C42]"
            >
              {label}
              {id === "checklist" && (
                <span className="ml-1.5 rounded-full bg-[#eef6f1] px-2 py-0.5 text-[0.75rem] font-bold text-[#0A7C42]">
                  {doneCount}/{checklist.length}
                </span>
              )}
            </a>
          ))}
        </div>
      </nav>

      <div className="mx-auto w-full max-w-6xl px-4 sm:px-6">
        {/* ------------------------- 1 · Connect ------------------------- */}
        <Section
          id="connect"
          step="Step 1"
          title="Connect your merchant key"
          intro="From Dashboard → Developers. The key is held in this tab's memory only — refresh the page or press Clear key and it is gone."
        >
          <div className="flex flex-col gap-2.5 sm:flex-row">
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void testKey();
              }}
              placeholder="sk_live_… (from Dashboard → Developers)"
              aria-label="Merchant API key"
              className={`${inputCls} flex-1 font-mono text-[0.88rem]`}
            />
            <button type="button" onClick={() => void testKey()} disabled={busy || !apiKey.trim()} className={btnGreen}>
              {phase === "testing_key" ? "Testing…" : connected ? "Re-test connection" : "Test connection"}
            </button>
            {apiKey && (
              <button type="button" onClick={clearAll} className={`${btnGhost} h-12 px-5 text-[0.95rem]`}>
                Clear key
              </button>
            )}
          </div>
          <ErrorNote text={connectError} />
          {connected && (
            <div className="mt-5">
              <p className="flex items-center gap-2 text-[0.92rem] font-semibold text-[#052E22]">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#0A7C42] text-white">
                  <IconCheck className="h-3.5 w-3.5" />
                </span>
                Key accepted — {account.merchant_name ? `${account.merchant_name} · ` : ""}
                merchant <span className="font-mono text-[0.85rem]">{account.merchant_id}</span>, {account.mode} mode.
              </p>
              {balances || payout ? (
                <div className="mt-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                  <Stat label="Payable balance" value={ghs(balances?.payable_minor)} sub="Collected, before payout move" />
                  <Stat label="Payout balance" value={ghs(balances?.payout_minor)} sub="Moved to payout account" />
                  <Stat label="Available to pay out" value={ghs(payout?.available_minor)} sub="Eligible now" />
                  <Stat
                    label="Opens tomorrow"
                    value={ghs(payout?.pending_opens_tomorrow_minor)}
                    sub={payout?.opens_at ? `Opens ${fmtDate(payout.opens_at)}` : "Today's collections"}
                  />
                </div>
              ) : (
                <p className="mt-3 text-[0.88rem] text-[#4b5563]">
                  Balances are not returned by this API version yet — the rest of the console still works.
                </p>
              )}
            </div>
          )}
        </Section>

        {/* ------------------------- 2 · Collect ------------------------- */}
        <Section
          id="collect"
          step="Step 2"
          title="Collect a test payment"
          intro="Intent, then a direct MoMo prompt on the customer's phone — no checkout page. First payment on a number asks for an SMS code before the PIN prompt. Card and bank open hosted checkout instead."
        >
          {!connected ? (
            <NeedKey what="collecting a payment" />
          ) : (
            <div className="grid gap-8 lg:grid-cols-2">
              <div>
                <div className="grid grid-cols-3 gap-2" role="tablist" aria-label="Payment method">
                  {(
                    [
                      ["mobile_money", "MoMo"],
                      ["card", "Card"],
                      ["bank", "Bank"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={method === value}
                      onClick={() => setMethod(value)}
                      className={`h-11 rounded-xl text-[0.9rem] font-semibold transition active:scale-[0.98] ${
                        method === value
                          ? "bg-[#D92D20] text-white"
                          : "border border-[#dce5df] bg-white text-[#374151] hover:border-[#052E22]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="pv-amount" className={labelCls}>Amount (GH₵)</label>
                    <input
                      id="pv-amount"
                      inputMode="decimal"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      className={inputCls}
                    />
                  </div>
                  {method === "mobile_money" ? (
                    <>
                      <div>
                        <label htmlFor="pv-network" className={labelCls}>Network</label>
                        <select
                          id="pv-network"
                          value={network}
                          onChange={(e) => setNetwork(e.target.value)}
                          className={inputCls}
                        >
                          <option value="MTN">MTN MoMo</option>
                          <option value="TELECEL">Telecel Cash</option>
                          <option value="AIRTELTIGO">AT Money</option>
                        </select>
                      </div>
                      <div className="sm:col-span-2">
                        <label htmlFor="pv-phone" className={labelCls}>MoMo number</label>
                        <input
                          id="pv-phone"
                          inputMode="tel"
                          autoComplete="tel"
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                          placeholder="0244 123 456"
                          className={inputCls}
                        />
                      </div>
                    </>
                  ) : (
                    <div>
                      <label htmlFor="pv-email" className={labelCls}>Customer email</label>
                      <input
                        id="pv-email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="customer@gmail.com"
                        className={inputCls}
                      />
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => void pay()}
                  disabled={busy || phase === "otp" || phase === "waiting_pin" || phase === "hosted"}
                  className={`${btnRed} mt-5 w-full text-[1rem]`}
                >
                  {phase === "creating"
                    ? "Creating payment…"
                    : phase === "prompting"
                      ? "Sending prompt…"
                      : method === "mobile_money"
                        ? `Pay GH₵${Number(amount || 0).toFixed(2)} — send prompt`
                        : `Pay GH₵${Number(amount || 0).toFixed(2)} — open hosted checkout`}
                </button>
                <p className="mt-2 text-center text-[0.82rem] text-[#7a8a80]">
                  The customer fee is added on top at your merchant&apos;s rate (platform
                  default 3%) — the prompt total is shown before you approve, and the
                  merchant is credited the amount asked for in full. Nothing is charged
                  until the PIN is approved.
                </p>

                {phase === "otp" && (
                  <div className="mt-5 rounded-2xl border-2 border-[#0A7C42] bg-[#eef6f1] p-4">
                    <h3 className="font-bold text-[#052E22]">Enter the SMS code</h3>
                    <p className="mt-1 text-[0.88rem] text-[#374151]">
                      First payment on this number, so a code was sent by SMS. Enter it
                      here — it is <strong>not</strong> your MoMo PIN. The PIN prompt lands
                      after the code is accepted.
                    </p>
                    <div className="mt-3 flex gap-2.5">
                      <input
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        value={otp}
                        onChange={(e) => setOtp(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void submitOtp();
                        }}
                        placeholder="SMS code"
                        aria-label="SMS OTP code"
                        className={`${inputCls} min-w-0 flex-1 text-center font-mono text-[1.05rem] tracking-[0.2em]`}
                      />
                      <button
                        type="button"
                        onClick={() => void submitOtp()}
                        disabled={!otp.trim()}
                        className="inline-flex h-12 shrink-0 items-center rounded-xl bg-[#0A7C42] px-5 font-bold text-white transition active:scale-[0.98] disabled:opacity-40"
                      >
                        Submit code
                      </button>
                    </div>
                  </div>
                )}

                {(phase === "waiting_pin" || phase === "hosted") && (
                  <p className="mt-5 rounded-xl bg-[#fff7e8] px-4 py-3 text-[0.92rem] font-medium text-[#7a4b00]">
                    Waiting for confirmation — polling every 5 seconds. Do not pay again.
                  </p>
                )}

                {message && phase !== "otp" && (
                  <p
                    className={`mt-5 rounded-xl px-4 py-3 text-[0.92rem] font-medium ${
                      phase === "succeeded"
                        ? "bg-[#eef6f1] text-[#052E22]"
                        : phase === "failed"
                          ? "bg-[#fdeceb] text-[#8c1d12]"
                          : "bg-[#f4f8f5] text-[#374151]"
                    }`}
                    role="status"
                  >
                    {message}
                  </p>
                )}
                {message && phase === "otp" && (
                  <p className="mt-3 text-[0.88rem] font-medium text-[#8c1d12]" role="status">{message}</p>
                )}

                {intent && (phase === "succeeded" || phase === "failed") && (
                  <div className="mt-4 rounded-xl bg-[#f4f8f5] px-4 py-3 text-[0.88rem] text-[#374151]">
                    <p className="break-all">
                      Reference <span className="font-mono">{intent.reference}</span>
                    </p>
                    <p className="mt-1">
                      Customer total {ghs(intent.amount)} · Merchant amount {ghs(intent.merchant_amount)}
                      {intent.fee_charged_to_customer != null
                        ? ` · Customer fee ${ghs(intent.fee_charged_to_customer)}`
                        : ""}
                    </p>
                    <button type="button" onClick={resetCollect} className={`${btnGreen} mt-3 h-11`}>
                      New test payment
                    </button>
                  </div>
                )}
              </div>

              {/* Step log */}
              <div className="rounded-2xl bg-[#052E22] p-5 text-white" aria-label="Step log">
                <h3 className="text-[0.95rem] font-bold">Step log</h3>
                <p className="mt-1 text-[0.8rem] text-[#9fc4ae]">
                  Every call this console makes. Phone masked; key and OTP never logged.
                </p>
                <div className="mt-3 max-h-80 overflow-y-auto font-mono text-[0.76rem] leading-relaxed text-[#bfe3cf]">
                  {log.length === 0 ? (
                    <p className="text-[#7fae93]">[PM-CONSOLE] ready — connect, then pay</p>
                  ) : (
                    log.map((line, i) => (
                      <p key={i} className="break-all">{line}</p>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </Section>

        {/* ----------------------- 3 · Payment link ----------------------- */}
        <Section
          id="link"
          step="Step 3"
          title="Create a payment link"
          intro="A shareable /pay page for one fixed amount — send it on WhatsApp, print it, put it anywhere. Customers pay by MoMo prompt on that page."
        >
          {!connected ? (
            <NeedKey what="creating a payment link" />
          ) : (
            <div className="grid gap-8 lg:grid-cols-2">
              <div>
                <div className="grid gap-4 sm:grid-cols-[1fr_9rem]">
                  <div>
                    <label htmlFor="pl-title" className={labelCls}>Title (customer sees this)</label>
                    <input
                      id="pl-title"
                      value={linkTitle}
                      onChange={(e) => setLinkTitle(e.target.value)}
                      placeholder="e.g. Ankara dress — size M"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label htmlFor="pl-amount" className={labelCls}>Amount (GH₵)</label>
                    <input
                      id="pl-amount"
                      inputMode="decimal"
                      value={linkAmount}
                      onChange={(e) => setLinkAmount(e.target.value)}
                      className={inputCls}
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void createLink()}
                  disabled={linkBusy}
                  className={`${btnRed} mt-4 w-full sm:w-auto`}
                >
                  {linkBusy ? "Creating…" : "Create payment link"}
                </button>
                <ErrorNote text={linkError} />
                {createdLink && (
                  <div className="mt-4 rounded-xl bg-[#eef6f1] px-4 py-3.5">
                    <p className="text-[0.85rem] font-semibold text-[#052E22]">
                      {createdLink.title} · {ghs(createdLink.amount_minor)}
                    </p>
                    <p className="mt-1 break-all font-mono text-[0.82rem] text-[#0A7C42]">
                      {publicLinkUrl(createdLink)}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <CopyButton text={publicLinkUrl(createdLink)} label="Copy link" />
                      <a
                        href={publicLinkUrl(createdLink)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={btnGhost}
                      >
                        Open link
                      </a>
                    </div>
                  </div>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-[0.95rem] font-bold text-[#052E22]">Your links</h3>
                  <button type="button" onClick={() => void loadLinks()} className={btnGhost}>
                    Refresh
                  </button>
                </div>
                {links.length === 0 ? (
                  <p className="mt-3 text-[0.9rem] text-[#4b5563]">
                    No payment links yet — create your first one on the left.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-[#eef2ef]">
                    {links.map((link) => (
                      <li key={link.id} className="py-3.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                          <p className="min-w-0 break-words font-semibold text-[#0C1210]">{link.title}</p>
                          <p className="font-bold text-[#052E22]">{ghs(link.amount_minor)}</p>
                        </div>
                        <p className="mt-0.5 break-all font-mono text-[0.78rem] text-[#7a8a80]">
                          {publicLinkUrl(link)}
                        </p>
                        <p className="mt-1 text-[0.83rem] text-[#4b5563]">
                          {link.is_active === false ? "Inactive" : "Active"}
                          {link.payments_count != null
                            ? ` · ${link.payments_count} payment${link.payments_count === 1 ? "" : "s"}`
                            : ""}
                          {link.collected_minor != null ? ` · collected ${ghs(link.collected_minor)}` : ""}
                        </p>
                        {linkStatus[link.slug] && (
                          <p className="mt-1 text-[0.83rem] font-medium text-[#0A7C42]" role="status">
                            {linkStatus[link.slug]}
                          </p>
                        )}
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          <CopyButton text={publicLinkUrl(link)} label="Copy" />
                          <a
                            href={publicLinkUrl(link)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={btnGhost}
                          >
                            Open
                          </a>
                          <button type="button" onClick={() => void checkLinkStatus(link)} className={btnGhost}>
                            Check status
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </Section>

        {/* ------------------------- 4 · Webhooks ------------------------- */}
        <Section
          id="webhooks"
          step="Step 4"
          title="Webhooks — register, then verify"
          intro="The webhook is the real payment signal; polling is only the fallback. Register your HTTPS endpoint, store the signing secret it returns once, and verify every delivery before fulfilling."
        >
          <div className="grid gap-8 lg:grid-cols-2">
            <div>
              {!connected ? (
                <NeedKey what="registering a webhook" />
              ) : (
                <>
                  <label htmlFor="wh-url" className={labelCls}>Endpoint URL (HTTPS)</label>
                  <input
                    id="wh-url"
                    type="url"
                    inputMode="url"
                    value={hookUrl}
                    onChange={(e) => setHookUrl(e.target.value)}
                    placeholder="https://your-server.com/webhooks/primemarketpay"
                    className={`${inputCls} font-mono text-[0.85rem]`}
                  />
                  <div className="mt-3 flex flex-wrap gap-2">
                    {WEBHOOK_EVENTS.map((ev) => {
                      const on = hookEvents.includes(ev);
                      return (
                        <button
                          key={ev}
                          type="button"
                          aria-pressed={on}
                          onClick={() =>
                            setHookEvents((prev) =>
                              on ? prev.filter((e) => e !== ev) : [...prev, ev],
                            )
                          }
                          className={`rounded-full px-3.5 py-2 font-mono text-[0.78rem] font-semibold transition active:scale-[0.98] ${
                            on
                              ? "bg-[#052E22] text-white"
                              : "border border-[#dce5df] bg-white text-[#4b5563]"
                          }`}
                        >
                          {ev}
                        </button>
                      );
                    })}
                  </div>
                  <button
                    type="button"
                    onClick={() => void registerWebhook()}
                    disabled={hookBusy}
                    className={`${btnGreen} mt-4 w-full sm:w-auto`}
                  >
                    {hookBusy ? "Registering…" : "Register webhook"}
                  </button>
                  <ErrorNote text={hookError} />
                  {newSecret && (
                    <div className="mt-4 rounded-xl border-2 border-[#D92D20] bg-[#fff7f6] px-4 py-3.5">
                      <p className="text-[0.9rem] font-bold text-[#8c1d12]">
                        Signing secret — shown once. Copy it now.
                      </p>
                      <p className="mt-1 text-[0.85rem] text-[#4b5563]">
                        Store it in your server environment as{" "}
                        <span className="font-mono">PRIMEMARKETPAY_WEBHOOK_SECRET</span>. It
                        cannot be shown again; if you lose it, register a new endpoint.
                      </p>
                      <p className="mt-2 break-all rounded-lg bg-white px-3 py-2.5 font-mono text-[0.82rem] text-[#0C1210]">
                        {newSecret}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <CopyButton text={newSecret} label="Copy secret" />
                        <button
                          type="button"
                          className={btnGhost}
                          onClick={() => {
                            setSimSecret(newSecret);
                            setNewSecret(null);
                          }}
                        >
                          Use in simulator, then hide
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="mt-7 flex items-center justify-between gap-3">
                    <h3 className="text-[0.95rem] font-bold text-[#052E22]">Registered endpoints</h3>
                    <button type="button" onClick={() => void loadWebhooks()} className={btnGhost}>
                      Refresh
                    </button>
                  </div>
                  {endpoints.length === 0 ? (
                    <p className="mt-2 text-[0.9rem] text-[#4b5563]">None registered yet.</p>
                  ) : (
                    <ul className="mt-1 divide-y divide-[#eef2ef]">
                      {endpoints.map((ep) => (
                        <li key={ep.id} className="py-3">
                          <p className="break-all font-mono text-[0.82rem] font-semibold text-[#0C1210]">{ep.url}</p>
                          <p className="mt-0.5 text-[0.83rem] text-[#4b5563]">
                            {ep.active === false ? "Inactive" : "Active"}
                            {ep.events?.length ? ` · ${ep.events.join(", ")}` : ""}
                            {ep.secret_last_four ? ` · secret …${ep.secret_last_four}` : ""}
                            {ep.created_at ? ` · ${fmtDate(ep.created_at)}` : ""}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}

                  <h3 className="mt-6 text-[0.95rem] font-bold text-[#052E22]">Recent deliveries</h3>
                  {deliveries.length === 0 ? (
                    <p className="mt-2 text-[0.9rem] text-[#4b5563]">
                      No deliveries yet — they appear here after a payment succeeds or fails.
                    </p>
                  ) : (
                    <ul className="mt-1 divide-y divide-[#eef2ef]">
                      {deliveries.slice(0, 10).map((d) => (
                        <li key={d.id} className="py-3">
                          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <p className="font-mono text-[0.82rem] font-semibold text-[#0C1210]">
                              {d.event_type ?? "event"}
                            </p>
                            <p
                              className={`text-[0.82rem] font-bold ${
                                d.delivered_at
                                  ? "text-[#0A7C42]"
                                  : d.dead_at
                                    ? "text-[#D92D20]"
                                    : "text-[#7a4b00]"
                              }`}
                            >
                              {d.delivered_at
                                ? `Delivered${d.last_status ? ` · HTTP ${d.last_status}` : ""}`
                                : d.dead_at
                                  ? "Gave up"
                                  : "Retrying"}
                            </p>
                          </div>
                          <p className="mt-0.5 break-all text-[0.83rem] text-[#4b5563]">
                            {d.url ?? ""}
                            {d.attempts != null ? ` · ${d.attempts} attempt${d.attempts === 1 ? "" : "s"}` : ""}
                            {d.created_at ? ` · ${fmtDate(d.created_at)}` : ""}
                            {!d.delivered_at && d.last_status ? ` · last HTTP ${d.last_status}` : ""}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>

            {/* Signature simulator */}
            <div>
              <h3 className="text-[0.95rem] font-bold text-[#052E22]">Signature simulator</h3>
              <p className="mt-1.5 text-[0.88rem] leading-relaxed text-[#4b5563]">
                Runs fully in your browser — nothing you paste here is sent anywhere.
                Paste a delivery&apos;s raw payload, its{" "}
                <span className="font-mono text-[0.82rem]">x-primemarketpay-signature</span>{" "}
                header and your secret. No delivery yet? Generate a signed sample and
                verify it offline.
              </p>
              <button
                type="button"
                onClick={() => void generateSample()}
                className={`${btnGhost} mt-3`}
              >
                Generate sample event + secret
              </button>
              <div className="mt-4">
                <label htmlFor="sim-payload" className={labelCls}>Raw payload (exact bytes received)</label>
                <textarea
                  id="sim-payload"
                  value={simPayload}
                  onChange={(e) => setSimPayload(e.target.value)}
                  rows={7}
                  spellCheck={false}
                  placeholder={'{"id":"evt_…","type":"payment_intent.succeeded",…}'}
                  className="w-full rounded-xl border border-[#dce5df] bg-white px-3.5 py-3 font-mono text-[0.8rem] leading-relaxed text-[#0C1210] outline-none transition focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10"
                />
              </div>
              <div className="mt-3">
                <label htmlFor="sim-header" className={labelCls}>
                  Signature header <span className="font-mono font-medium">t=…,v1=…</span>
                </label>
                <input
                  id="sim-header"
                  value={simHeader}
                  onChange={(e) => setSimHeader(e.target.value)}
                  spellCheck={false}
                  placeholder="t=1735689600,v1=abc123…"
                  className={`${inputCls} font-mono text-[0.82rem]`}
                />
              </div>
              <div className="mt-3">
                <label htmlFor="sim-secret" className={labelCls}>Signing secret</label>
                <input
                  id="sim-secret"
                  type="password"
                  autoComplete="off"
                  value={simSecret}
                  onChange={(e) => setSimSecret(e.target.value)}
                  placeholder="whsec_…"
                  className={`${inputCls} font-mono text-[0.85rem]`}
                />
              </div>
              <button
                type="button"
                onClick={() => void verifySignature()}
                className={`${btnGreen} mt-4 w-full sm:w-auto`}
              >
                Verify signature locally
              </button>
              {simVerdict && (
                <div
                  className={`mt-4 rounded-xl px-4 py-3.5 ${
                    simVerdict.ok ? "bg-[#eef6f1]" : "bg-[#fdeceb]"
                  }`}
                  role="status"
                >
                  <p
                    className={`flex items-center gap-2 text-[0.95rem] font-bold ${
                      simVerdict.ok ? "text-[#052E22]" : "text-[#8c1d12]"
                    }`}
                  >
                    {simVerdict.ok && (
                      <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#0A7C42] text-white">
                        <IconCheck className="h-3.5 w-3.5" />
                      </span>
                    )}
                    {simVerdict.ok ? "Valid signature" : "Not valid"}
                  </p>
                  <ul className="mt-2 space-y-1.5 text-[0.87rem] leading-relaxed text-[#374151]">
                    {simVerdict.lines.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
              <ol className="mt-5 list-decimal space-y-1.5 pl-5 text-[0.87rem] leading-relaxed text-[#4b5563]">
                <li>Read the raw body before any JSON parsing.</li>
                <li>Compute HMAC-SHA256 over <span className="font-mono text-[0.82rem]">t + &quot;.&quot; + rawBody</span> with your secret.</li>
                <li>Compare with <span className="font-mono text-[0.82rem]">v1</span> in constant time; reject timestamps older than 5 minutes.</li>
                <li>Return 200 fast, dedupe on <span className="font-mono text-[0.82rem]">event.id</span> + <span className="font-mono text-[0.82rem]">event.type</span> — duplicates are normal.</li>
              </ol>
            </div>
          </div>
        </Section>

        {/* -------------------------- 5 · Code -------------------------- */}
        <Section
          id="code"
          step="Step 5"
          title="Copy the code"
          intro="Node snippets filled with your test values. The key is always a process.env placeholder — your real key is never written into generated code."
        >
          <div className="grid gap-8 lg:grid-cols-[20rem_1fr]">
            <div>
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-1">
                <div>
                  <label htmlFor="cg-amount" className={labelCls}>Amount (GH₵)</label>
                  <input
                    id="cg-amount"
                    inputMode="decimal"
                    value={codeAmount}
                    onChange={(e) => setCodeAmount(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="cg-reference" className={labelCls}>Reference</label>
                  <input
                    id="cg-reference"
                    value={codeReference}
                    onChange={(e) => setCodeReference(e.target.value)}
                    className={`${inputCls} font-mono text-[0.88rem]`}
                  />
                </div>
                <div>
                  <label htmlFor="cg-phone" className={labelCls}>Customer MoMo number</label>
                  <input
                    id="cg-phone"
                    inputMode="tel"
                    value={codePhone}
                    onChange={(e) => setCodePhone(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label htmlFor="cg-network" className={labelCls}>Network</label>
                  <select
                    id="cg-network"
                    value={codeNetwork}
                    onChange={(e) => setCodeNetwork(e.target.value)}
                    className={inputCls}
                  >
                    <option value="MTN">MTN MoMo</option>
                    <option value="TELECEL">Telecel Cash</option>
                    <option value="AIRTELTIGO">AT Money</option>
                  </select>
                </div>
              </div>
              <p className="mt-4 text-[0.85rem] leading-relaxed text-[#4b5563]">
                Set <span className="font-mono text-[0.8rem]">PRIMEMARKETPAY_API_KEY</span> and{" "}
                <span className="font-mono text-[0.8rem]">PRIMEMARKETPAY_WEBHOOK_SECRET</span>{" "}
                in your server environment. Run this on your server only — never in a
                browser or mobile app.
              </p>
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex gap-2" role="tablist" aria-label="Snippet">
                  {(
                    [
                      ["collect", "Collect (intent + prompt)"],
                      ["webhook", "Webhook handler"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={codeTab === value}
                      onClick={() => setCodeTab(value)}
                      className={`h-11 rounded-xl px-4 text-[0.88rem] font-semibold transition active:scale-[0.98] ${
                        codeTab === value
                          ? "bg-[#D92D20] text-white"
                          : "border border-[#dce5df] bg-white text-[#374151] hover:border-[#052E22]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <CopyButton text={snippet} label="Copy code" />
              </div>
              <pre className="mt-3 max-h-[32rem] overflow-auto rounded-2xl bg-[#052E22] p-4 font-mono text-[0.76rem] leading-relaxed text-[#d7ecdf] sm:p-5">
                {snippet}
              </pre>
            </div>
          </div>
        </Section>

        {/* ------------------------- 6 · Payout ------------------------- */}
        <Section
          id="payout"
          step="Step 6"
          title="Payout"
          intro="Money collected today opens tomorrow (Africa/Accra). A request can be created ahead, but an admin authorizes every payout before any transfer sends — nothing moves from this page."
          sectionRef={payoutSectionRef}
        >
          {!connected ? (
            <NeedKey what="seeing payout figures" />
          ) : (
            <div className="grid gap-8 lg:grid-cols-2">
              <div>
                {payout ? (
                  <>
                    <div className="grid grid-cols-2 gap-2.5">
                      <Stat label="Available now" value={ghs(payout.available_minor)} sub="Eligible to request" />
                      <Stat
                        label="Opens tomorrow"
                        value={ghs(payout.pending_opens_tomorrow_minor)}
                        sub={payout.opens_at ? `Opens ${fmtDate(payout.opens_at)}` : "Today's collections"}
                      />
                      <Stat
                        label="Awaiting authorization"
                        value={ghs(payout.awaiting_authorization_minor)}
                        sub="Requested, admin to approve"
                      />
                      <Stat label="Processing" value={ghs(payout.processing_minor)} sub="Authorized, sending" />
                    </div>
                    {payout.rule && (
                      <p className="mt-3 text-[0.87rem] leading-relaxed text-[#4b5563]">{payout.rule}</p>
                    )}
                  </>
                ) : (
                  <p className="rounded-xl bg-[#f4f8f5] px-4 py-3 text-[0.9rem] font-medium text-[#4b5563]">
                    Payout figures are not returned by this API version yet. The request
                    form below still talks to the live API — any error comes back verbatim.
                  </p>
                )}

                <h3 className="mt-7 text-[0.95rem] font-bold text-[#052E22]">Request a payout</h3>
                <div className="mt-3 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="po-amount" className={labelCls}>Amount (GH₵)</label>
                    <input
                      id="po-amount"
                      inputMode="decimal"
                      value={payAmount}
                      onChange={(e) => setPayAmount(e.target.value)}
                      placeholder="50.00"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label htmlFor="po-network" className={labelCls}>Network</label>
                    <select
                      id="po-network"
                      value={payNetwork}
                      onChange={(e) => setPayNetwork(e.target.value)}
                      className={inputCls}
                    >
                      <option value="MTN">MTN MoMo</option>
                      <option value="TELECEL">Telecel Cash</option>
                      <option value="AIRTELTIGO">AT Money</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="po-account" className={labelCls}>MoMo account number</label>
                    <input
                      id="po-account"
                      inputMode="tel"
                      value={payAccount}
                      onChange={(e) => setPayAccount(e.target.value)}
                      placeholder="0244 123 456"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label htmlFor="po-name" className={labelCls}>Account name</label>
                    <input
                      id="po-name"
                      value={payName}
                      onChange={(e) => setPayName(e.target.value)}
                      placeholder="Name on the MoMo account"
                      className={inputCls}
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void requestPayout()}
                  disabled={payoutBusy}
                  className={`${btnRed} mt-4 w-full sm:w-auto`}
                >
                  {payoutBusy ? "Sending request…" : "Request payout"}
                </button>
                <p className="mt-2 text-[0.83rem] text-[#7a8a80]">
                  This creates a request only. It becomes eligible next day and an admin
                  authorizes it before any money moves.
                </p>
                <ErrorNote text={payoutError} />
                {payoutNote && (
                  <p className="mt-3 rounded-xl bg-[#eef6f1] px-4 py-3 text-[0.9rem] font-medium text-[#052E22]" role="status">
                    {payoutNote}
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-[0.95rem] font-bold text-[#052E22]">Your payout requests</h3>
                  <button
                    type="button"
                    onClick={() => {
                      void loadPayouts();
                      void refreshAccount();
                    }}
                    className={btnGhost}
                  >
                    Refresh
                  </button>
                </div>
                {payouts.length === 0 ? (
                  <p className="mt-3 text-[0.9rem] text-[#4b5563]">
                    No payout requests yet. When you request one it shows here as awaiting
                    authorization until an admin approves it on or after its eligible date.
                  </p>
                ) : (
                  <ul className="mt-1 divide-y divide-[#eef2ef]">
                    {payouts.map((p) => (
                      <li key={p.id} className="py-3.5">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                          <p className="font-bold text-[#052E22]">{ghs(p.amount_minor)}</p>
                          <p className="rounded-full bg-[#f4f8f5] px-2.5 py-1 text-[0.76rem] font-bold text-[#374151]">
                            {p.status.replace(/_/g, " ")}
                          </p>
                        </div>
                        <p className="mt-1 text-[0.83rem] text-[#4b5563]">
                          {p.account_name ? `${p.account_name} · ` : ""}
                          {p.account ? `${maskPhone(p.account)} · ` : ""}
                          {p.network ? `${p.network} · ` : ""}
                          {p.requested_at ? `requested ${fmtDate(p.requested_at)} · ` : ""}
                          eligible {fmtDate(p.eligible_at)}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </Section>

        {/* ------------------------ 7 · Checklist ------------------------ */}
        <Section
          id="checklist"
          step="Step 7"
          title="Go-live checklist"
          intro="Ticks come from real results in this session — nothing is pre-ticked. Work top to bottom and this fills itself in."
        >
          <div className="grid gap-8 lg:grid-cols-2">
            <ul className="divide-y divide-[#eef2ef]">
              {checklist.map((item) => (
                <li key={item.label} className="flex items-start gap-3 py-3.5">
                  <span
                    className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                      item.done
                        ? "bg-[#0A7C42] text-white"
                        : "border-2 border-[#dce5df] text-transparent"
                    }`}
                    aria-hidden="true"
                  >
                    <IconCheck className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0">
                    <p
                      className={`text-[0.95rem] font-semibold ${
                        item.done ? "text-[#052E22]" : "text-[#374151]"
                      }`}
                    >
                      {item.label}
                      <span className="sr-only">{item.done ? " — done" : " — not yet"}</span>
                    </p>
                    {!item.done && <p className="mt-0.5 text-[0.83rem] text-[#7a8a80]">{item.hint}</p>}
                  </div>
                </li>
              ))}
            </ul>
            <div>
              <p className="text-[1.6rem] font-extrabold text-[#052E22]">
                {doneCount} of {checklist.length}
              </p>
              <div
                className="mt-2 h-2.5 overflow-hidden rounded-full bg-[#eef2ef]"
                role="progressbar"
                aria-valuenow={doneCount}
                aria-valuemin={0}
                aria-valuemax={checklist.length}
                aria-label="Checklist progress"
              >
                <div
                  className="h-full rounded-full bg-[#0A7C42] transition-all duration-500"
                  style={{ width: `${(doneCount / checklist.length) * 100}%` }}
                />
              </div>
              <p className="mt-3 text-[0.9rem] leading-relaxed text-[#4b5563]">
                {doneCount === checklist.length
                  ? "All seven done in this session — your integration path is proven end to end. Keep the key and webhook secret in server environment variables, and fulfil orders on the verified webhook."
                  : "Before go-live: key and webhook secret in server environment variables only, fulfil on the verified webhook (not the browser return), and dedupe every credit on the reference."}
              </p>
              <div className="mt-5 flex flex-wrap gap-2.5">
                <Link href="/docs/integration" className={btnGreen}>
                  Integration guide
                </Link>
                <a href="/primemarket-pay-integration-guide.pdf" download className={btnGhost}>
                  Guide (PDF)
                </a>
                <a href="/primemarket-pay-integration-guide.md" download className={btnGhost}>
                  Guide (Markdown)
                </a>
                <a href="/docs/primemarketpay-postman-collection.json" download className={btnGhost}>
                  Postman collection
                </a>
              </div>
            </div>
          </div>
        </Section>

        <footer className="border-t border-[#dce5df] py-8 pb-12">
          <p className="text-[0.85rem] text-[#7a8a80]">
            Live API <span className="font-mono">{API_BASE}</span> ·{" "}
            <Link href="/docs/integration" className="font-semibold text-[#0A7C42] underline">
              Integration guide
            </Link>{" "}
            ·{" "}
            <Link href="/docs" className="font-semibold text-[#0A7C42] underline">
              All docs
            </Link>{" "}
            · Your key never leaves this tab&apos;s memory.
          </p>
        </footer>
      </div>
    </main>
  );
}
