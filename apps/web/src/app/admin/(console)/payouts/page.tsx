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

interface PayoutDecision { adminName: string; decision: string; note: string | null; at: string }

interface Payout {
  id: string; publicId: string; amountMinor: string; currency: string; status: string;
  providerKey?: string | null;
  commissionMinor?: string; netMinor?: string;
  destination: { kind: string; account: string; name: string; network: string | null };
  requestedAt: string; merchantName: string; merchantPublicId: string;
  approvals: number; failureReason: string | null;
  source?: string; scheduledFor?: string | null; merchantEmail?: string | null;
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
  pending: "warn",
  rejected: "red",
  failed: "red",
  unknown: "red",
};

/**
 * The withdrawal queue (v7).
 *
 * No approval lock (owner order, 2026-11-27 — the ≥ GH₵1,000
 * approval tier is REMOVED): payouts are created approved and
 * sent straight through at any amount, so this page is a record
 * of what went out, not a gate. Payouts parked as `pending` by
 * the old lock are re-driven by the worker. Rows that
 * still show `pending` are legacy rows mid-drain — they need no
 * decision, only the worker.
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
      if (["pending", "approved", "processing", "paid", "failed", "rejected", "unknown"].includes(wanted)) setStatus(wanted);
    } catch { /* ignore */ }
  }, []);
  const toggleHideFinished = () => {
    setHideFinished((v) => {
      try { localStorage.setItem("admin_payouts_hide_finished", v ? "0" : "1"); } catch { /* ignore */ }
      return !v;
    });
  };

  const load = useCallback(() => {
    const q = new URLSearchParams();
    if (status) q.set("status", status);
    api<{ data: Payout[] }>(`/admin/payouts?${q}`)
      .then((r) => { setRows(r.data); setDemo(false); setLoadError(null); })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          const all = demoPayouts();
          setRows(status ? all.filter((p) => p.status === status) : all);
          setDemo(true);
        } else {
          setRows([]);
          setDemo(false);
        }
      });
  }, [status]);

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
          ? "Payout sending is open — approved Paystack payouts will go out again."
          : "Payout sending paused — approved Paystack payouts will wait until it reopens.",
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

  const waiting = (rows ?? []).filter((p) => p.status === "pending").length;
  const hasManual = (rows ?? []).some((p) => p.providerKey === "manual");
  const visibleRows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (rows ?? []).filter((p) =>
      (!hideFinished || !FINISHED.includes(p.status)) &&
      (!needle ||
        `${p.merchantName} ${p.destination.name} ${p.destination.account} ${p.publicId} ${p.merchantPublicId}`
          .toLowerCase()
          .includes(needle)),
    );
  }, [rows, hideFinished, search]);

  const summary = useMemo(() => {
    const list = rows ?? [];
    const count = (s: string) => list.filter((p) => p.status === s).length;
    return {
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
        Payouts send straight through at any amount — no approval lock.
        {waiting > 0 ? ` ${waiting} legacy pending row(s) draining via the worker.` : ""}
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
                      ? "Merchants can request withdrawals and automated withdrawals queue as normal."
                      : "Paused: merchants cannot request new withdrawals and automated withdrawals have stopped queueing. Requests already in the queue below can still be approved — whether they send is controlled by the payout sending switch."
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
                      ? "Approved Paystack payouts go out on instant dispatch as normal. Manual payouts never do — pay them outside PrimeMarket Pay, then mark them paid."
                      : "Paused: approved Paystack payouts will wait — instant dispatch sends nothing — until this reopens. Independent of the withdrawal requests switch."
                  }
                />
              )}
            </div>
          )}

          {rows !== null && rows.length > 0 && (
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <MiniStat label="In flight" value={String(summary.processing)} sub="Approved or processing" />
              <MiniStat label="Failed" value={String(summary.failed)} sub="Provider refused — re-drive by hand" danger={summary.failed > 0} />
              <MiniStat label="Needing checks" value={String(summary.unknown)} sub="Paystack never confirmed" danger={summary.unknown > 0} />
              <MiniStat label="Paid in this view" value={ghs(summary.paidNet.toString())} sub="Net sent to merchants" />
            </div>
          )}

          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Status filter"
              options={["", "pending", "approved", "processing", "paid", "failed", "rejected", "unknown"]
                .map((s) => ({ value: s, label: (s || "all").replace(/_/g, " ") }))}
              value={status}
              onChange={setStatus}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search merchant, destination or reference"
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

          {note && <Notice tone={note.tone}>{note.text}</Notice>}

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
                body="Merchants request these from their dashboard. When one lands, it sends straight through — no approval lock."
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
                          <Pill tone={STATUS_TONE[p.status] ?? "neutral"} dot>{p.status.replace(/_/g, " ")}</Pill>
                          {p.providerKey === "manual" && <Pill tone={paid ? "dark" : "neutral"}>Manual</Pill>}
                          {demo && <DemoTag />}
                        </div>
                        <p className={`font-semibold text-[0.95rem] mt-2 ${paid ? "text-white" : "text-[#0C1210]"}`}>
                          {p.merchantName}
                        </p>
                        <p className={`type-mono text-[0.74rem] mt-0.5 break-all ${paid ? "text-white/70" : "text-[#5B6B61]"}`}>
                          {p.destination.name} · {p.destination.account}
                          {p.destination.network && (
                            <> · <NetworkLogo network={p.destination.network} className="inline h-3.5 w-auto align-[-2px]" /> {p.destination.network}</>
                          )} · {p.publicId}
                        </p>
                        <p className={`type-mono text-[0.72rem] mt-0.5 ${paid ? "text-white/50" : "text-[#7A8A80]"}`}>
                          requested {fmtDT(p.requestedAt)}
                          {p.source === "auto_withdrawal" ? " · automatic nightly withdrawal" : ""}
                        </p>
                      </div>

                      {p.netMinor !== undefined && (
                        <div className="text-right shrink-0 ml-auto">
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

      <Dialog open={wdConfirm} onClose={() => setWdConfirm(false)} title="Pause withdrawals?">
        <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
          Merchants will no longer be able to request new withdrawals, and automated
          withdrawals will stop queueing. Requests already in the queue can still be
          approved; whether they send depends on the payout sending switch.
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
          Approved Paystack payouts will wait — instant dispatch will
          send nothing — until payout sending reopens. Manual payouts are never sent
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
 * amount split, where the request came from, and every decision
 * recorded so far (legacy rows only — no new payout waits on a
 * decision any more).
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
    ["Status", p.status.replace(/_/g, " ")],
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
                <span className="font-semibold text-[#0C1210]">{d.adminName}</span> — {d.decision === "approve" ? "approved" : "rejected"} · {fmtDT(d.at)}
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
