"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError, ghs } from "@/lib/api";
import {
  BTN_GHOST, BTN_RED, EmptyState, IconAlert, IconCheck, IconLock,
  IconRefresh, IconWallet, Notice, PageHeader, Pill, SkeletonRows,
  hintCls, inputCls, labelCls,
} from "@/components/admin/ui";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import { PAYOUT_RULE, eligibleAtOf, fmtAccraDate, payoutStatusLabel } from "@/lib/payout";

/**
 * Admin payout — next-day ready balance only.
 *
 * Paystack is the only gateway, so there is no float to pull
 * from: a payout can only be created against money that is
 * next-day eligible, and the created payout awaits admin
 * authorization before any Paystack transfer to MoMo or bank.
 * Today's collections never pay out today. The gate is
 * the same readiness read the Settings panel uses
 * (GET /admin/payouts/readiness), and the send is
 * POST /admin/payouts/paystack with a fresh Idempotency-Key —
 * the endpoint re-checks readiness itself, so this page can
 * never talk it into paying money that is not ready.
 *
 * finance and owner only, probed the same way as before: a 403
 * from GET /admin/payouts hides the form entirely.
 */

const NETWORKS = [
  { value: "MTN", label: "MTN" },
  { value: "TELECEL", label: "Telecel" },
  { value: "AIRTELTIGO", label: "AT (AirtelTigo)" },
] as const;

interface Readiness {
  merchant: { id: string; name: string; status: string } | null;
  mode: string | null;
  ready_minor: number;
  pending_minor: number;
  pending_tomorrow_minor: number;
  opens_at: string | null;
  processing_minor: number;
  settled_minor: number;
  paystack_configured: boolean;
  paystack_payouts_enabled: boolean;
  paystack_balance_minor: number | null;
  open: boolean;
  reason: string | null;
}

/** Defensive read: missing fields on an older backend read as
 *  closed / zero, never a crash and never an open gate. */
function normalizeReadiness(raw: Partial<Readiness> | null | undefined): Readiness {
  const r = raw ?? {};
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    merchant: r.merchant && typeof r.merchant === "object" ? r.merchant : null,
    mode: typeof r.mode === "string" ? r.mode : null,
    ready_minor: num(r.ready_minor),
    pending_minor: num(r.pending_minor),
    pending_tomorrow_minor: num(r.pending_tomorrow_minor),
    opens_at: typeof r.opens_at === "string" && !Number.isNaN(new Date(r.opens_at).getTime()) ? r.opens_at : null,
    processing_minor: num(r.processing_minor),
    settled_minor: num(r.settled_minor),
    paystack_configured: r.paystack_configured === true,
    paystack_payouts_enabled: r.paystack_payouts_enabled === true,
    paystack_balance_minor:
      r.paystack_balance_minor === null || r.paystack_balance_minor === undefined
        ? null
        : num(r.paystack_balance_minor),
    open: r.open === true,
    reason: typeof r.reason === "string" ? r.reason : null,
  };
}

function ghsToMinor(value: string): number | null {
  const m = value.trim().match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
}

