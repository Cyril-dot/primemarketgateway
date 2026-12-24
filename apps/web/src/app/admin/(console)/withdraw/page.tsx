"use client";

import { useEffect, useState } from "react";
import { api, ApiError, ghs } from "@/lib/api";
import {
  BTN_GHOST, BTN_RED, EmptyState, IconAlert, IconCheck, IconLock,
  IconRefresh, IconWallet, Notice, PageHeader, Pill, SkeletonRows,
  hintCls, inputCls, labelCls,
} from "@/components/admin/ui";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";

/**
 * Admin direct withdrawal (owner order 2026-11-28; v7 polish).
 *
 * The admin pulls money straight from the Yebeck float to any
 * MoMo number — the manual, on-demand twin of the auto-sweep.
 * No commission on this path (the 5% is the merchant rate; the
 * admin takes their own money in full), so the amount shown is
 * the amount sent: net == gross. Max GH₵10,000 per withdrawal,
 * enforced by the endpoint.
 *
 * Pause bypass (owner order 2026-11-28): admin withdrawals send
 * straight through the payouts pause — the pause gates merchant
 * payouts only, never this tab.
 *
 * One spare form (title + fields + button, no paragraph). The
 * call goes same-origin through the Next.js /api/v1 rewrite
 * with the primemarketpay_admin session cookie — never straight at
 * the Railway host, no key anywhere in the page. A fresh
 * Idempotency-Key rides every submit, and the button is
 * disabled while the request is in flight, so a double-tap
 * cannot double-send.
 *
 * finance and owner only: the endpoint guards with
 * payouts.approve, and this page probes GET /admin/payouts
 * (payouts.read — held by finance and owner, nobody else) on
 * mount. A role that cannot withdraw sees the plain note and
 * no form, never a form that pretends it can.
 *
 * Live balance (owner order 2026-11-28): the card beside the
 * form shows the LIVE Yebeck available balance — the same
 * float, read the same way, as the withdrawal float check
 * (GET /v1/admin/balance, a live read on every call, no
 * caching). A failed read clears the card to "Balance
 * unavailable" — the page never shows a stale number, and
 * never a demo number: there is no sample balance on a page
 * that moves real money. The balance re-reads after a
 * successful withdrawal, and Refresh re-reads it on demand.
 * An amount above the shown balance warns plainly before
 * submit; the submit still goes through and the endpoint
 * refuses it with 400.
 */

const NETWORKS = [
  { value: "MTN", label: "MTN" },
  { value: "TELECEL", label: "Telecel" },
  { value: "AIRTELTIGO", label: "AT (AirtelTigo)" },
] as const;

const QUICK_AMOUNTS = [500, 1000, 2500, 5000, 10000];

/** "5000" / "5000.50" → pesewas. Null when the text is not a plain amount. */
function ghsToMinor(value: string): number | null {
  const m = value.trim().match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
}

function withdrawErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "migration_required") {
      return "Migration 041 has not been run yet — withdrawals are unavailable until it is run.";
    }
    if (e.status === 403) return "Only finance and owner accounts can withdraw.";
    return e.message;
  }
  return e instanceof Error ? e.message : "Something went wrong. Nothing was sent.";
}

interface WithdrawResult {
  id: string;
  status: string;
  amount_minor: number;
  commission_minor: number;
  net_minor: number;
  destination: { account: string; name: string; network: string | null };
  provider_ref: string | null;
  message: string;
}

