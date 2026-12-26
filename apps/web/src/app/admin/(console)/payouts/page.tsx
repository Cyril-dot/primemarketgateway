"use client";

import { Fragment, useEffect, useState, useCallback, useMemo } from "react";
import { api, ghs } from "@/lib/api";
import { Dialog, DialogActions, DialogButton } from "@/components/admin/Dialog";
import { demoPayouts } from "@/components/admin/demo";
import {
  Avatar, BTN_GHOST, DemoBanner, DemoTag, EmptyState, ErrorState, Fact,
  FilterChips, IconAlert, IconCheck, IconEye, IconRefresh, IconSend, Notice,
  PageHeader, Pill, SearchInput, SkeletonRows, Toggle, classifyAdminError,
  type PillTone,
} from "@/components/admin/ui";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import {
  PAYOUT_RULE, eligibleAtOf, fmtAccraDate, isAwaitingAuthorization, maskAccount,
  notYetEligible, payoutStatusLabel,
} from "@/lib/payout";

interface PayoutDecision { adminName: string; decision: string; note: string | null; at: string }

interface Payout {
  id: string; publicId: string; amountMinor: string; currency: string; status: string;
  providerKey?: string | null;
  commissionMinor?: string; netMinor?: string;
  destination: { kind: string; account: string; name: string; network: string | null };
  requestedAt: string; merchantName: string; merchantPublicId: string;
  approvals: number; failureReason: string | null;
  source?: string; scheduledFor?: string | null; merchantEmail?: string | null;
  eligibleAt?: string | null; eligible_at?: string | null;
  decisions?: PayoutDecision[];
}

const fmtDT = (iso: string) => new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
const kindLabel = (kind: string) => (kind === "momo" ? "Mobile money" : kind === "bank" ? "Bank account" : kind);
const dayKey = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, new Date())) return "Today";
  if (sameDay(d, new Date(Date.now() - 86_400_000))) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
};
const FINISHED = ["paid", "rejected"];

const STATUS_TONE: Record<string, PillTone> = {
  paid: "green",
  approved: "mint",
  processing: "indigo",
  awaiting_authorization: "warn",
  pending: "warn",
  rejected: "red",
  failed: "red",
  unknown: "red",
};

/**
 * The withdrawal queue.
 *
 * Next-day rule (owner order, 26 Dec 2026): today's collections
 * open tomorrow (Africa/Accra) and an admin authorizes every
 * payout before any Paystack transfer. The authorization queue
 * leads the page; legacy `pending` rows are the same state as
 * `awaiting_authorization`. A failed payout is retried with
 * Re-authorize (the same authorize endpoint).
 *
 * finance and owner only — see CAPABILITIES.
 */
