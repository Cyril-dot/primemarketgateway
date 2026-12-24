"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import { api, ghs } from "@/lib/api";
import { demoSweepLog } from "@/components/admin/demo";
import {
  Avatar, BTN_GHOST, DemoBanner, DemoTag, EmptyState, ErrorState, FilterChips,
  IconAlert, IconRefresh, IconSweep, KpiCard, PageHeader, Pill, SearchInput,
  SkeletonCards, SkeletonRows, classifyAdminError,
} from "@/components/admin/ui";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";

/**
 * Auto-sweep log (owner order, 2026-11-27; v7 polish).
 *
 * Every automatic sweep of the Yebeck float to an admin wallet,
 * newest first — amount, recipient admin (name + wallet), time,
 * Yebeck reference, status (sent / failed with reason). Per-day
 * totals group the sent sweeps by day, with a grand total at the
 * top. The log is append-only: rows are never deleted, so what is
 * here is the whole history of platform money leaving the gateway.
 */

interface SweepLogRow {
  id: string;
  amount_minor: string;
  admin_user_id: string | null;
  admin_name: string;
  destination_kind: string;
  destination_account: string;
  destination_network: string | null;
  destination_bank_code: string | null;
  yebeck_reference: string | null;
  status: "sending" | "sent" | "failed";
  failure_reason: string | null;
  created_at: string;
  completed_at: string | null;
}

interface SweepLogView {
  data: SweepLogRow[];
  per_day: Array<{ day: string; total_minor: string }>;
  grand_total_minor: string;
}

function dayLabel(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  if (day === today) return "Today";
  if (day === yesterday) return "Yesterday";
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}

function walletLabel(r: SweepLogRow): string {
  if (r.destination_kind === "mobile_money") {
    return `${r.destination_network ?? ""} ${r.destination_account}`.trim();
  }
  return `bank ${r.destination_bank_code ?? ""} · ${r.destination_account}`.trim();
}