export default function AdminWithdrawPage() {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [amount, setAmount] = useState("");
  const [account, setAccount] = useState("");
  const [network, setNetwork] = useState<string>("MTN");
  const [accountName, setAccountName] = useState("");
  const [narration, setNarration] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [result, setResult] = useState<WithdrawResult | null>(null);
  // Live Yebeck float: null = not loaded yet, "unavailable" = the
  // read failed — the card then says so instead of showing a
  // number that might be stale.
  const [balance, setBalance] = useState<{ minor: number } | "unavailable" | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);

  useEffect(() => {
    api("/admin/payouts")
      .then(() => setAllowed(true))
      .catch((e) => {
        // A 403 here means the role holds neither payouts.read
        // nor payouts.approve — it cannot withdraw, so the form
        // never renders for it. Any other failure (a blip, the
        // backend down) must not lock the form: the submit will
        // surface the real answer.
        setAllowed(!(e instanceof ApiError && e.status === 403));
      });
  }, []);

  const loadBalance = async () => {
    setBalanceLoading(true);
    try {
      const b = await api<{ available_minor: number }>("/admin/balance");
      setBalance({ minor: b.available_minor });
    } catch {
      // Never show a stale number: a failed read clears the
      // balance to the unavailable state, even if an earlier
      // read succeeded.
      setBalance("unavailable");
    } finally {
      setBalanceLoading(false);
    }
  };

  useEffect(() => {
    if (allowed === true) void loadBalance();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed]);

  const minor = ghsToMinor(amount);
  const overBalance =
    minor != null && minor > 0 && balance !== null && balance !== "unavailable" && minor > balance.minor;
  const overMax = minor != null && minor > 1_000_000;

  const submit = async () => {
    if (submitting) return;
    if (minor == null || minor <= 0) {
      setNote({ tone: "error", text: "Enter an amount in GH₵, e.g. 5000." });
      return;
    }
    if (!account.trim()) {
      setNote({ tone: "error", text: "Enter the destination MoMo number." });
      return;
    }
    setSubmitting(true);
    setNote(null);
    setResult(null);
    try {
      const r = await api<WithdrawResult>("/admin/withdraw", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          amount_minor: minor,
          account: account.trim(),
          network,
          account_name: accountName.trim() || undefined,
          narration: narration.trim() || undefined,
        }),
      });
      setResult(r);
      setNote({ tone: "ok", text: r.message });
      setAmount("");
      setAccount("");
      setAccountName("");
      setNarration("");
      // The float moved — re-read the balance so the card
      // shows the new number.
      void loadBalance();
    } catch (e) {
      setNote({ tone: "error", text: withdrawErrorMessage(e) });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader title="Withdraw">
        Pull money from the Yebeck float to a MoMo number. No commission — the amount you enter is the
        amount sent. Admin withdrawals send even while merchant payouts are paused.
      </PageHeader>

      {allowed === null && <SkeletonRows n={2} />}

      {allowed === false && (
        <EmptyState
          icon={<IconLock size={26} />}
          title="Finance and owner only"
          body="Only finance and owner accounts can withdraw from the float. Your role can see the rest of the console, but this form stays hidden rather than pretending it would work."
        />
      )}

      {allowed === true && (
        <div className="grid gap-4 sm:gap-5 lg:grid-cols-[minmax(0,560px)_340px] items-start">
          <section className="pm-card p-4 sm:p-6">
            <div className="grid gap-4">
              <label className="grid gap-1.5 min-w-0">
                <span className={labelCls}>Amount (GH₵)</span>
                <span className="relative">
                  <span className="type-mono absolute left-3.5 top-1/2 -translate-y-1/2 text-[0.85rem] text-[#7A8A80] pointer-events-none">
                    GH₵
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="5000"
                    autoComplete="off"
                    className={`${inputCls} !pl-14 pm-num !text-[1.15rem] font-bold !py-3`}
                  />
                </span>
                <span className="flex gap-1.5 flex-wrap">
                  {QUICK_AMOUNTS.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => setAmount(String(q))}
                      aria-pressed={amount === String(q)}
                      className={`type-mono text-[0.74rem] px-3 py-1.5 rounded-full border cursor-pointer transition active:scale-[0.97] ${
                        amount === String(q)
                          ? "bg-[#052E22] text-white border-[#052E22]"
                          : "bg-white border-[#DCE5DF] text-[#5B6B61] hover:border-[#0A7C42]"
                      }`}
                    >
                      {q.toLocaleString("en-GB")}
                    </button>
                  ))}
                  <span className="type-mono text-[0.7rem] text-[#7A8A80] self-center ml-1">max 10,000</span>
                </span>
                {minor != null && minor > 0 && !overMax && (
                  <span className="type-mono text-[0.78rem] text-[#14532D]">
                    You withdraw {ghs(minor)} — no commission — {ghs(minor)} is sent in full.
                  </span>
                )}
                {overMax && (
                  <span className="type-mono text-[0.78rem] text-[#B42318]">
                    Above the GH₵10,000 per-withdrawal maximum — the endpoint will refuse it.
                  </span>
                )}
                {overBalance && !overMax && (
                  <span className="type-mono text-[0.78rem] text-[#B47A12]">
                    More than the available balance — the withdrawal will be refused.
                  </span>
                )}
              </label>

              <label className="grid gap-1.5 min-w-0">
                <span className={labelCls}>MoMo number</span>
                <input
                  type="tel"
                  value={account}
                  onChange={(e) => setAccount(e.target.value)}
                  placeholder="0248774213"
                  autoComplete="off"
                  className={`${inputCls} type-mono`}
                />
              </label>

              <div className="grid gap-1.5 min-w-0">
                <span className={labelCls} id="withdraw-network-label">Network</span>
                <div className="grid grid-cols-3 gap-2" role="group" aria-labelledby="withdraw-network-label">
                  {NETWORKS.map((n) => {
                    const active = network === n.value;
                    return (
                      <button
                        key={n.value}
                        type="button"
                        onClick={() => setNetwork(n.value)}
                        aria-pressed={active}
                        className={`flex flex-col items-center gap-1.5 rounded-2xl border px-2 py-3 cursor-pointer transition active:scale-[0.98] ${
                          active
                            ? "border-[#0A7C42] bg-[#EAF4EE] shadow-[0_10px_24px_-14px_rgba(10,124,66,0.7)]"
                            : "border-[#DCE5DF] bg-white hover:border-[#0A7C42]/60"
                        }`}
                      >
                        <NetworkLogo network={n.label} className="h-5 w-auto" />
                        <span className={`text-[0.78rem] font-semibold leading-tight text-center ${active ? "text-[#052E22]" : "text-[#5B6B61]"}`}>
                          {n.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="grid gap-1.5 min-w-0">
                <span className={labelCls}>Account name (optional)</span>
                <input
                  type="text"
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  placeholder="Name on the wallet"
                  autoComplete="off"
                  className={inputCls}
                />
              </label>

              <label className="grid gap-1.5 min-w-0">
                <span className={labelCls}>Narration (optional)</span>
                <input
                  type="text"
                  value={narration}
                  onChange={(e) => setNarration(e.target.value)}
                  placeholder="e.g. owner draw"
                  autoComplete="off"
                  className={inputCls}
                />
              </label>

              {minor != null && minor > 0 && account.trim() && (
                <p className="text-[0.86rem] leading-relaxed text-[#33413A] bg-[#F8FAF8] border border-[#E3EBE5] rounded-2xl px-4 py-3">
                  Sending <b className="pm-num">{ghs(minor)}</b> to{" "}
                  <b className="type-mono text-[0.84rem]">{account.trim()}</b> on{" "}
                  {NETWORKS.find((n) => n.value === network)?.label}
                  {accountName.trim() ? <> ({accountName.trim()})</> : null}. No commission is taken.
                </p>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={submitting}
                  className={`${BTN_RED} w-full sm:w-auto !px-7 !py-3 !text-[0.92rem]`}
                >
                  {submitting && (
                    <span aria-hidden="true" className="h-4 w-4 rounded-full border-2 border-white/35 border-t-white animate-spin" />
                  )}
                  {submitting ? "Sending…" : "Withdraw"}
                </button>
                <p className={`${hintCls} mt-2.5`}>
                  Sends immediately through the payouts pause. A fresh idempotency key rides every
                  submit, so a double-tap cannot double-send.
                </p>
              </div>
            </div>
          </section>

          <aside className="relative overflow-hidden rounded-3xl bg-[#052E22] text-white p-5 sm:p-6 shadow-[0_24px_60px_-24px_rgba(5,46,34,0.55)]">
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-[radial-gradient(300px_180px_at_90%_0%,rgba(10,124,66,0.55),transparent_65%)]"
            />
            <div className="relative">
              <div className="flex items-center justify-between gap-3">
                <p className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-white/55">
                  Available balance
                </p>
                <span className="grid place-items-center h-9 w-9 rounded-xl bg-white/10 ring-1 ring-white/20 text-[#6CE9A6]">
                  <IconWallet size={18} />
                </span>
              </div>
              {balance === null && (
                <div className="animate-pulse mt-3" aria-label="Loading balance">
                  <div className="h-9 w-36 rounded-lg bg-white/15" />
                  <p className="text-[0.84rem] text-white/60 mt-2">Loading balance…</p>
                </div>
              )}
              {balance === "unavailable" && (
                <>
                  <p className="flex items-start gap-2 text-[0.92rem] font-semibold text-[#FFC4BC] mt-3">
                    <IconAlert size={17} className="shrink-0 mt-[1px]" />
                    Balance unavailable
                  </p>
                  <p className="text-[0.84rem] text-white/65 mt-1.5 leading-relaxed">
                    Could not reach Yebeck, so no number is shown rather than a stale one.
                    The form still submits — the endpoint checks the float itself.
                  </p>
                </>
              )}
              {balance !== null && balance !== "unavailable" && (
                <>
                  <p className="pm-num text-[2rem] font-extrabold leading-none mt-3 break-words">
                    {ghs(balance.minor)}
                  </p>
                  <p className="mt-2.5">
                    <Pill tone="mint" dot>Live float</Pill>
                  </p>
                </>
              )}
              <p className="text-[0.82rem] text-white/60 mt-3 leading-relaxed">
                Live from Yebeck — the same float withdrawals are checked against.
              </p>
              <button
                type="button"
                onClick={() => void loadBalance()}
                disabled={balanceLoading}
                className="type-label inline-flex items-center gap-2 text-[0.84rem] mt-4 px-4 py-2 rounded-full border border-white/25 text-white hover:bg-white/10 transition active:scale-[0.98] cursor-pointer disabled:opacity-40"
              >
                <IconRefresh size={14} />
                {balanceLoading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </aside>
        </div>
      )}

      {note && <Notice tone={note.tone}>{note.text}</Notice>}

      {result && (
        <section className="pm-card p-5 sm:p-6 max-w-[560px] !border-[#0A7C42]/40">
          <div className="flex items-start gap-3.5">
            <span className="grid place-items-center h-11 w-11 rounded-2xl bg-[#EAF4EE] text-[#0A7C42] shrink-0">
              <IconCheck size={22} />
            </span>
            <div className="min-w-0">
              <p className="pm-label">Withdrawal {result.status}</p>
              <p className="text-[1.08rem] font-semibold text-[#0C1210] mt-1 leading-snug">
                {ghs(result.net_minor)} sent in full to {result.destination.account}
                {result.destination.name ? ` (${result.destination.name})` : ""}
              </p>
              <p className="type-mono text-[0.76rem] text-[#7A8A80] mt-1.5 break-all">
                {result.provider_ref ? `Reference: ${result.provider_ref}` : `ID: ${result.id}`}
              </p>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