export default function AdminWithdrawPage() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [merchantId, setMerchantId] = useState("");
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [checking, setChecking] = useState(false);
  const [amount, setAmount] = useState("");
  const [kind, setKind] = useState<"mobile_money" | "bank">("mobile_money");
  const [account, setAccount] = useState("");
  const [accountName, setAccountName] = useState("");
  const [network, setNetwork] = useState<string>("MTN");
  const [bankCode, setBankCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [result, setResult] = useState<{ id: string; status: string; message: string; eligible_at?: string | null; eligibleAt?: string | null } | null>(null);

  useEffect(() => {
    api("/admin/payouts")
      .then(() => setAllowed(true))
      .catch((e) => setAllowed(!(e instanceof ApiError && e.status === 403)));
  }, []);

  const minor = ghsToMinor(amount);
  const overReady = minor != null && readiness !== null && minor > readiness.ready_minor;
  const canSend =
    readiness?.open === true && minor != null && minor > 0 && !overReady &&
    account.trim() !== "" && accountName.trim() !== "" &&
    (kind === "mobile_money" || bankCode.trim() !== "") && !submitting;

  async function checkReadiness() {
    if (!merchantId.trim() || checking) return;
    setChecking(true);
    setNote(null);
    setResult(null);
    try {
      const r = await api<Partial<Readiness>>(
        `/admin/payouts/readiness?merchant_id=${encodeURIComponent(merchantId.trim())}`,
      );
      setReadiness(normalizeReadiness(r));
    } catch (e) {
      setReadiness(null);
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setChecking(false);
    }
  }

  async function submit() {
    if (!canSend || minor == null) return;
    setSubmitting(true);
    setNote(null);
    setResult(null);
    try {
      const r = await api<{ id: string; status: string; message: string; eligible_at?: string | null; eligibleAt?: string | null; readiness?: Partial<Readiness> }>(
        "/admin/payouts/paystack",
        {
          method: "POST",
          headers: { "idempotency-key": `admin-ps-${Date.now()}` },
          body: JSON.stringify({
            merchant_id: merchantId.trim(),
            amount_minor: minor,
            destination_kind: kind,
            account: account.trim(),
            account_name: accountName.trim(),
            network: kind === "mobile_money" ? network : undefined,
            bank_code: kind === "bank" ? bankCode.trim() : undefined,
          }),
        },
      );
      if (r.readiness) setReadiness(normalizeReadiness(r.readiness));
      setResult(r);
      const eligibleDate = fmtAccraDate(eligibleAtOf(r));
      setNote({
        tone: r.status === "failed" ? "error" : "ok",
        text: r.status === "awaiting_authorization" || r.status === "pending"
          ? `Created — awaiting admin authorization${eligibleDate ? `, eligible ${eligibleDate}` : ""}. ${r.message}`
          : r.message,
      });
      setAmount("");
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
      void checkReadiness();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader title="Withdraw">
        Create a payout against a merchant&apos;s next-day-eligible money.
        {PAYOUT_RULE} Today&apos;s collections open tomorrow.
      </PageHeader>

      {allowed === null && <SkeletonRows n={2} />}

      {allowed === false && (
        <EmptyState
          icon={<IconLock size={26} />}
          title="Finance and owner only"
          body="Only finance and owner accounts can create payouts. Your role can see the rest of the console, but this form stays hidden rather than pretending it would work."
        />
      )}

      {allowed === true && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,560px)_340px] items-start">
          <section className="min-w-0">
            <div className="grid gap-4">
              <label className="grid gap-1.5 min-w-0">
                <span className={labelCls}>Merchant ID</span>
                <span className="flex gap-2 flex-wrap sm:flex-nowrap">
                  <input
                    type="text" value={merchantId} onChange={(e) => setMerchantId(e.target.value)}
                    placeholder="mch_…" autoComplete="off"
                    className={`${inputCls} type-mono flex-1 min-w-[min(100%,220px)]`}
                  />
                  <button type="button" onClick={() => void checkReadiness()} disabled={checking || !merchantId.trim()} className={`${BTN_GHOST} shrink-0`}>
                    <IconRefresh size={14} /> {checking ? "Checking…" : "Check ready balance"}
                  </button>
                </span>
                <span className={hintCls}>
                  Find the ID on the{" "}
                  <Link href="/admin/merchants" className="font-semibold underline underline-offset-2">Merchants</Link>{" "}
                  page. Nothing can be created until the ready balance is checked.
                </span>
              </label>

              {readiness && (
                <>
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <Pill tone={readiness.open ? "mint" : "warn"} dot>
                      {readiness.open ? "Open — ready" : "Closed — not ready"}
                    </Pill>
                    <span className="text-[0.85rem] text-[#5B6B61]">
                      {readiness.merchant?.name ?? merchantId.trim()}
                      {readiness.mode ? ` · ${readiness.mode} mode` : ""}
                      {readiness.reason ? ` — ${readiness.reason}` : ""}
                    </span>
                  </div>
                  {!readiness.paystack_configured && (
                    <p className="flex items-start gap-2 text-[0.86rem] leading-relaxed text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/55 rounded-2xl px-4 py-3">
                      <IconAlert size={16} className="shrink-0 mt-[1px]" />
                      <span>
                        Paystack keys are not saved, so payouts are disabled. Save and test the keys in{" "}
                        <Link href="/admin/settings" className="font-semibold underline underline-offset-2">Settings</Link>.
                        No other gateway is substituted.
                      </span>
                    </p>
                  )}
                  {readiness.paystack_configured && !readiness.paystack_payouts_enabled && (
                    <p className="flex items-start gap-2 text-[0.86rem] leading-relaxed text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/55 rounded-2xl px-4 py-3">
                      <IconAlert size={16} className="shrink-0 mt-[1px]" />
                      <span>Payouts are switched off in the Paystack panel. Switch them on in Settings and save.</span>
                    </p>
                  )}

                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Amount (GH₵)</span>
                    <span className="relative">
                      <span className="type-mono absolute left-3.5 top-1/2 -translate-y-1/2 text-[0.85rem] text-[#7A8A80] pointer-events-none">GH₵</span>
                      <input
                        type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)}
                        placeholder="0.00" autoComplete="off" disabled={!readiness.open}
                        className={`${inputCls} !pl-14 pm-num !text-[1.15rem] font-bold !py-3`}
                      />
                    </span>
                    {overReady && (
                      <span className="type-mono text-[0.78rem] text-[#B42318]">
                        Above the ready amount ({ghs(readiness.ready_minor)}) — today&apos;s collections open tomorrow.
                      </span>
                    )}
                  </label>

                  <div className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Destination</span>
                    <div className="grid grid-cols-2 gap-2" role="group" aria-label="Destination type">
                      {([["mobile_money", "MoMo"], ["bank", "Bank"]] as const).map(([value, label]) => (
                        <button
                          key={value} type="button" onClick={() => setKind(value)} aria-pressed={kind === value}
                          className={`rounded-2xl border px-3 py-3 text-[0.88rem] font-semibold cursor-pointer transition active:scale-[0.98] ${
                            kind === value
                              ? "border-[#0A7C42] bg-[#EAF4EE] text-[#052E22]"
                              : "border-[#DCE5DF] bg-white text-[#5B6B61] hover:border-[#0A7C42]/60"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>{kind === "bank" ? "Account number" : "MoMo number"}</span>
                    <input
                      type="text" value={account} onChange={(e) => setAccount(e.target.value)}
                      placeholder={kind === "bank" ? "0123456789" : "024 000 0000"} autoComplete="off"
                      className={`${inputCls} type-mono`}
                    />
                  </label>

                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Account name</span>
                    <input
                      type="text" value={accountName} onChange={(e) => setAccountName(e.target.value)}
                      placeholder="Full name on the account" autoComplete="off" className={inputCls}
                    />
                    <span className={hintCls}>Sent with the Paystack transfer after authorization — it must match the account.</span>
                  </label>

                  {kind === "mobile_money" ? (
                    <div className="grid gap-1.5 min-w-0">
                      <span className={labelCls} id="withdraw-network-label">Network</span>
                      <div className="grid grid-cols-3 gap-2" role="group" aria-labelledby="withdraw-network-label">
                        {NETWORKS.map((n) => {
                          const active = network === n.value;
                          return (
                            <button
                              key={n.value} type="button" onClick={() => setNetwork(n.value)} aria-pressed={active}
                              className={`flex flex-col items-center gap-1.5 rounded-2xl border px-2 py-3 cursor-pointer transition active:scale-[0.98] ${
                                active ? "border-[#0A7C42] bg-[#EAF4EE]" : "border-[#DCE5DF] bg-white hover:border-[#0A7C42]/60"
                              }`}
                            >
                              <NetworkLogo network={n.label} className="h-5 w-auto" />
                              <span className={`text-[0.78rem] font-semibold leading-tight text-center ${active ? "text-[#052E22]" : "text-[#5B6B61]"}`}>{n.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <label className="grid gap-1.5 min-w-0">
                      <span className={labelCls}>Bank code</span>
                      <input
                        type="text" value={bankCode} onChange={(e) => setBankCode(e.target.value)}
                        placeholder="Paystack Ghana bank code" autoComplete="off" className={`${inputCls} type-mono`}
                      />
                    </label>
                  )}

                  {minor != null && minor > 0 && account.trim() && (
                    <p className="text-[0.86rem] leading-relaxed text-[#33413A] bg-[#F8FAF8] border border-[#E3EBE5] rounded-2xl px-4 py-3">
                      Creating a payout request for <b className="pm-num">{ghs(minor)}</b> to{" "}
                      <b className="type-mono text-[0.84rem]">{account.trim()}</b>
                      {accountName.trim() ? <> ({accountName.trim()})</> : null}
                      {kind === "mobile_money" ? <> on {NETWORKS.find((n) => n.value === network)?.label}</> : <> by bank transfer</>}.
                      {" "}It awaits admin authorization before any Paystack transfer.
                    </p>
                  )}

                  <div>
                    <button type="button" onClick={() => void submit()} disabled={!canSend} className={`${BTN_RED} w-full sm:w-auto !px-7 !py-3 !text-[0.92rem]`}>
                      {submitting && <span aria-hidden="true" className="h-4 w-4 rounded-full border-2 border-white/35 border-t-white animate-spin" />}
                      {submitting ? "Creating…" : !readiness.open ? "Payout closed — money not ready" : "Create payout request"}
                    </button>
                    <p className={`${hintCls} mt-2.5`}>
                      A fresh idempotency key rides every submit, so a double-tap cannot create two requests.
                      After authorization, if Paystack transfer approvals are on, the transfer waits for the business OTP.
                    </p>
                  </div>
                </>
              )}
            </div>
          </section>

          <aside className="relative overflow-hidden rounded-3xl bg-[#052E22] text-white p-5 sm:p-6 shadow-[0_24px_60px_-24px_rgba(5,46,34,0.55)]">
            <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(300px_180px_at_90%_0%,rgba(10,124,66,0.55),transparent_65%)]" />
            <div className="relative">
              <div className="flex items-center justify-between gap-3">
                <p className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-white/55">Available for payout</p>
                <span className="grid place-items-center h-9 w-9 rounded-xl bg-white/10 ring-1 ring-white/20 text-[#6CE9A6]">
                  <IconWallet size={18} />
                </span>
              </div>
              {readiness === null ? (
                <p className="text-[0.9rem] text-white/70 mt-3 leading-relaxed">
                  Check a merchant to see the ready balance. No figure is shown until the backend answers.
                </p>
              ) : (
                <>
                  <p className="pm-num text-[2rem] font-extrabold leading-none mt-3 break-words">{ghs(readiness.ready_minor)}</p>
                  <dl className="grid gap-2.5 mt-5 text-[0.86rem]">
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-white/60">
                        Pending, opens tomorrow
                        {fmtAccraDate(readiness.opens_at) ? <span className="block text-[0.76rem] text-white/45">{fmtAccraDate(readiness.opens_at)}</span> : null}
                      </dt>
                      <dd className="type-mono font-semibold">{ghs(readiness.pending_tomorrow_minor || readiness.pending_minor)}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-white/60">Processing</dt>
                      <dd className="type-mono font-semibold">{ghs(readiness.processing_minor)}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-white/60">Settled, not moved</dt>
                      <dd className="type-mono font-semibold">{ghs(readiness.settled_minor)}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-white/60">Paystack balance</dt>
                      <dd className="type-mono font-semibold">
                        {readiness.paystack_balance_minor === null ? "unavailable" : ghs(readiness.paystack_balance_minor)}
                      </dd>
                    </div>
                  </dl>
                  <p className="mt-4">
                    <Pill tone={readiness.open ? "mint" : "warn"} dot>{readiness.open ? "Payout open" : "Payout closed"}</Pill>
                  </p>
                </>
              )}
            </div>
          </aside>
        </div>
      )}

      {note && <Notice tone={note.tone}>{note.text}</Notice>}

      {result && (
        <section className="border-t border-[#0A7C42]/40 pt-5 max-w-[560px]">
          <div className="flex items-start gap-3.5">
            <span className="grid place-items-center h-11 w-11 rounded-2xl bg-[#EAF4EE] text-[#0A7C42] shrink-0">
              <IconCheck size={22} />
            </span>
            <div className="min-w-0">
              <p className="pm-label">Payout {payoutStatusLabel(result.status)}{fmtAccraDate(eligibleAtOf(result)) ? ` · eligible ${fmtAccraDate(eligibleAtOf(result))}` : ""}</p>
              <p className="text-[1.02rem] font-semibold text-[#0C1210] mt-1 leading-snug">{result.message}</p>
              <p className="type-mono text-[0.76rem] text-[#7A8A80] mt-1.5 break-all">ID: {result.id}</p>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