export default function SweepLogPage() {
  const [view, setView] = useState<SweepLogView | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");

  const load = useCallback(() => {
    api<SweepLogView>("/admin/sweep-logs")
      .then((v) => { setView(v); setDemo(false); setLoadError(null); })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          setView(demoSweepLog());
          setDemo(true);
        } else {
          setView(null);
          setDemo(false);
        }
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => view?.data ?? [], [view]);
  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return rows.filter((r) =>
      (!status || r.status === status) &&
      (!needle ||
        `${r.admin_name} ${r.destination_account} ${r.yebeck_reference ?? ""}`.toLowerCase().includes(needle)),
    );
  }, [rows, status, search]);

  const byDay = new Map<string, SweepLogRow[]>();
  for (const r of visible) {
    const day = r.created_at.slice(0, 10);
    const list = byDay.get(day) ?? [];
    list.push(r);
    byDay.set(day, list);
  }
  const days = [...byDay.keys()].sort().reverse();

  const sent = rows.filter((r) => r.status === "sent");
  const failed = rows.filter((r) => r.status === "failed");
  const lastSweep = sent[0] ?? rows[0] ?? null;

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Sweep log"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Every automatic sweep of the Yebeck float to an admin wallet. When the balance reaches the
        threshold the full balance is sent — no commission, no fee — and the sweep rotates across the
        admins who set a wallet.
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={load} />}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Admins only"}
          body="Only admins can see the sweep log. Sign in with an admin account."
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={load}
        />
      ) : view === null ? (
        <>
          <SkeletonCards n={4} />
          <SkeletonRows n={3} />
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <KpiCard
              label="Total swept"
              value={ghs(view.grand_total_minor)}
              sub="Sent sweeps, all time"
              icon={<IconSweep size={19} />}
              tone="dark"
            />
            <KpiCard
              label="Sweeps sent"
              value={sent.length}
              sub="Full float, no commission, no fee"
              icon={<IconSweep size={19} />}
              tone="green"
            />
            <KpiCard
              label="Failed"
              value={failed.length}
              sub={failed.length > 0 ? "Float stayed in the gateway — see reasons below" : "Every sweep landed"}
              icon={<IconAlert size={19} />}
              tone={failed.length > 0 ? "red" : "neutral"}
            />
            <KpiCard
              label="Last sweep"
              value={lastSweep ? ghs(lastSweep.amount_minor) : "—"}
              sub={
                lastSweep
                  ? `${new Date(lastSweep.created_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })} · to ${lastSweep.admin_name}`
                  : "No sweep has run yet"
              }
              icon={<IconSweep size={19} />}
              tone="amber"
            />
          </div>

          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Filter sweeps by status"
              value={status}
              onChange={setStatus}
              options={[
                { value: "", label: "All", count: rows.length },
                { value: "sent", label: "Sent", count: sent.length },
                { value: "sending", label: "Sending", count: rows.filter((r) => r.status === "sending").length },
                { value: "failed", label: "Failed", count: failed.length },
              ]}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search admin, wallet or reference"
              label="Search sweep log"
              className="w-full sm:w-[320px] sm:ml-auto"
            />
          </div>

          {rows.length === 0 ? (
            <EmptyState
              icon={<IconSweep size={26} />}
              title="No sweeps yet"
              body="The first one lands here the moment the Yebeck balance reaches the threshold and an admin wallet is set in Settings."
            />
          ) : visible.length === 0 ? (
            <EmptyState
              icon={<IconSweep size={26} />}
              title="No sweeps match"
              body="Nothing in the log matches this filter and search together."
              action={
                <button type="button" className={BTN_GHOST} onClick={() => { setStatus(""); setSearch(""); }}>
                  Clear filter and search
                </button>
              }
            />
          ) : (
            days.map((day) => {
              const dayRows = byDay.get(day) ?? [];
              const dayTotal = view.per_day.find((d) => d.day === day);
              const filteredTotal = dayRows
                .filter((r) => r.status === "sent")
                .reduce((a, r) => a + BigInt(r.amount_minor), 0n);
              return (
                <section key={day} className="pm-card overflow-hidden">
                  <div className="flex items-baseline justify-between gap-3 flex-wrap px-4 sm:px-5 pt-4 sm:pt-5 pb-3 border-b border-[#E3EBE5] bg-[#F8FAF8]">
                    <h2 className="type-display text-[1.02rem] text-[#0C1210]">{dayLabel(day)}</h2>
                    <p className="text-[0.82rem] text-[#5B6B61]">
                      <span className="type-mono text-[0.72rem] uppercase tracking-[0.08em] mr-2">
                        {status || search ? "shown sent total" : "day total"}
                      </span>
                      <span className="pm-num font-bold text-[1rem] text-[#0C1210]">
                        {status || search
                          ? ghs(filteredTotal.toString())
                          : dayTotal
                            ? ghs(dayTotal.total_minor)
                            : "—"}
                      </span>
                    </p>
                  </div>
                  <ul className="divide-y divide-[#E3EBE5]">
                    {dayRows.map((r) => (
                      <li key={r.id} className="px-4 sm:px-5 py-3.5 pm-row-hover">
                        <div className="flex items-start gap-3 flex-wrap">
                          <Avatar name={r.admin_name} size={38} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-2.5 flex-wrap">
                              <span className="pm-num text-[1.2rem] font-extrabold leading-none text-[#0C1210]">
                                {ghs(r.amount_minor)}
                              </span>
                              <Pill tone={r.status === "sent" ? "green" : r.status === "failed" ? "red" : "warn"} dot>
                                {r.status}
                              </Pill>
                              {demo && <DemoTag />}
                            </div>
                            <p className="text-[0.87rem] text-[#33413A] mt-1.5 break-words">
                              To <b className="text-[#0C1210]">{r.admin_name}</b> —{" "}
                              {r.destination_network && (
                                <NetworkLogo network={r.destination_network} className="inline h-3.5 w-auto align-[-2px] mr-1" />
                              )}
                              <span className="type-mono text-[0.82rem]">{walletLabel(r)}</span>
                            </p>
                            {r.yebeck_reference && (
                              <p className="type-mono text-[0.72rem] text-[#7A8A80] mt-0.5 break-all">
                                Yebeck ref: {r.yebeck_reference}
                              </p>
                            )}
                            {r.status === "failed" && r.failure_reason && (
                              <p className="flex items-start gap-2 text-[0.84rem] leading-relaxed text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/30 rounded-xl px-3 py-2 mt-2.5">
                                <IconAlert size={15} className="shrink-0 mt-[1px]" />
                                <span>{r.failure_reason}</span>
                              </p>
                            )}
                          </div>
                          <p className="type-mono text-[0.72rem] text-[#7A8A80] whitespace-nowrap shrink-0 text-right">
                            {new Date(r.created_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                            {r.completed_at && r.status === "sent" && (
                              <span className="block mt-0.5">
                                landed {new Date(r.completed_at).toLocaleTimeString("en-GB", { timeStyle: "short" })}
                              </span>
                            )}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })
          )}

          <p className="text-[0.82rem] text-[#5B6B61] max-w-[72ch] leading-relaxed">
            This log is append-only: rows are never deleted, so what is here is the whole history of
            platform money leaving the gateway by auto-sweep.
          </p>
        </>
      )}
    </div>
  );
}
