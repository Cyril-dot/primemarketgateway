"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import { useToast } from "@/components/dashboard/Toasts";
import {
  Pill, Rows, Empty, PageHead, Banner, SegTabs, MethodIcon,
  INPUT_CLS, LABEL_CLS, BTN_PRIMARY, BTN_GREEN, Money,
} from "@/components/dashboard/bits";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import { demoPayouts, demoMoves } from "@/lib/demo";
import { api, formatMoney, ApiError } from "@/lib/api";
import {
  PAYOUT_RULE, eligibleAtOf, fmtAccraDate, isAwaitingAuthorization, normalizeEligibility,
} from "@/lib/payout";

interface Payout {
  id: string; amountMinor: string; commissionMinor: string; netMinor: string;
  currency: string; status: string; destination: string;
  requestedAt: string; completedAt: string | null; failureReason: string | null;
  eligibleAt?: string | null; eligible_at?: string | null;
}

interface Move {
  id: string; amount_minor: number; commission_minor: number; net_minor: number;
  currency: string; created_at: string;
}

const SETTLED = ["completed", "paid", "succeeded", "disbursed"];


/**
 * Settlements — the payout-account flow (Paystack is the only
 * gateway). Next-day rule (owner order, 26 Dec 2026): today's
 * collections open tomorrow (Africa/Accra) and an admin
 * authorizes every payout before any Paystack transfer.
 *
 * Two accounts, both read from the ledger via /v1/me:
 *   main    (merchant_payable) — collections land here in full:
 *           the customer fee is paid by the customer on top, at
 *           the merchant's own %, so nothing comes off at settle.
 *   payout  (merchant_payout)  — the merchant moves money here;
 *           the withdrawal commission comes off the MOVE, so
 *           everything in this account can be requested in full
 *           once it is available (next day). A request waits as
 *           awaiting_authorization until an admin authorizes it.
 *           The account name typed here is the name the
 *           transfer is sent to, so it must match the account.
 *
 * Layout (2026-11-27): the money reads as a FLOW, not two account
 * cards — Main → Payout account → In flight, one strip with
 * arrows. The actions are a two-step journey in the same order the
 * money moves: FIRST fund the payout account (the deep-green lead
 * panel), THEN request a payout. The history is ONE combined activity
 * list on the right, newest first, instead of two separate tables
 * stacked below.
 */
