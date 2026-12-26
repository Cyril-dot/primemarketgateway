"use client";

/**
 * Live integration preview (owner order 2026-12-26).
 *
 * This page is the API docs integration guide in UI form. It runs
 * the documented contract against the LIVE API exactly as an
 * integrator would:
 *   1. GET  /v1/account                       (test the key)
 *   2. POST /v1/payment_intents               (Idempotency-Key)
 *   3. POST /v1/checkout/{id}/momo?cs=...     (direct MoMo prompt)
 *      or POST /v1/checkout/{id}/paystack?cs=... (hosted card/bank)
 *   4. POST /v1/checkout/{id}/validate?cs=... (SMS OTP, first-time)
 *   5. GET  /v1/checkout/{id}?cs=...          (poll confirmation)
 *
 * The merchant API key lives in React state only — browser memory.
 * It is never written to storage, never logged, and the input is
 * a password field that clears on demand. Step log lines mask the
 * phone and never carry the key or the OTP.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";

const API_BASE =
  process.env.NEXT_PUBLIC_PRIMEMARKETPAY_API_URL ?? "https://primemarketgateway.onrender.com";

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

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length > 4 ? `********${digits.slice(-2)}` : "****";
}

function ghs(minor: number): string {
  return `GH₵${(minor / 100).toFixed(2)}`;
}

export default function PreviewPage() {
  const [apiKey, setApiKey] = useState("");
  const [keyInfo, setKeyInfo] = useState<{ merchant_id: string; mode: string } | null>(null);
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

  const step = useCallback((line: string) => {
    const stamped = `[PM-PREVIEW] ${line}`;
    // Console mirrors the panel; neither ever carries key/OTP.
    console.log(stamped);
    setLog((prev) => [...prev.slice(-39), stamped]);
  }, []);

  const stopPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      cache: "no-store",
      credentials: "omit",
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
    const text = await res.text();
    let body: any = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { error: { code: "bad_response", message: text.slice(0, 200) } };
    }
    return { status: res.status, body };
  }

  function fail(body: any, fallback: string) {
    const msg = body?.error?.message ?? fallback;
    const code = body?.error?.code;
    setMessage(code ? `${msg} (${code})` : msg);
    setPhase("failed");
    step(`failed code=${code ?? "unknown"}`);
  }

  async function testKey() {
    if (!apiKey.trim()) return;
    setPhase("testing_key");
    setMessage(null);
    step("test_connection GET /v1/account");
    try {
      const { status, body } = await call("/v1/account", {
        headers: { authorization: `Bearer ${apiKey.trim()}` },
      });
      if (status !== 200) return fail(body, "Key check failed.");
      setKeyInfo({ merchant_id: body.merchant_id, mode: body.mode });
      setPhase("key_ok");
      step(`key_ok merchant=${body.merchant_id} mode=${body.mode}`);
    } catch {
      fail(null, "Could not reach the live API. Check your connection and try again.");
    }
  }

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
            setMessage(`Payment confirmed. Merchant credited on ${ghs(it.merchant_amount)} less collection fee.`);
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
    [step, stopPolling],
  );

  async function pay() {
    const cedis = Number(amount);
    if (!apiKey.trim() || !Number.isFinite(cedis) || cedis <= 0) return;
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
      `create_intent amount_minor=${Math.round(cedis * 100)} method=${method}` +
        (method === "mobile_money" ? ` network=${network} phone=${maskPhone(phone)}` : ""),
    );
    try {
      const created = await call("/v1/payment_intents", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey.trim()}`,
          "idempotency-key": reference,
        },
        body: JSON.stringify({
          amount: Math.round(cedis * 100),
          currency: "GHS",
          reference,
          method: method === "bank" ? "bank_transfer" : method,
          ...(method === "mobile_money" ? { network } : {}),
          customer: {
            ...(phone.trim() ? { phone: phone.trim() } : {}),
            ...(email.trim() ? { email: email.trim() } : {}),
          },
          description: "PrimeMarket Pay live preview test",
        }),
      });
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
          // First payment on this number: Paystack texts an SMS
          // code. The integrator MUST collect it and validate —
          // only then does the PIN prompt land.
          setPhase("otp");
          setMessage("First payment on this number — enter the SMS code Paystack just sent. It is not your MoMo PIN.");
        } else {
          setPhase("waiting_pin");
          setMessage(`Approve the ${ghs(it.amount)} prompt on your phone with your MoMo PIN.`);
        }
        poll(it);
      } else {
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
        setMessage("Paystack sent another code — enter the new SMS code.");
      } else {
        setPhase("waiting_pin");
        setMessage(`Code accepted. Now approve the ${ghs(intent.amount)} prompt on your phone with your MoMo PIN.`);
      }
    } catch {
      setMessage("Could not reach the live API to submit the code. Try again.");
    }
  }

  function reset() {
    stopPolling();
    setPhase(keyInfo ? "key_ok" : "idle");
    setIntent(null);
    setMessage(null);
    setOtp("");
    step("reset");
  }

  const busy = ["testing_key", "creating", "prompting"].includes(phase);
  const inputCls =
    "h-12 w-full rounded-xl border border-[#dce5df] bg-white px-3.5 text-[0.95rem] text-[#0C1210] outline-none focus:border-[#0A7C42] focus:ring-4 focus:ring-[#0A7C42]/10";
  const labelCls = "mb-1.5 block text-[0.82rem] font-semibold text-[#374151]";

  return (
    <main className="min-h-dvh bg-[#f4f8f5] px-4 py-8 sm:px-6">
      <div className="mx-auto w-full max-w-3xl">
        <p className="text-[0.78rem] font-bold uppercase tracking-[0.14em] text-[#D92D20]">
          PrimeMarket Pay · Live preview
        </p>
        <h1 className="mt-2 text-[1.7rem] font-extrabold leading-tight text-[#052E22] sm:text-[2.1rem]">
          Test the integration live
        </h1>
        <p className="mt-2 max-w-xl text-[0.95rem] leading-relaxed text-[#4b5563]">
          Paste your merchant API key and run a real payment through the documented
          contract — intent, direct MoMo prompt, SMS OTP on first payment, PIN
          approval, confirmation. Your key stays in this tab&apos;s memory only:
          never stored, never logged. Guide:{" "}
          <Link href="/docs/integration" className="font-semibold text-[#0A7C42] underline">
            API integration guide
          </Link>
          .
        </p>
        <div className="mt-4 flex flex-wrap gap-2.5">
          <a
            href="/primemarket-pay-integration-guide.pdf"
            download
            className="inline-flex h-11 items-center rounded-full bg-[#D92D20] px-5 text-[0.9rem] font-bold text-white transition hover:bg-[#b42318] active:scale-[0.98]"
          >
            Download integration guide (PDF)
          </a>
          <a
            href="/primemarket-pay-integration-guide.md"
            download
            className="inline-flex h-11 items-center rounded-full border border-[#052E22]/25 bg-white px-5 text-[0.9rem] font-bold text-[#052E22] transition hover:border-[#052E22] active:scale-[0.98]"
          >
            Download as Markdown
          </a>
        </div>

        <section className="mt-6 rounded-2xl bg-white p-5 shadow-[0_10px_36px_-18px_rgba(5,46,34,0.35)] sm:p-6">
          <h2 className="text-[1.05rem] font-bold text-[#052E22]">1 · Your merchant key</h2>
          <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="sk_live_… (from Dashboard → Developers)"
              aria-label="Merchant API key"
              className={`${inputCls} flex-1 font-mono text-[0.88rem]`}
            />
            <button
              type="button"
              onClick={testKey}
              disabled={busy || !apiKey.trim()}
              className="h-12 shrink-0 rounded-xl bg-[#052E22] px-5 font-semibold text-white disabled:opacity-40"
            >
              {phase === "testing_key" ? "Testing…" : "Test connection"}
            </button>
            {apiKey && (
              <button
                type="button"
                onClick={() => {
                  setApiKey("");
                  setKeyInfo(null);
                  reset();
                }}
                className="h-12 shrink-0 rounded-xl border border-[#dce5df] px-4 font-semibold text-[#374151]"
              >
                Clear key
              </button>
            )}
          </div>
          {keyInfo && (
            <p className="mt-3 rounded-xl bg-[#eef6f1] px-3.5 py-2.5 text-[0.88rem] font-medium text-[#052E22]">
              Key accepted — merchant {keyInfo.merchant_id}, {keyInfo.mode} mode.
            </p>
          )}

          <h2 className="mt-7 text-[1.05rem] font-bold text-[#052E22]">2 · Payment</h2>
          <div className="mt-3 grid grid-cols-3 gap-2" role="tablist" aria-label="Payment method">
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
                className={`h-11 rounded-xl text-[0.9rem] font-semibold ${
                  method === value
                    ? "bg-[#D92D20] text-white"
                    : "border border-[#dce5df] bg-white text-[#374151]"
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
            onClick={pay}
            disabled={busy || !apiKey.trim() || phase === "otp" || phase === "waiting_pin" || phase === "hosted"}
            className="mt-5 w-full rounded-xl bg-[#D92D20] py-3.5 text-[1rem] font-bold text-white disabled:opacity-40"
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
            Customer fee is added on top at the current rate — the prompt total is shown
            before you approve. Nothing is charged until the PIN is approved.
          </p>

          {phase === "otp" && (
            <div className="mt-5 rounded-2xl border-2 border-[#0A7C42] bg-[#eef6f1] p-4">
              <h3 className="font-bold text-[#052E22]">Enter the SMS code</h3>
              <p className="mt-1 text-[0.88rem] text-[#374151]">
                First payment on this number, so Paystack sent a code by SMS. Enter it
                here — it is <strong>not</strong> your MoMo PIN. The PIN prompt lands
                after the code is accepted.
              </p>
              <div className="mt-3 flex gap-2.5">
                <input
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  placeholder="SMS code"
                  aria-label="SMS OTP code"
                  className={`${inputCls} flex-1 text-center font-mono text-[1.05rem] tracking-[0.2em]`}
                />
                <button
                  type="button"
                  onClick={submitOtp}
                  disabled={!otp.trim()}
                  className="h-12 shrink-0 rounded-xl bg-[#0A7C42] px-5 font-bold text-white disabled:opacity-40"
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
              <p>Reference <span className="font-mono">{intent.reference}</span></p>
              <p>
                Customer total {ghs(intent.amount)} · Merchant amount {ghs(intent.merchant_amount)}
                {intent.fee_charged_to_customer != null
                  ? ` · Customer fee ${ghs(intent.fee_charged_to_customer)}`
                  : ""}
              </p>
              <button
                type="button"
                onClick={reset}
                className="mt-3 h-11 rounded-xl bg-[#052E22] px-5 font-semibold text-white"
              >
                New test payment
              </button>
            </div>
          )}
        </section>

        <section className="mt-5 rounded-2xl bg-[#052E22] p-5 text-white sm:p-6" aria-label="Step log">
          <h2 className="text-[0.95rem] font-bold">Step log</h2>
          <div className="mt-3 max-h-56 overflow-y-auto font-mono text-[0.76rem] leading-relaxed text-[#bfe3cf]">
            {log.length === 0 ? (
              <p className="text-[#7fae93]">[PM-PREVIEW] ready — paste key, test connection, pay</p>
            ) : (
              log.map((line, i) => <p key={i} className="break-all">{line}</p>)
            )}
          </div>
        </section>

        <p className="mt-5 text-center text-[0.82rem] text-[#7a8a80]">
          Live API {API_BASE} ·{" "}
          <Link href="/docs/integration" className="font-semibold text-[#0A7C42] underline">
            Integration guide
          </Link>{" "}
          ·{" "}
          <Link href="/docs" className="font-semibold text-[#0A7C42] underline">
            All docs
          </Link>
        </p>
      </div>
    </main>
  );
}