export default function PayoutsPage() {
  const [rows, setRows] = useState<Payout[] | null>(null);
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [details, setDetails] = useState<Payout | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);
  // "Clear the section" (owner, 2026-10-09): hide payouts that are
  // finished with — paid or rejected — so the queue shows only
  // what still needs work. View-only: nothing is deleted, and the
  // choice is remembered on this device.
  const [hideFinished, setHideFinished] = useState(false);
  useEffect(() => {
    try { setHideFinished(localStorage.getItem("admin_payouts_hide_finished") === "1"); } catch { /* private mode */ }
    // Deep links from the Overview's Needs attention cards
    // (/admin/payouts?status=failed) land on the filtered list:
    // read the query once on mount. window.location, not
    // useSearchParams, so no Suspense boundary is needed.
    try {
      const wanted = new URLSearchParams(window.location.search).get("status") ?? "";
      if (["awaiting_authorization", "pending", "approved", "processing", "paid", "failed", "rejected", "unknown"].includes(wanted)) {
        setStatus(wanted === "pending" ? "awaiting_authorization" : wanted);
      }
    } catch { /* ignore */ }
  }, []);
  const toggleHideFinished = () => {
    setHideFinished((v) => {
      try { localStorage.setItem("admin_payouts_hide_finished", v ? "0" : "1"); } catch { /* ignore */ }
      return !v;
    });
  };

  const load = useCallback(() => {
    // Always load the full list: the authorization queue must be
    // complete whatever status filter the record list is showing.
    api<{ data: Payout[] }>("/admin/payouts")
      .then((r) => { setRows(Array.isArray(r.data) ? r.data : []); setDemo(false); setLoadError(null); })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          setRows(demoPayouts());
          setDemo(true);
        } else {
          setRows([]);
          setDemo(false);
        }
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  /* ── Platform-wide withdrawals + payouts switches ─────────────
     Owner-only on the API (same guard as the payments toggle), so
     the cards simply never render for roles that cannot use them.
     Withdrawals (migration 017) gates NEW requests and automated
     queueing; payouts (migration 028) gates SENDING the approved
     queue — the two are independent, so payouts can stay open
     while withdrawals are paused. Marking a payout paid stays
     available under either pause: that is a human decision, not
     an automatic send. */
  const [wdEnabled, setWdEnabled] = useState<boolean | null>(null);
  const [wdBusy, setWdBusy] = useState(false);
  const [wdConfirm, setWdConfirm] = useState(false);
  const [poEnabled, setPoEnabled] = useState<boolean | null>(null);
  const [poBusy, setPoBusy] = useState(false);
  const [poConfirm, setPoConfirm] = useState(false);

  useEffect(() => {
    api<{ withdrawals_enabled?: boolean; payouts_enabled?: boolean }>("/admin/settings")
      .then((r) => {
        setWdEnabled(r.withdrawals_enabled !== false);
        setPoEnabled(r.payouts_enabled !== false);
      })
      .catch(() => {
        setWdEnabled(null);
        setPoEnabled(null);
      });
  }, []);

  async function doToggleWithdrawals(next: boolean) {
    setWdConfirm(false);
    setWdBusy(true);
    try {
      await api("/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ withdrawals_enabled: next }),
      });
      setWdEnabled(next);
      setNote({
        tone: "ok",
        text: next
          ? "Withdrawals are open — merchants can request payouts again."
          : "Withdrawals paused — merchants can no longer request new payouts.",
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setWdBusy(false);
    }
  }

  function toggleWithdrawals() {
    if (wdEnabled === null || demo) return;
    // Pausing is the consequential direction: it gets a dialog.
    if (wdEnabled) setWdConfirm(true);
    else void doToggleWithdrawals(true);
  }

  async function doTogglePayouts(next: boolean) {
    setPoConfirm(false);
    setPoBusy(true);
    try {
      await api("/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ payouts_enabled: next }),
      });
      setPoEnabled(next);
      setNote({
        tone: "ok",
        text: next
          ? "Payout sending is open — authorized Paystack payouts will go out again."
          : "Payout sending paused — authorized Paystack payouts will wait until it reopens.",
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setPoBusy(false);
    }
  }

  function togglePayouts() {
    if (poEnabled === null || demo) return;
    // Pausing is the consequential direction: it gets a dialog.
    if (poEnabled) setPoConfirm(true);
    else void doTogglePayouts(true);
  }

  /* ── Authorization actions ────────────────────────────────────
     Authorize / Reject a queued payout, or Re-authorize a failed
     one (same endpoint — a retry). Plain confirm first, server
     error verbatim, list refreshed after every action. */
  const [confirmAction, setConfirmAction] = useState<{ payout: Payout; action: "authorize" | "reject" } | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  async function doPayoutAction() {
    if (!confirmAction || demo) return;
    const { payout, action } = confirmAction;
    setActionBusy(payout.publicId);
    try {
      const r = await api<{ message?: string; status?: string }>(
        `/admin/payouts/${encodeURIComponent(payout.publicId)}/${action}`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setConfirmAction(null);
      setNote({
        tone: "ok",
        text: r.message ?? (action === "authorize"
          ? `Payout ${payout.publicId} authorized.`
          : `Payout ${payout.publicId} rejected.`),
      });
      load();
    } catch (e) {
      setConfirmAction(null);
      setNote({ tone: "error", text: (e as Error).message });
      load();
    } finally {
      setActionBusy(null);
    }
  }

  const queue = (rows ?? []).filter((p) => isAwaitingAuthorization(p.status));
  const waiting = queue.length;
  const hasManual = (rows ?? []).some((p) => p.providerKey === "manual");
  const visibleRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (rows ?? []).filter((p) =>
      (!status || (status === "awaiting_authorization" ? isAwaitingAuthorization(p.status) : p.status === status)) &&
      (!hideFinished || !FINISHED.includes(p.status)) &&
      (!needle ||
        `${p.merchantName} ${p.destination.name} ${p.destination.account} ${p.publicId} ${p.merchantPublicId}`
          .toLowerCase()
          .includes(needle)),
    );
  }, [rows, hideFinished, search, status]);

  const summary = useMemo(() => {
    const list = rows ?? [];
    const count = (s: string) => list.filter((p) => p.status === s).length;
    return {
      awaiting: list.filter((p) => isAwaitingAuthorization(p.status)).length,
      processing: count("processing") + count("approved"),
      failed: count("failed"),
      unknown: count("unknown"),
      paidNet: list
        .filter((p) => p.status === "paid")
        .reduce((a, p) => a + BigInt(p.netMinor ?? p.amountMinor), 0n),
    };
  }, [rows]);

  // In the demo preview the switches show their sample state,
  // disabled — the real cards stay hidden for roles the API
  // refuses, exactly as before.
  const wdShown = demo ? true : wdEnabled;
  const poShown = demo ? true : poEnabled;

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Withdrawals"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        {PAYOUT_RULE}
        {waiting > 0 ? ` ${waiting} payout${waiting === 1 ? "" : "s"} awaiting authorization.` : ""}
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={load} />}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Finance and owner only"}
          body={
            loadError.kind === "auth"
              ? "The withdrawals queue needs an admin session."
              : "Only finance and owner accounts can see withdrawals."
          }
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={load}
        />
      ) : (
        <>
          {note && <Notice tone={note.tone}>{note.text}</Notice>}

          {/* ── Authorization queue ─────────────────────────────── */}
          <section aria-label="Authorization queue" className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="type-display text-[1.15rem] text-[#0C1210]">Authorization queue</h2>
              <span className="type-mono text-[0.78rem] text-[#5B6B61]">
                {rows === null ? "loading…" : `${queue.length} awaiting authorization`}
              </span>
              {demo && <DemoTag />}
            </div>
            <p className="mt-1 text-[0.84rem] leading-relaxed text-[#5B6B61]">{PAYOUT_RULE}</p>
            {rows !== null && queue.length === 0 && (
              <p className="mt-3 text-[0.88rem] text-[#5B6B61]">Nothing awaiting authorization.</p>
            )}
            {queue.length > 0 && (
              <ul className="mt-2 divide-y divide-[#E3EBE5]">
                {queue.map((p) => {
                  const eligibleAt = eligibleAtOf(p);
                  const eligibleDate = fmtAccraDate(eligibleAt);
                  const tooEarly = notYetEligible(eligibleAt);
                  const busy = actionBusy === p.publicId;
                  return (
                    <li key={p.id} className="py-4">
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <span className="pm-num break-words text-[1.35rem] font-extrabold leading-none text-[#0C1210]">
                          {ghs(p.netMinor ?? p.amountMinor)}
                        </span>
                        <span className="min-w-0 break-words font-semibold text-[0.95rem] text-[#0C1210]">{p.merchantName}</span>
                        <Pill tone="warn" dot>awaiting authorization</Pill>
                      </div>
                      <p className="mt-1.5 break-words text-[0.86rem] leading-relaxed text-[#33413A]">
                        {p.destination.name} · {maskAccount(p.destination.account)}
                        {p.destination.network ? ` · ${p.destination.network}` : ""} · {kindLabel(p.destination.kind)}
                      </p>
                      <p className="type-mono mt-1 break-words text-[0.74rem] leading-relaxed text-[#5B6B61]">
                        requested {fmtDT(p.requestedAt)}
                        {eligibleDate ? ` · eligible ${eligibleDate}` : ""}
                        {p.netMinor !== undefined ? ` · requested ${ghs(p.amountMinor)} · commission ${ghs(p.commissionMinor ?? "0")}` : ""}
                      </p>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={demo || busy || tooEarly}
                          onClick={() => setConfirmAction({ payout: p, action: "authorize" })}
                          className="type-label inline-flex min-h-10 items-center rounded-full bg-[#052E22] px-5 py-2 text-[0.86rem] font-semibold text-white transition hover:bg-[#0A7C42] active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {busy ? "Working…" : "Authorize"}
                        </button>
                        <button
                          type="button"
                          disabled={demo || busy}
                          onClick={() => setConfirmAction({ payout: p, action: "reject" })}
                          className="type-label inline-flex min-h-10 items-center rounded-full border border-[#D92D20]/50 bg-white px-5 py-2 text-[0.86rem] font-semibold text-[#B42318] transition hover:bg-[#FDECEC] active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          Reject
                        </button>
                        {tooEarly && eligibleDate && (
                          <span className="text-[0.82rem] text-[#7A5510]">Eligible {eligibleDate} — authorize from then.</span>
                        )}
                        {demo && <span className="text-[0.82rem] text-[#7A5510]">Demo preview — actions disabled.</span>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {(wdShown !== null || poShown !== null) && (
            <div className="grid lg:grid-cols-2 gap-3 sm:gap-4">
              {wdShown !== null && (
                <SwitchCard
                  title="Withdrawal requests"
                  on={wdShown}
                  busy={wdBusy}
                  disabled={demo}
                  onToggle={toggleWithdrawals}
                  label={wdShown ? "Pause withdrawals" : "Reopen withdrawals"}
                  body={
                    wdShown
                      ? "Merchants can request withdrawals. Every request waits for admin authorization."
                      : "Paused: merchants cannot request new withdrawals. Requests already awaiting authorization can still be authorized — whether they send is controlled by the payout sending switch."
                  }
                />
              )}
              {poShown !== null && (
                <SwitchCard
                  title="Payout sending"
                  on={poShown}
                  busy={poBusy}
                  disabled={demo}
                  onToggle={togglePayouts}
                  label={poShown ? "Pause payout sending" : "Reopen payout sending"}
                  body={
                    poShown
                      ? "Authorized Paystack payouts are sent by transfer. Manual payouts never are — pay them outside PrimeMarket Pay, then mark them paid."
                      : "Paused: authorized Paystack payouts will wait until this reopens. Independent of the withdrawal requests switch."
                  }
                />
              )}
            </div>
          )}

          {rows !== null && rows.length > 0 && (
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
              <MiniStat label="Awaiting authorization" value={String(summary.awaiting)} sub="In the queue above" danger={summary.awaiting > 0} />
              <MiniStat label="In flight" value={String(summary.processing)} sub="Authorized or processing" />
              <MiniStat label="Failed" value={String(summary.failed)} sub="Re-authorize to retry" danger={summary.failed > 0} />
              <MiniStat label="Needing checks" value={String(summary.unknown)} sub="Paystack never confirmed" danger={summary.unknown > 0} />
              <MiniStat label="Paid in this view" value={ghs(summary.paidNet.toString())} sub="Net sent to merchants" />
            </div>
          )}

          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Status filter"
              options={[
                { value: "", label: "all" },
                { value: "awaiting_authorization", label: "awaiting authorization" },
                { value: "approved", label: "authorized" },
                { value: "processing", label: "processing" },
                { value: "paid", label: "paid" },
                { value: "failed", label: "failed" },
                { value: "rejected", label: "rejected" },
                { value: "unknown", label: "unknown" },
              ]}
              value={status}
              onChange={setStatus}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search merchant or reference"
              label="Search withdrawals"
              className="w-full sm:w-[320px] sm:ml-auto"
            />
          </div>

          <div className="flex items-center gap-3 flex-wrap -mt-2">
            <button
              onClick={toggleHideFinished}
              aria-pressed={hideFinished}
              className={`type-label text-[0.8rem] px-3.5 py-1.5 rounded-full border cursor-pointer transition active:scale-[0.97] ${
                hideFinished
                  ? "border-[#052E22] text-white bg-[#052E22]"
                  : "border-[#DCE5DF] bg-white text-[#5B6B61] hover:border-[#0A7C42]"
              }`}
            >
              {hideFinished ? "Finished hidden · Show them" : "Clear finished"}
            </button>
            <span className="text-[0.78rem] text-[#7A8A80]">
              Paid and rejected withdrawals {hideFinished ? "are hidden" : "stay visible"} — clearing only changes this view, records are kept.
            </span>
          </div>

          {rows !== null && hasManual && (
            <p className="text-[0.84rem] leading-relaxed text-[#5B6B61] bg-white border border-[#DCE5DF] rounded-2xl px-4 py-3">
              Manual withdrawals (tagged “Manual”) are paid outside PrimeMarket Pay — pay the merchant
              yourself, then mark the payout paid. They never go out by transfer, so don&apos;t wait for one.
            </p>
          )}

          <div className="grid gap-3">
            {rows === null && <SkeletonRows n={4} />}
            {rows?.length === 0 && (
              <EmptyState
                icon={<IconSend size={26} />}
                title="No withdrawals match"
                body="Merchants request these from their dashboard. Each request waits here for admin authorization."
              />
            )}
            {rows !== null && rows.length > 0 && visibleRows.length === 0 && (
              <EmptyState
                icon={<IconCheck size={26} />}
                title="All caught up"
                body={
                  search
                    ? "Nothing in this queue matches that search."
                    : "The finished withdrawals are hidden. Use “Finished hidden · Show them” above to bring them back."
                }
              />
            )}

            {visibleRows.map((p, i) => {
              // The amount a withdrawal is SHOWN as in admin is the
              // deducted amount — the net after the withdrawal
              // commission (owner's rule, 2026-10-08). The requested
              // gross and the commission are the breakdown, on the right.
              const shownMinor = p.netMinor ?? p.amountMinor;
              const showDay = i === 0 || dayKey(visibleRows[i - 1].requestedAt) !== dayKey(p.requestedAt);
              const paid = p.status === "paid";
              const attention = ["failed", "unknown"].includes(p.status);
              return (
                <Fragment key={p.id}>
                  {showDay && (
                    <p className="pm-label mt-3 first:mt-0">{dayLabel(p.requestedAt)}</p>
                  )}
                  <article
                    className={
                      paid
                        ? "relative overflow-hidden rounded-3xl bg-[#052E22] text-white p-4 sm:p-5 shadow-[0_18px_44px_-20px_rgba(5,46,34,0.6)]"
                        : `pm-card p-4 sm:p-5 ${p.status === "rejected" ? "opacity-60" : ""} ${attention ? "!border-[#D92D20]/45" : ""}`
                    }
                  >
                    {paid && (
                      <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(360px_180px_at_92%_0%,rgba(10,124,66,0.5),transparent_65%)]" />
                    )}
                    <div className="relative flex items-start gap-3 flex-wrap">
                      <Avatar name={p.merchantName} size={42} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2.5 flex-wrap">
                          <span className={`pm-num text-[1.55rem] font-extrabold leading-none ${paid ? "text-white" : "text-[#0C1210]"}`}>
                            {ghs(shownMinor)}
                          </span>
                          <Pill tone={STATUS_TONE[p.status] ?? "neutral"} dot>{payoutStatusLabel(p.status)}</Pill>
                          {p.providerKey === "manual" && <Pill tone={paid ? "dark" : "neutral"}>Manual</Pill>}
                          {demo && <DemoTag />}
                        </div>
                        <p className={`font-semibold text-[0.95rem] mt-2 ${paid ? "text-white" : "text-[#0C1210]"}`}>
                          {p.merchantName}
                        </p>
                        <p className={`type-mono text-[0.74rem] mt-0.5 break-words ${paid ? "text-white/70" : "text-[#5B6B61]"}`}>
                          {p.destination.name} · {p.destination.account}
                          {p.destination.network && (
                            <> · <NetworkLogo network={p.destination.network} className="inline h-3.5 w-auto align-[-2px]" /> {p.destination.network}</>
                          )} · {p.publicId}
                        </p>
                        <p className={`type-mono text-[0.72rem] mt-0.5 ${paid ? "text-white/50" : "text-[#7A8A80]"}`}>
                          requested {fmtDT(p.requestedAt)}
                          {fmtAccraDate(eligibleAtOf(p)) ? ` · eligible ${fmtAccraDate(eligibleAtOf(p))}` : ""}
                          {p.source === "auto_withdrawal" ? " · automatic nightly withdrawal" : ""}
                        </p>
                      </div>

                      {p.netMinor !== undefined && (
                        <div className="min-w-0 basis-full min-[480px]:basis-auto min-[480px]:shrink-0 min-[480px]:ml-auto min-[480px]:text-right">
                          <p className={`pm-label ${paid ? "!text-white/45" : ""}`}>Requested</p>
                          <p className={`pm-num text-[1.05rem] font-bold mt-1 ${paid ? "text-white" : "text-[#0C1210]"}`}>
                            {ghs(p.amountMinor)}
                          </p>
                          <p className={`type-mono text-[0.72rem] mt-0.5 ${paid ? "text-white/60" : "text-[#5B6B61]"}`}>
                            commission {ghs(p.commissionMinor ?? "0")} · net is the headline
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Error text belongs on payouts that still need
                        attention. Once a payout is paid or the decision
                        is confirmed, the card drops the message (owner,
                        2026-10-09) — it stays readable in Details. */}
                    {p.failureReason && attention && (
                      <p className="relative flex items-start gap-2 text-[0.85rem] leading-relaxed text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/35 rounded-xl px-3.5 py-2.5 mt-3.5">
                        <IconAlert size={16} className="shrink-0 mt-[1px]" />
                        <span>{p.failureReason}</span>
                      </p>
                    )}

                    <div className={`relative flex gap-2 flex-wrap mt-4 pt-4 border-t ${paid ? "border-white/15" : "border-[#E3EBE5]"}`}>
                      {p.status === "failed" && (
                        <button
                          type="button"
                          disabled={demo || actionBusy === p.publicId}
                          onClick={() => setConfirmAction({ payout: p, action: "authorize" })}
                          className="type-label inline-flex min-h-10 items-center rounded-full bg-[#052E22] px-5 py-2 text-[0.86rem] font-semibold text-white transition hover:bg-[#0A7C42] active:scale-[0.98] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {actionBusy === p.publicId ? "Working…" : "Re-authorize"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setDetails(p)}
                        className={
                          paid
                            ? "type-label inline-flex items-center gap-2 text-[0.84rem] px-4 py-2 rounded-full border border-white/25 text-white hover:bg-white/10 transition active:scale-[0.98] cursor-pointer"
                            : BTN_GHOST
                        }
                      >
                        <IconEye size={15} /> Details
                      </button>
                    </div>
                  </article>
                </Fragment>
              );
            })}
          </div>

          <p className="text-[0.82rem] text-[#5B6B61] max-w-[72ch] leading-relaxed">
            A payout marked unknown means Paystack never confirmed it. It is never re-sent
            automatically, because the money may already have left. Resolve it against the Paystack
            statement before changing its status.
          </p>
        </>
      )}

      <PayoutDetail payout={details} demo={demo} onClose={() => setDetails(null)} />

      <Dialog
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        title={confirmAction?.action === "reject"
          ? "Reject this payout?"
          : confirmAction?.payout.status === "failed"
            ? "Re-authorize this payout?"
            : "Authorize this payout?"}
      >
        {confirmAction && (
          <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed break-words">
            {ghs(confirmAction.payout.netMinor ?? confirmAction.payout.amountMinor)} to{" "}
            {confirmAction.payout.merchantName} · {confirmAction.payout.destination.name} ·{" "}
            {maskAccount(confirmAction.payout.destination.account)}
            {confirmAction.payout.destination.network ? ` · ${confirmAction.payout.destination.network}` : ""}.
            {confirmAction.action === "reject"
              ? " It will not be sent."
              : " It will be sent by Paystack transfer."}
          </p>
        )}
        <DialogActions>
          <DialogButton onClick={() => setConfirmAction(null)}>Cancel</DialogButton>
          <DialogButton
            tone={confirmAction?.action === "reject" ? "stop" : "go"}
            busy={actionBusy !== null}
            onClick={() => void doPayoutAction()}
          >
            {actionBusy !== null
              ? "Working…"
              : confirmAction?.action === "reject"
                ? "Reject payout"
                : confirmAction?.payout.status === "failed"
                  ? "Re-authorize payout"
                  : "Authorize payout"}
          </DialogButton>
        </DialogActions>
      </Dialog>

      <Dialog open={wdConfirm} onClose={() => setWdConfirm(false)} title="Pause withdrawals?">
        <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
          Merchants will no longer be able to request new withdrawals.
          Requests already awaiting authorization can still be authorized;
          whether they send depends on the payout sending switch.
          You can reopen withdrawals here at any time.
        </p>
        <DialogActions>
          <DialogButton onClick={() => setWdConfirm(false)}>Keep open</DialogButton>
          <DialogButton tone="stop" busy={wdBusy} onClick={() => void doToggleWithdrawals(false)}>
            {wdBusy ? "Pausing…" : "Pause withdrawals"}
          </DialogButton>
        </DialogActions>
      </Dialog>

      <Dialog open={poConfirm} onClose={() => setPoConfirm(false)} title="Pause payout sending?">
        <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
          Authorized Paystack payouts will wait until payout sending
          reopens. Manual payouts are never sent
          by the worker anyway. Nothing is failed or
          lost: the queue resumes on its own when you reopen it. Withdrawal
          requests are unaffected; use the switch above for those.
          You can reopen payout sending here at any time.
        </p>
        <DialogActions>
          <DialogButton onClick={() => setPoConfirm(false)}>Keep open</DialogButton>
          <DialogButton tone="stop" busy={poBusy} onClick={() => void doTogglePayouts(false)}>
            {poBusy ? "Pausing…" : "Pause payout sending"}
          </DialogButton>
        </DialogActions>
      </Dialog>
    </div>
  );
}

function SwitchCard({
  title, body, on, busy, disabled, onToggle, label,
}: {
  title: string; body: string; on: boolean; busy: boolean;
  disabled?: boolean; onToggle: () => void; label: string;
}) {
  return (
    <section className={`pm-card p-4 sm:p-5 ${!on ? "!border-[#D92D20]/45" : ""}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="type-display text-[1.02rem] text-[#0C1210]">{title}</h2>
            <Pill tone={on ? "mint" : "solidRed"} dot>{on ? "Open" : "Paused"}</Pill>
            {disabled && <DemoTag />}
          </div>
          <p className="text-[0.83rem] text-[#5B6B61] mt-1.5 leading-relaxed">{body}</p>
        </div>
        <Toggle on={on} onClick={onToggle} disabled={busy || disabled} label={label} dangerWhenOff />
      </div>
    </section>
  );
}

function MiniStat({ label, value, sub, danger }: { label: string; value: string; sub: string; danger?: boolean }) {
  return (
    <div className={`pm-card p-4 ${danger ? "!border-[#D92D20]/45" : ""}`}>
      <p className="pm-label">{label}</p>
      <p className={`pm-num text-[1.4rem] font-extrabold leading-none mt-2 break-words ${danger ? "text-[#B42318]" : "text-[#0C1210]"}`}>
        {value}
      </p>
      <p className="text-[0.76rem] text-[#5B6B61] mt-1.5 leading-relaxed">{sub}</p>
    </div>
  );
}

/**
 * The full withdrawal record — everything an admin needs before
 * money moves: who it is for, exactly where it goes, the complete
 * amount split, where the request came from, its eligible date,
 * and every decision recorded so far.
 */
function PayoutDetail({
  payout: p, demo, onClose,
}: {
  payout: Payout | null;
  demo: boolean;
  onClose: () => void;
}) {
  if (!p) return null;
  const gross = BigInt(p.amountMinor);
  const commission = BigInt(p.commissionMinor ?? "0");
  const net = BigInt(p.netMinor ?? p.amountMinor);
  const rate = gross > 0n ? (Number(commission) / Number(gross)) * 100 : 0;
  const netPct = gross > 0n ? Number((net * 10000n) / gross) / 100 : 100;
  const rows: Array<[string, React.ReactNode]> = [
    ["Status", payoutStatusLabel(p.status)],
    ["Gateway", p.providerKey === "manual"
      ? "Manual — paid outside PrimeMarket Pay, then marked paid"
      : p.providerKey
        ? p.providerKey === "paystack" ? "Paystack" : `${p.providerKey} (historical record)`
        : "Paystack"],
    ["Merchant", `${p.merchantName} (${p.merchantPublicId})`],
    ...(p.merchantEmail ? [["Merchant email", p.merchantEmail] as [string, React.ReactNode]] : []),
    ["Send to", kindLabel(p.destination.kind)],
    ...(p.destination.network
      ? [[
          "Network",
          <span key="network" className="inline-flex items-center gap-1.5">
            <NetworkLogo network={p.destination.network} className="h-4 w-auto" />
            {p.destination.network}
          </span>,
        ] as [string, React.ReactNode]]
      : []),
    ["Account number", p.destination.account],
    ["Account name", p.destination.name],
    ["Requested at", fmtDT(p.requestedAt)],
    ...(fmtAccraDate(eligibleAtOf(p)) ? [["Eligible", fmtAccraDate(eligibleAtOf(p))] as [string, React.ReactNode]] : []),
    ["Source", p.source === "auto_withdrawal" ? "Automatic nightly withdrawal" : "Merchant request"],
    ...(p.scheduledFor ? [["Scheduled for", fmtDT(p.scheduledFor)] as [string, string]] : []),
    ...(p.failureReason ? [["Failure reason", p.failureReason] as [string, string]] : []),
  ];
  return (
    <section id="payout-detail" aria-label={`Withdrawal ${p.publicId}`} className="border-t border-[#DCE5DF] pt-5">
      <button type="button" onClick={onClose} className="text-[0.88rem] font-semibold text-[#0A7C42] cursor-pointer">← Back to payouts</button>
      <h2 className="type-display text-[1.4rem] text-[#0C1210] mt-4 break-all">Withdrawal {p.publicId}</h2>
      {demo && <p className="text-[0.82rem] text-[#7A5510] mt-1">Demo preview record</p>}
      <div className="py-4">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <p className="pm-num text-[1.6rem] font-extrabold text-[#0C1210]">{ghs(net.toString())}</p>
          <p className="text-[0.84rem] text-[#5B6B61]">
            net to send · of {ghs(p.amountMinor)} requested · commission {ghs(commission.toString())} ({rate.toFixed(1)}%)
          </p>
        </div>
        <div className="flex h-2.5 rounded-full overflow-hidden mt-3 bg-[#FDECEC]" role="img" aria-label={`Net ${netPct.toFixed(1)} percent, commission ${(100 - netPct).toFixed(1)} percent`}>
          <div className="bg-[#0A7C42]" style={{ width: `${netPct}%` }} />
          <div className="bg-[#D92D20] flex-1" />
        </div>
        <div className="flex justify-between type-mono text-[0.64rem] uppercase tracking-[0.08em] mt-1.5">
          <span className="text-[#14532D]">Net {netPct.toFixed(1)}%</span>
          <span className="text-[#B42318]">Commission {(100 - netPct).toFixed(1)}%</span>
        </div>
      </div>

      <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 mt-5">
        {rows.map(([label, value]) => (
          <Fact key={label} label={label}>{value}</Fact>
        ))}
      </dl>

      <div className="mt-5 pt-4 border-t border-[#E3EBE5]">
        <p className="pm-label mb-2">Decision history</p>
        {p.decisions && p.decisions.length > 0 ? (
          <ul className="grid gap-2">
            {p.decisions.map((d, i) => (
              <li key={i} className="text-[0.86rem] text-[#5B6B61]">
                <span className="font-semibold text-[#0C1210]">{d.adminName}</span> — {d.decision === "approve" || d.decision === "authorize" ? "authorized" : "rejected"} · {fmtDT(d.at)}
                {d.note && <span className="block text-[0.82rem] italic mt-0.5">“{d.note}”</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[0.86rem] text-[#5B6B61]">No decisions recorded yet.</p>
        )}
      </div>

      <div className="flex gap-2 flex-wrap mt-6">
        <DialogButton onClick={onClose}>Back</DialogButton>
      </div>
    </section>
  );
}