export default function Settlements() {
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const { toast } = useToast();

  const [payouts, setPayouts] = useState<Payout[] | null>(null);
  const [moves, setMoves] = useState<Move[] | null>(null);
  const [feePercent, setFeePercent] = useState(5);
  const [customerFeePercent, setCustomerFeePercent] = useState(3);
  // The Paystack send fee, in basis points of the amount — quoted
  // by /me/withdrawal-fee. 0 when no send fee is deducted.
  const [sendFeeBps, setSendFeeBps] = useState(0);
  const [paused, setPaused] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState("all");
  const [destKind, setDestKind] = useState<"momo" | "bank">("momo");

  // Local copies of the two balances, seeded from /me and updated from
  // the move/disburse responses so the page never shows stale money.
  const [mainMinor, setMainMinor] = useState<string | null>(null);
  const [payoutMinorState, setPayoutMinorState] = useState<string | null>(null);

  useEffect(() => {
    if (me?.balances) {
      setMainMinor(me.balances.payableMinor ?? "0");
      setPayoutMinorState(me.balances.payoutMinor ?? "0");
    }
  }, [me?.balances]);

  const main = mainMinor ?? "0";
  const payoutBal = payoutMinorState ?? "0";
  const canTransact = me?.merchant?.status === "active" && !paused;
  // Next-day eligibility from /me; an older payload without it
  // falls back to the payout-account balance as available.
  const eligibility = normalizeEligibility(me, payoutBal);
  const availableMinor = eligibility.availableMinor;
  const opensDate = fmtAccraDate(eligibility.opensAt);

  // ── Reference data ───────────────────────────────────────────────────────
  useEffect(() => {
    api<{ withdrawal_fee_percent?: number; customer_fee_percent?: number; send_fee_bps?: number }>("/me/withdrawal-fee")
      .then((r) => {
        if (typeof r.withdrawal_fee_percent === "number") setFeePercent(r.withdrawal_fee_percent);
        if (typeof r.customer_fee_percent === "number") setCustomerFeePercent(r.customer_fee_percent);
        if (typeof r.send_fee_bps === "number") setSendFeeBps(r.send_fee_bps);
      })
      .catch(() => {});
    api<{ withdrawals_enabled?: boolean }>("/me/settings/auto-withdrawal")
      .then((r) => setPaused(r.withdrawals_enabled === false))
      .catch(() => {});
  }, []);

  const loadHistory = useCallback(() => {
    if (demo) {
      setPayouts(demoPayouts());
      setMoves(demoMoves());
      return;
    }
    const gen = ++loadGen.current;
    api<{ data: Payout[] }>("/me/payouts")
      .then((r) => { if (gen === loadGen.current) { setPayouts(r.data); setHistoryError(null); } })
      .catch((e) => {
        if (gen !== loadGen.current) return;
        setPayouts([]);
        setHistoryError(e instanceof ApiError ? e.message : "Could not load your payout history.");
      });
    api<{ moves: Move[] }>("/me/payout-account/moves")
      .then((r) => { if (gen === loadGen.current) setMoves(r.moves); })
      .catch(() => { if (gen === loadGen.current) setMoves([]); });
  }, [demo]);
  /* Don't fire until /me has answered — a call fired while the
     Shell is still deciding demo vs live can resolve after the
     demo data lands and wipe it out. */
  useEffect(() => { if (me) loadHistory(); }, [loadHistory, me]);

  // ── Move: main → payout account ──────────────────────────────────────────
  const [moveCedis, setMoveCedis] = useState("");
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveNote, setMoveNote] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);

  const moveMinor = Math.round(Number(moveCedis || 0) * 100);
  const moveCommission = Number.isFinite(moveMinor) && moveMinor > 0 ? Math.floor((moveMinor * Math.round(feePercent * 100)) / 10_000) : 0;
  const moveNet = moveMinor - moveCommission;

  async function doMove(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!Number.isFinite(moveMinor) || moveMinor <= 0) {
      setMoveNote({ tone: "warn", text: "Enter an amount in cedis." });
      return;
    }
    if (demo) {
      if (moveMinor > Number(main)) {
        setMoveNote({ tone: "warn", text: "More than your main balance." });
        return;
      }
      setMainMinor(String(Number(main) - moveMinor));
      setPayoutMinorState(String(Number(payoutBal) + moveNet));
      setMoves((prev) => [
        { id: `move_demo_${Date.now()}`, amount_minor: moveMinor, commission_minor: moveCommission, net_minor: moveNet, currency: "GHS", created_at: new Date().toISOString() },
        ...(prev ?? []),
      ]);
      setMoveNote({ tone: "ok", text: `${formatMoney(moveNet, "GHS")} is now in your payout account.` });
      toast("Moved to payout account", `${formatMoney(moveNet, "GHS")} is in your payout account.`);
      setMoveCedis("");
      return;
    }
    setMoveBusy(true);
    setMoveNote(null);
    try {
      const r = await api<{ net_minor: number; commission_minor: number; payable_minor: number; payout_minor: number }>(
        "/me/payout-account/move",
        { method: "POST", body: JSON.stringify({ amount_minor: moveMinor, currency: "GHS" }) },
      );
      setMainMinor(String(r.payable_minor));
      setPayoutMinorState(String(r.payout_minor));
      setMoveNote({
        tone: "ok",
        text: `${formatMoney(r.net_minor, "GHS")} is now in your payout account.`,
      });
      toast("Moved to payout account", `${formatMoney(r.net_minor, "GHS")} is in your payout account.`);
      setMoveCedis("");
      loadHistory();
    } catch (err) {
      setMoveNote({ tone: "warn", text: err instanceof ApiError ? err.message : "Could not complete the move." });
    } finally {
      setMoveBusy(false);
    }
  }

  // ── Disburse: payout account → MoMo ──────────────────────────────────────
  const [sendCedis, setSendCedis] = useState("");
  const [network, setNetwork] = useState("MTN");
  const [msisdn, setMsisdn] = useState("");
  const [accountName, setAccountName] = useState("");
  const [useLast, setUseLast] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const [sendNote, setSendNote] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);

  const sendMinor = Math.round(Number(sendCedis || 0) * 100);
  // The withdrawal commission came off the move into this account.
  // When a send fee applies it is DEDUCTED from the amount entered
  // — the payout account is debited exactly what is typed, and the
  // recipient receives the rest. With no send fee, the full amount
  // lands.
  const sendFee = Number.isFinite(sendMinor) && sendMinor > 0 ? Math.floor((sendMinor * sendFeeBps) / 10_000) : 0;
  const sendNet = sendMinor - sendFee;
  const lastDestination = payouts?.find((r) => r.status !== "failed" && r.status !== "rejected") ?? null;

  async function doDisburse(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!Number.isFinite(sendMinor) || sendMinor <= 0) {
      setSendNote({ tone: "warn", text: "Enter an amount in cedis." });
      return;
    }
    if (!useLast && !msisdn.trim()) {
      setSendNote({ tone: "warn", text: "Enter the MoMo number." });
      return;
    }
    // The typed account name rides with the Paystack transfer; the
    // API refuses a send with no name rather than guessing one.
    if (demo) {
      if (sendMinor > Number(availableMinor)) {
        setSendNote({ tone: "warn", text: "More than the amount available for payout." });
        return;
      }
      const label = network === "MTN" ? "MTN MoMo" : network === "TELECEL" ? "Telecel Cash" : "AT Money";
      const dest = useLast ? (lastDestination?.destination ?? "MTN MoMo") : `${label} · ${msisdn.trim()}`;
      setPayoutMinorState(String(Number(payoutBal) - sendMinor));
      setPayouts((prev) => [
        {
          id: `payout_demo_${Date.now()}`, amountMinor: String(sendMinor), commissionMinor: "0",
          netMinor: String(sendNet), currency: "GHS", status: "awaiting_authorization",
          destination: dest, requestedAt: new Date().toISOString(), completedAt: null, failureReason: null,
          eligibleAt: eligibility.opensAt,
        },
        ...(prev ?? []),
      ]);
      setSendNote({ tone: "ok", text: `Request received — awaiting admin authorization.${opensDate ? ` Eligible ${opensDate}.` : ""}` });
      toast("Payout requested", "Awaiting admin authorization.");
      setSendCedis("");
      return;
    }
    setSendBusy(true);
    setSendNote(null);
    try {
      const r = await api<{ id: string; message?: string; status?: string; eligible_at?: string | null; eligibleAt?: string | null }>("/me/payout-account/disburse", {
        method: "POST",
        body: JSON.stringify(
          useLast
            ? { amount_minor: sendMinor, use_last_destination: true }
            : { amount_minor: sendMinor, account: msisdn.trim(), account_name: accountName.trim(), network },
        ),
      });
      // Next-day rule: the request is created awaiting admin
      // authorization (legacy 'pending' reads the same). Show the
      // eligible date; the server message rides along verbatim.
      const eligibleDate = fmtAccraDate(eligibleAtOf(r) ?? eligibility.opensAt);
      const awaiting = !r.status || isAwaitingAuthorization(r.status);
      setSendNote({
        tone: "ok",
        text: awaiting
          ? `Request received — awaiting admin authorization.${eligibleDate ? ` Eligible ${eligibleDate}.` : ""}${r.message ? ` ${r.message}` : ""}`
          : `${r.id}: ${r.message ?? r.status}`,
      });
      toast(awaiting ? "Payout requested" : "Payout update", awaiting ? "Awaiting admin authorization." : (r.message ?? r.status ?? ""));
      // The request reserves its amount against the payout account
      // while it waits for confirmation; refresh history so the new
      // row (and its live status) shows.
      loadHistory();
      setTimeout(loadHistory, 4000);
      setSendCedis("");
    } catch (err) {
      setSendNote({ tone: "warn", text: err instanceof ApiError ? err.message : "Could not request the payout." });
    } finally {
      setSendBusy(false);
    }
  }

  const awaiting = payouts?.filter((p) => !SETTLED.includes(p.status) && p.status !== "failed" && p.status !== "rejected").length ?? 0;

  /* While a payout is still in flight, re-read the list so a send
     flips to Paid on its own — no manual refresh. The interval
     starts only while something is unsettled and stops the moment
     everything is settled (owner order, 2026-11-27: watch it turn
     Paid). Demo data never polls. */
  useEffect(() => {
    if (demo || awaiting === 0) return;
    const t = setInterval(loadHistory, 10_000);
    return () => clearInterval(t);
  }, [awaiting, demo, loadHistory]);

  /* One combined activity list: moves and payouts together, newest
     first, each row tagged with what it is — instead of two
     separate history tables. */
  const activity = (moves === null || payouts === null) ? null : [
    ...moves.map((m) => ({
      key: `m-${m.id}`, at: m.created_at, kind: "move" as const,
      amountMinor: String(m.net_minor), currency: m.currency,
      detail: `${formatMoney(m.amount_minor, m.currency)} moved · ${m.amount_minor > 0 ? Number(((m.commission_minor * 100) / m.amount_minor).toFixed(2)) : 0}% fee`,
      status: null as string | null, note: null as string | null,
    })),
    ...payouts.map((p) => ({
      key: `p-${p.id}`, at: p.requestedAt, kind: "payout" as const,
      amountMinor: p.netMinor, currency: p.currency,
      detail: `to ${p.destination}`,
      status: p.status,
      note: isAwaitingAuthorization(p.status)
        ? `Awaiting admin authorization.${fmtAccraDate(eligibleAtOf(p)) ? ` Eligible ${fmtAccraDate(eligibleAtOf(p))}.` : ""}`
        : p.status === "rejected"
          ? `Rejected by admin.${p.failureReason ? ` ${p.failureReason}` : ""}`
          : p.status === "failed"
            ? `Failed.${p.failureReason ? ` ${p.failureReason}` : ""}`
            : p.status === "sending" || p.status === "processing" || p.status === "approved"
              ? "Processing — authorized and being sent. Nothing for you to do."
              : p.failureReason && p.status === "unknown"
                ? p.failureReason
                : null,
    })),
  ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const visibleActivity = activity?.filter((a) => historyFilter === "all" || a.kind === historyFilter) ?? null;
  const nothingAvailable = Number(availableMinor) <= 0;
  const overAvailable = sendMinor > Number(availableMinor);
  const requestBlockedReason = nothingAvailable
    ? Number(eligibility.pendingOpensTomorrowMinor) > 0
      ? `Nothing available yet — today's collections open tomorrow${opensDate ? `, ${opensDate}` : ""}.`
      : "Nothing available for payout yet."
    : overAvailable
      ? `More than the ${formatMoney(availableMinor, "GHS")} available for payout.`
      : null;

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="Payouts" title="Settlements" demo={demo}
        sub="Collections land in your main balance. Move money to your payout account, then request a payout to MoMo."
      />

      {paused && (
        <Banner tone="warn">
          Movements and disbursements are currently paused by PrimeMarket Pay. Your balances are safe — please try again later.
        </Banner>
      )}

      {/* ── Balance hero (v6 overview pattern) ─────────────────────── */}
      <section className="relative overflow-hidden rounded-[24px] bg-[#052E22] text-white shadow-[0_24px_50px_-20px_rgba(5,46,34,0.55)]">
        <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(560px_280px_at_88%_-20%,rgba(10,124,66,0.55),transparent_65%),radial-gradient(420px_240px_at_-10%_120%,rgba(217,45,32,0.28),transparent_60%)]" />
        <div aria-hidden="true" className="absolute -right-16 -top-16 h-56 w-56 rounded-full border border-white/10" />
        <div aria-hidden="true" className="absolute -right-6 -top-6 h-36 w-36 rounded-full border border-white/10" />
        <div className="relative p-5 sm:p-7">
          <p className="type-mono flex items-center gap-2 text-[0.62rem] uppercase tracking-[0.16em] text-white/55">
            <span aria-hidden="true" className="h-[3px] w-7 rounded-full bg-[#D92D20]" />
            Available for payout
          </p>
          <p className="pm-num mt-3 break-words text-[1.95rem] font-extrabold leading-none tracking-[-0.02em] min-[420px]:text-[2.9rem] sm:text-[3.4rem]">
            {formatMoney(availableMinor, "GHS")}
          </p>
          <p className="mt-3 text-[0.9rem] font-medium leading-relaxed text-white/80">{eligibility.rule || PAYOUT_RULE}</p>
          <dl className="mt-6 grid grid-cols-1 gap-4 border-t border-white/10 pt-5 min-[560px]:grid-cols-3">
            <div className="min-w-0">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Available for payout</dt>
              <dd className="pm-num mt-1.5 break-words text-[1.15rem] font-extrabold">{formatMoney(availableMinor, "GHS")}</dd>
              <dd className="mt-1 text-[0.78rem] leading-relaxed text-white/60">Request it below; an admin authorizes before it is sent.</dd>
            </div>
            <div className="min-w-0">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Pending, opens tomorrow</dt>
              <dd className="pm-num mt-1.5 break-words text-[1.15rem] font-extrabold">{formatMoney(eligibility.pendingOpensTomorrowMinor, "GHS")}</dd>
              <dd className="mt-1 text-[0.78rem] leading-relaxed text-white/60">
                Today&apos;s collections{opensDate ? <> open <span className="font-semibold text-white/85">{opensDate}</span></> : " open tomorrow"}.
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="type-mono text-[0.58rem] uppercase tracking-[0.14em] text-white/50">Processing</dt>
              <dd className="pm-num mt-1.5 break-words text-[1.15rem] font-extrabold">{formatMoney(eligibility.processingMinor, "GHS")}</dd>
              <dd className="mt-1 text-[0.78rem] leading-relaxed text-white/60">Awaiting authorization or being sent.</dd>
            </div>
          </dl>
          <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[0.8rem] text-white/65">
            <span>Main balance <span className="pm-num font-bold text-white">{formatMoney(main, "GHS")}</span></span>
            <span>Payout account <span className="pm-num font-bold text-white">{formatMoney(payoutBal, "GHS")}</span></span>
            <span>Reserve held <span className="pm-num font-bold text-white">{formatMoney(me?.balances.reserveMinor ?? "0", "GHS")}</span></span>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 items-start gap-5 sm:gap-6 lg:grid-cols-5">
        <div className="grid min-w-0 grid-cols-1 gap-5 sm:gap-6 lg:col-span-3">
          {/* ── Step 1: move ─────────────────────────────────────── */}
          <section className="pm-card p-5 sm:p-6">
            <div className="flex items-start gap-3.5">
              <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[#052E22] text-white">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h15M14 6l6 6-6 6" /></svg>
              </span>
              <div className="min-w-0">
                <p className="pm-label">Step 1 · Fund</p>
                <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">Move to payout account</h2>
                <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">
                  The {feePercent}% withdrawal commission comes off this move — what lands is yours to request in full once available.
                </p>
              </div>
            </div>
            <form onSubmit={doMove} className="mt-5 grid gap-4">
              <div>
                <label className={LABEL_CLS} htmlFor="move-amount">Amount (GH₵)</label>
                <div className="relative">
                  <span aria-hidden="true" className="pm-num pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 font-bold text-[#7A8A80]">GH₵</span>
                  <input id="move-amount" className={`${INPUT_CLS} pm-num pl-14 text-[1.1rem] font-bold`} inputMode="decimal" placeholder="0.00"
                    value={moveCedis} onChange={(e) => setMoveCedis(e.target.value)} />
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {[50, 100, 250].map((v) => (
                    <button key={v} type="button" onClick={() => setMoveCedis(String(v))}
                      className="rounded-full border border-[#DCE5DF] bg-[#F7FAF8] px-3 py-1 type-mono text-[0.7rem] text-[#33413A] transition hover:border-[#0A7C42] cursor-pointer">
                      GH₵ {v}
                    </button>
                  ))}
                  <button type="button" onClick={() => setMoveCedis((Number(main) / 100).toFixed(2))}
                    className="rounded-full border border-[#0A7C42]/40 bg-[#EAF4EE] px-3 py-1 type-mono text-[0.7rem] font-semibold text-[#052E22] transition hover:border-[#0A7C42] cursor-pointer">
                    All {formatMoney(main, "GHS")}
                  </button>
                  <span className="ml-auto text-[0.76rem] text-[#7A8A80]">Main: {formatMoney(main, "GHS")}</span>
                </div>
              </div>
              {moveMinor > 0 && (
                <dl className="grid gap-2 rounded-2xl bg-[#F7FAF8] px-4 py-3.5 text-[0.88rem]">
                  <div className="flex justify-between gap-3"><dt className="text-[#5B6B61]">You move</dt><dd><Money minor={moveMinor} currency="GHS" className="font-semibold text-[#0C1210]" /></dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-[#5B6B61]">Commission ({feePercent}%)</dt><dd><Money minor={moveCommission} currency="GHS" className="text-[#B42318]" /></dd></div>
                  <div className="flex justify-between gap-3 border-t border-[#E3EBE5] pt-2"><dt className="font-semibold text-[#0C1210]">Lands in payout account</dt><dd><Money minor={moveNet} currency="GHS" className="font-bold text-[#052E22]" /></dd></div>
                </dl>
              )}
              <button type="submit" disabled={!canTransact || moveBusy} className={`${BTN_GREEN} w-full sm:w-auto`}>
                {moveBusy ? "Moving…" : "Move money"}
              </button>
              {moveNote && <Banner tone={moveNote.tone === "ok" ? "ok" : "warn"}>{moveNote.text}</Banner>}
              {!canTransact && !paused && (
                <p className="text-[0.82rem] text-[#7A8A80]">Available once your business verification is approved.</p>
              )}
            </form>
          </section>

          {/* ── Step 2: send ─────────────────────────────────────── */}
          <section className="pm-card p-5 sm:p-6">
            <div className="flex items-start gap-3.5">
              <span aria-hidden="true" className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[#D92D20]/10 text-[#D92D20]">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M21 3 10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8 21 3Z" /></svg>
              </span>
              <div className="min-w-0">
                <p className="pm-label">Step 2 · Request</p>
                <h2 className="mt-1 text-[1.05rem] font-bold text-[#0C1210]">Request a payout</h2>
                <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">
                  To a mobile money number. {PAYOUT_RULE} We verify the wallet name before sending.
                </p>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-2" role="group" aria-label="Destination type">
              <button type="button" onClick={() => setDestKind("momo")} aria-pressed={destKind === "momo"}
                className={`flex items-center justify-center gap-2 rounded-2xl border px-3 py-3 text-[0.88rem] font-semibold transition cursor-pointer ${destKind === "momo" ? "border-[#052E22] bg-[#052E22] text-white" : "border-[#DCE5DF] bg-white text-[#33413A] hover:border-[#0A7C42]"}`}>
                <MethodIcon method="mobile_money" size={16} /> MoMo
              </button>
              <button type="button" onClick={() => setDestKind("bank")} aria-pressed={destKind === "bank"}
                className={`flex items-center justify-center gap-2 rounded-2xl border px-3 py-3 text-[0.88rem] font-semibold transition cursor-pointer ${destKind === "bank" ? "border-[#052E22] bg-[#052E22] text-white" : "border-[#DCE5DF] bg-white text-[#33413A] hover:border-[#0A7C42]"}`}>
                <MethodIcon method="bank_transfer" size={16} /> Bank
              </button>
            </div>

            {destKind === "bank" ? (
              <div className="mt-4">
                <Banner tone="info">
                  Bank payouts aren&apos;t wired yet — payouts currently go to MoMo only.
                  Switch back to MoMo to request a payout; nothing has been charged.
                </Banner>
              </div>
            ) : (
            <form onSubmit={doDisburse} className="mt-5 grid gap-4">
              <div>
                <label className={LABEL_CLS} htmlFor="send-amount">Amount (GH₵)</label>
                <div className="relative">
                  <span aria-hidden="true" className="pm-num pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 font-bold text-[#7A8A80]">GH₵</span>
                  <input id="send-amount" className={`${INPUT_CLS} pm-num pl-14 text-[1.1rem] font-bold`} inputMode="decimal" placeholder="0.00"
                    value={sendCedis} onChange={(e) => setSendCedis(e.target.value)} />
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  {[20, 50, 100].map((v) => (
                    <button key={v} type="button" onClick={() => setSendCedis(String(v))}
                      className="rounded-full border border-[#DCE5DF] bg-[#F7FAF8] px-3 py-1 type-mono text-[0.7rem] text-[#33413A] transition hover:border-[#0A7C42] cursor-pointer">
                      GH₵ {v}
                    </button>
                  ))}
                  <button type="button" onClick={() => setSendCedis((Number(availableMinor) / 100).toFixed(2))}
                    className="rounded-full border border-[#D92D20]/35 bg-[#D92D20]/[0.06] px-3 py-1 type-mono text-[0.7rem] font-semibold text-[#B42318] transition hover:border-[#D92D20] cursor-pointer">
                    All {formatMoney(availableMinor, "GHS")}
                  </button>
                  <span className="ml-auto text-[0.76rem] text-[#7A8A80]">Available: {formatMoney(availableMinor, "GHS")}</span>
                </div>
              </div>
              {sendMinor > 0 && (
                <dl className="grid gap-2 rounded-2xl bg-[#F7FAF8] px-4 py-3.5 text-[0.88rem]">
                  <div className="flex justify-between gap-3"><dt className="text-[#5B6B61]">From available balance</dt><dd><Money minor={sendMinor} currency="GHS" className="font-semibold text-[#0C1210]" /></dd></div>
                  {sendFee > 0 && (
                    <div className="flex justify-between gap-3"><dt className="text-[#5B6B61]">Send fee ({(sendFeeBps / 100).toFixed(sendFeeBps % 100 === 0 ? 0 : 2)}%)</dt><dd><Money minor={sendFee} currency="GHS" className="text-[#B42318]" /></dd></div>
                  )}
                  <div className="flex justify-between gap-3 border-t border-[#E3EBE5] pt-2"><dt className="font-semibold text-[#0C1210]">Recipient receives</dt><dd><Money minor={sendNet} currency="GHS" className="font-bold text-[#052E22]" /></dd></div>
                </dl>
              )}
              {lastDestination && (
                <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[#DCE5DF] bg-[#F7FAF8] px-4 py-3 text-[0.88rem] font-medium text-[#0C1210]">
                  <input type="checkbox" checked={useLast} onChange={(e) => setUseLast(e.target.checked)} className="h-4 w-4 shrink-0 accent-[#0A7C42]" />
                  <span className="min-w-0 break-words">Use my last number <span className="text-[#5B6B61]">({lastDestination.destination})</span></span>
                </label>
              )}
              {!useLast && (
                <>
                  <div>
                    <span className={LABEL_CLS} id="send-network-label">Network</span>
                    <div className="grid grid-cols-3 gap-2" role="group" aria-labelledby="send-network-label">
                      {([
                        ["MTN", "MTN"],
                        ["TELECEL", "Telecel"],
                        ["AIRTELTIGO", "AirtelTigo"],
                      ] as const).map(([value, label]) => {
                        const selected = network === value;
                        return (
                          <button key={value} type="button" onClick={() => setNetwork(value)} aria-pressed={selected}
                            className={`flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-2xl border px-1 py-3 transition cursor-pointer min-[420px]:flex-row min-[420px]:px-2 ${selected ? "border-[#0A7C42] bg-[#EAF4EE] shadow-[inset_0_0_0_1px_#0A7C42]" : "border-[#DCE5DF] bg-white hover:border-[#0A7C42]"}`}>
                            <NetworkLogo network={value} className="h-4 w-auto shrink-0" />
                            <span className="whitespace-nowrap text-center text-[0.74rem] font-semibold leading-tight text-[#0C1210] min-[420px]:text-[0.82rem]">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className={LABEL_CLS} htmlFor="send-number">MoMo number</label>
                      <input id="send-number" className={`${INPUT_CLS} type-mono`} inputMode="tel" placeholder="05X XXX XXXX"
                        value={msisdn} onChange={(e) => setMsisdn(e.target.value)} />
                    </div>
                    <div>
                      <label className={LABEL_CLS} htmlFor="send-name">Account name (optional)</label>
                      <input id="send-name" className={INPUT_CLS} placeholder="We check the wallet name"
                        value={accountName} onChange={(e) => setAccountName(e.target.value)} />
                    </div>
                  </div>
                  <p className="-mt-1 text-[0.78rem] leading-relaxed text-[#7A8A80]">
                    Leave the name blank if you like — we verify the name on the wallet before sending,
                    and the verified name is what the payout is recorded under.
                  </p>
                </>
              )}
              <button type="submit" disabled={!canTransact || sendBusy || nothingAvailable || overAvailable} className={`${BTN_PRIMARY} w-full sm:w-auto`}>
                {sendBusy ? "Requesting…" : "Request payout"}
              </button>
              {requestBlockedReason && (
                <p className="text-[0.84rem] leading-relaxed text-[#7A5510]">{requestBlockedReason}</p>
              )}
              {sendNote && <Banner tone={sendNote.tone === "ok" ? "ok" : "warn"}>{sendNote.text}</Banner>}
            </form>
            )}
          </section>

          {/* ── Schedule & fees explainer ─────────────────────────── */}
          <section className="pm-card p-5 sm:p-6">
            <h2 className="text-[1.05rem] font-bold text-[#0C1210]">Schedule &amp; fees</h2>
            <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">Exactly what is taken, and when — no surprises.</p>
            <ol className="mt-5 grid gap-0">
              {[
                {
                  title: `Customer pays — ${customerFeePercent}% customer fee on top`,
                  body: `Your customer pays the fee on top of the amount you asked for, so the full requested amount lands in your main balance: ask GH₵100, the prompt is GH₵${Number((100 + customerFeePercent).toFixed(2))}, and GH₵100 is credited. The % is set per merchant — ${customerFeePercent}% is your rate.`,
                  color: "#0A7C42",
                },
                {
                  title: "Next-day availability",
                  body: `Today's collections open tomorrow${opensDate ? ` (${opensDate})` : ""}, Africa/Accra time.`,
                  color: "#052E22",
                },
                {
                  title: `Move to payout account — ${feePercent}% commission`,
                  body: `The ${feePercent}% withdrawal commission comes off the move, once. Available money can then be requested in full.`,
                  color: "#D92D20",
                },
                {
                  title: sendFeeBps > 0 ? `Request payout — ${(sendFeeBps / 100).toFixed(sendFeeBps % 100 === 0 ? 0 : 2)}% send fee` : "Request payout — no extra fee",
                  body: sendFeeBps > 0
                    ? `A send fee is deducted from the amount you enter; the breakdown above shows the exact figure. ${PAYOUT_RULE}`
                    : `The full amount you enter lands in the recipient's wallet via Paystack transfer once authorized. ${PAYOUT_RULE}`,
                  color: "#0A7C42",
                },
              ].map((step, i, arr) => (
                <li key={step.title} className="relative flex gap-3.5 pb-5 last:pb-0">
                  {i < arr.length - 1 && <span aria-hidden="true" className="absolute left-[13px] top-8 h-[calc(100%-24px)] w-px bg-[#DCE5DF]" />}
                  <span aria-hidden="true" className="pm-num z-10 grid h-7 w-7 shrink-0 place-items-center rounded-full text-[0.78rem] font-extrabold text-white" style={{ background: step.color }}>
                    {i + 1}
                  </span>
                  <span className="min-w-0 pt-0.5">
                    <span className="block text-[0.9rem] font-bold text-[#0C1210]">{step.title}</span>
                    <span className="mt-0.5 block text-[0.84rem] leading-relaxed text-[#5B6B61]">{step.body}</span>
                  </span>
                </li>
              ))}
            </ol>
          </section>
        </div>

        {/* ── History ────────────────────────────────────────────── */}
        <section className="pm-card min-w-0 overflow-hidden lg:col-span-2 lg:sticky lg:top-[89px]">
          <div className="flex flex-wrap items-center gap-3 px-5 pb-4 pt-5 sm:px-6">
            <div className="min-w-0 flex-1">
              <h2 className="text-[1.05rem] font-bold text-[#0C1210]">History</h2>
              <p className="mt-0.5 text-[0.8rem] text-[#7A8A80]">Moves and payouts, newest first.</p>
            </div>
            <SegTabs
              ariaLabel="Filter history" value={historyFilter} onChange={setHistoryFilter}
              options={[
                { value: "all", label: "All" },
                { value: "move", label: "Moves" },
                { value: "payout", label: "Payouts" },
              ]}
            />
          </div>
          {historyError && (
            <div className="px-5 pb-4 sm:px-6">
              <Banner tone="error" action={<button type="button" onClick={loadHistory} className="inline-flex h-10 items-center rounded-full border border-[#DCE5DF] bg-white px-4 text-[0.84rem] font-semibold text-[#0C1210] cursor-pointer">Retry</button>}>
                {historyError}
              </Banner>
            </div>
          )}
          {visibleActivity === null ? (
            <div className="px-5 pb-6 sm:px-6"><Rows /></div>
          ) : visibleActivity.length === 0 && !historyError ? (
            <div className="px-5 pb-6 sm:px-6">
              <Empty title="Nothing yet" body="Move money from your main balance, or request a payout, and it will show here." />
            </div>
          ) : (
            <ul className="divide-y divide-[#EEF3F0] border-y border-[#EEF3F0]" aria-label="Settlement history">
              {visibleActivity.map((a) => (
                <li key={a.key} className="pm-row-hover px-4 py-3.5 sm:px-5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    <span className={`type-mono rounded-full border px-2 py-0.5 text-[0.62rem] uppercase tracking-[0.08em] ${
                      a.kind === "move"
                        ? "border-[#052E22]/25 bg-[#052E22]/[0.06] text-[#052E22]"
                        : "border-[#D92D20]/30 bg-[#D92D20]/[0.06] text-[#B42318]"
                    }`}>
                      {a.kind}
                    </span>
                    <span className="type-mono text-[0.68rem] text-[#7A8A80]">
                      {new Date(a.at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                    </span>
                    <span className="ml-auto">
                      <Money minor={a.amountMinor} currency={a.currency} className="text-[0.92rem] font-bold text-[#0C1210]" />
                    </span>
                  </div>
                  <p className="mt-1.5 break-words text-[0.82rem] leading-relaxed text-[#33413A]">{a.detail}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {a.status && <Pill status={a.status} />}
                    {a.note && (
                      <span className={`min-w-0 break-words text-[0.78rem] leading-relaxed ${a.status === "failed" || a.status === "rejected" || a.status === "unknown" ? "text-[#B42318]" : "text-[#7A5510]"}`}>
                        {a.note}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="border-t border-[#EEF3F0] px-5 py-3.5 type-mono text-[0.66rem] leading-relaxed text-[#7A8A80] sm:px-6">
            Payouts awaiting authorization or processing refresh automatically until they land{demo ? " · demo data" : ""}.
          </p>
        </section>
      </div>
    </div>
  );
}
