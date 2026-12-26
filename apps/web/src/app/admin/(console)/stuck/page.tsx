"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, formatMoney } from "@/lib/api";
import { demoOverview } from "@/components/admin/demo";
import {
  Avatar, BTN_GHOST, DemoBanner, DemoTag, EmptyState, ErrorState, FilterChips,
  IconAlert, IconCheck, IconClock, IconRefresh, KpiCard, PageHeader, Pill,
  SkeletonCards, SkeletonRows, classifyAdminError, type PillTone,
} from "@/components/admin/ui";

interface StuckCharge {
  publicId: string; merchantName: string; status: string;
  requestedMinor: number; amountMinor: number; currency: string;
  createdAt: string; ageMinutes: number; isToday: boolean;
  providerKey: string | null; hasRef: boolean;
  reviewReason: string | null; reviewDetail: string | null; reason: string;
}

interface Overview {
  stats: {
    chargesStuck: number; oldestStuckChargeId: string | null; oldestStuckAgeMinutes: number | null;
    lastSettlementAt: string | null;
  };
  stuckCharges: StuckCharge[];
  viewer: { role: string };
}

type LoadState =
  | { kind: "loading" }
  | { kind: "auth"; message: string }
  | { kind: "forbidden"; message: string }
  | { kind: "live"; data: Overview }
  | { kind: "demo"; data: Overview; message: string };

/** "5641 min" reads badly; "3d 22h" does not. */
function ageLabel(min: number): string {
  if (min < 60) return `${min} min`;
  if (min < 1440) return `${Math.floor(min / 60)}h ${min % 60}m`;
  return `${Math.floor(min / 1440)}d ${Math.floor((min % 1440) / 60)}h`;
}

function ageTone(min: number): PillTone {
  if (min >= 1440) return "solidRed";
  if (min >= 240) return "red";
  return "warn";
}

/**
 * Stuck payments — the never-again guardrail's own tab (2026-11-27,
 * owner order; v7 polish). A charge lands here when it sits
 * non-terminal past 15 minutes, or in manual review at any age —
 * manual review never auto-resolves, so it must be visible
 * somewhere or it vanishes.
 *
 * There is deliberately no "resolve" button: resolution happens
 * through the worker recheck and the Paystack statement, and this
 * page says so instead of offering an action that does not exist.
 */
export default function StuckPayments() {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [filter, setFilter] = useState("all");

  const load = useCallback(() => {
    setState({ kind: "loading" });
    api<Overview>("/admin/overview")
      .then((data) => setState({ kind: "live", data }))
      .catch((e) => {
        const c = classifyAdminError(e);
        if (c.kind === "unreachable") {
          const d = demoOverview();
          setState({
            kind: "demo",
            message: c.message,
            data: {
              stats: {
                chargesStuck: d.stats.chargesStuck,
                oldestStuckChargeId: d.stats.oldestStuckChargeId,
                oldestStuckAgeMinutes: d.stats.oldestStuckAgeMinutes,
                lastSettlementAt: d.stats.lastSettlementAt,
              },
              stuckCharges: d.stuckCharges,
              viewer: d.viewer,
            },
          });
        } else {
          setState({ kind: c.kind, message: c.message });
        }
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  const stuck = useMemo(() => {
    if (state.kind !== "live" && state.kind !== "demo") return [];
    // The api and the frontend deploy separately on one push; until
    // the api is on the new commit, stuckCharges is absent — treat
    // it as an empty list rather than crashing the page.
    return state.data.stuckCharges ?? [];
  }, [state]);

  const visible = useMemo(() => {
    switch (filter) {
      case "today": return stuck.filter((c) => c.isToday);
      case "review": return stuck.filter((c) => c.status === "manual_review" || c.reviewReason);
      case "noref": return stuck.filter((c) => !c.hasRef);
      default: return stuck;
    }
  }, [stuck, filter]);

  if (state.kind === "loading") {
    return (
      <div className="grid gap-5">
        <PageHeader title="Stuck payments">Checking for payments with no resolution…</PageHeader>
        <SkeletonCards n={4} />
        <SkeletonRows n={3} />
      </div>
    );
  }

  if (state.kind === "auth" || state.kind === "forbidden") {
    return (
      <div className="grid gap-5">
        <PageHeader title="Stuck payments" />
        <ErrorState
          title={state.kind === "auth" ? "Not signed in" : "Your role can't see stuck payments"}
          body={
            state.kind === "auth"
              ? "This queue needs an admin session — customers may be out of pocket, so it is never public."
              : "Stuck-payment visibility follows the overview permission."
          }
          detail={state.message}
          signIn={state.kind === "auth"}
          onRetry={load}
        />
      </div>
    );
  }

  const demo = state.kind === "demo";
  const s = state.data.stats;
  const manualReview = stuck.filter((c) => c.status === "manual_review" || c.reviewReason).length;
  const noRef = stuck.filter((c) => !c.hasRef).length;
  const atRiskMinor = stuck.reduce((a, c) => a + c.requestedMinor, 0);
  const lastCredited = s.lastSettlementAt
    ? new Date(s.lastSettlementAt).toLocaleString(undefined, {
        day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
      })
    : "none recorded";

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Stuck payments"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Payments with no resolution for 15+ minutes, plus any in manual review. Customers may have been
        debited without the merchant being credited — check the review items and the worker log, do not
        wait for a merchant to complain.
      </PageHeader>

      {demo && <DemoBanner detail={state.message} onRetry={load} />}

      {s.chargesStuck > 0 || stuck.length > 0 ? (
        <>
          <section className="relative overflow-hidden rounded-3xl bg-[#B42318] text-white shadow-[0_24px_60px_-24px_rgba(180,35,24,0.65)]">
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-[radial-gradient(520px_280px_at_90%_0%,rgba(255,255,255,0.16),transparent_60%)]"
            />
            <div className="relative p-5 sm:p-7 flex flex-wrap items-start gap-4">
              <span className="grid place-items-center h-12 w-12 rounded-2xl bg-white/15 ring-1 ring-white/25 shrink-0">
                <IconAlert size={24} />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="type-display text-[1.35rem] sm:text-[1.55rem] leading-tight">
                  {s.chargesStuck > 0
                    ? `${s.chargesStuck} payment${s.chargesStuck === 1 ? "" : "s"} stuck — no resolution for 15+ minutes`
                    : `${stuck.length} payment${stuck.length === 1 ? "" : "s"} in manual review`}
                </h2>
                <p className="text-[0.9rem] text-white/85 mt-1.5 leading-relaxed max-w-[68ch]">
                  {s.oldestStuckAgeMinutes != null
                    ? `Oldest ${s.oldestStuckChargeId ?? "charge"} is ${ageLabel(s.oldestStuckAgeMinutes)} old. `
                    : ""}
                  Customers may have been debited without the merchant being credited.
                  Last payment credited: {lastCredited}
                  {s.lastSettlementAt ? " — if that predates the fix, the recheck has credited nothing since." : "."}
                </p>
              </div>
              {demo && <DemoTag />}
            </div>
          </section>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <KpiCard
              label="Stuck charges"
              value={s.chargesStuck}
              sub="Non-terminal past 15 minutes"
              icon={<IconClock size={19} />}
              tone="red"
            />
            <KpiCard
              label="In manual review"
              value={manualReview}
              sub="Never auto-resolves — needs a human"
              icon={<IconAlert size={19} />}
              tone="amber"
            />
            <KpiCard
              label="No provider reference"
              value={noRef}
              sub="Prompt may never have reached the phone"
              icon={<IconAlert size={19} />}
              tone="neutral"
            />
            <KpiCard
              label="Value at risk"
              value={formatMoney(atRiskMinor, "GHS")}
              sub="Requested total of the charges below"
              icon={<IconClock size={19} />}
              tone="dark"
            />
          </div>

          <FilterChips
            ariaLabel="Filter stuck payments"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "All", count: stuck.length },
              { value: "today", label: "Today", count: stuck.filter((c) => c.isToday).length },
              { value: "review", label: "Manual review", count: manualReview },
              { value: "noref", label: "No provider ref", count: noRef },
            ]}
          />

          {visible.length === 0 ? (
            <EmptyState
              icon={<IconCheck size={26} />}
              title="Nothing in this slice"
              body="No stuck payment matches this filter. The full queue is under All."
              action={
                <button type="button" className={BTN_GHOST} onClick={() => setFilter("all")}>
                  Show all stuck payments
                </button>
              }
            />
          ) : (
            <div className="grid gap-3">
              {visible.map((c) => (
                <article key={c.publicId} className="pm-card p-4 sm:p-5 !border-[#D92D20]/35">
                  <div className="flex items-start gap-3 flex-wrap">
                    <Avatar name={c.merchantName} size={42} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2.5 flex-wrap">
                        <span className="pm-num text-[1.45rem] font-extrabold leading-none text-[#0C1210]">
                          {formatMoney(c.requestedMinor, c.currency)}
                        </span>
                        <Pill tone={ageTone(c.ageMinutes)}>{ageLabel(c.ageMinutes)} old</Pill>
                        {c.isToday && <Pill tone="solidRed">Today</Pill>}
                        <Pill tone={c.status === "manual_review" ? "red" : "warn"} dot>
                          {c.status.replace(/_/g, " ")}
                        </Pill>
                        {demo && <DemoTag />}
                      </div>
                      <p className="font-semibold text-[0.95rem] text-[#0C1210] mt-2">{c.merchantName}</p>
                      <p className="type-mono text-[0.74rem] text-[#5B6B61] mt-0.5 break-all">
                        {c.publicId} · {c.providerKey ? (c.providerKey === "paystack" ? "Paystack" : `${c.providerKey} (historical)`) : "no gateway recorded"} ·{" "}
                        {c.hasRef ? "provider reference on file" : "no provider reference"}
                      </p>
                      <p className="type-mono text-[0.72rem] text-[#7A8A80] mt-0.5">
                        started {new Date(c.createdAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                        {c.amountMinor !== c.requestedMinor
                          ? ` · charged ${formatMoney(c.amountMinor, c.currency)}`
                          : ""}
                      </p>
                    </div>
                  </div>
                  <p className="flex items-start gap-2 text-[0.87rem] leading-relaxed text-[#8F1D14] bg-[#FDECEC] border border-[#D92D20]/30 rounded-xl px-3.5 py-2.5 mt-3.5">
                    <IconAlert size={16} className="shrink-0 mt-[1px]" />
                    <span>
                      {c.reason}
                      {c.reviewDetail ? <span className="block mt-1 opacity-85">{c.reviewDetail}</span> : null}
                    </span>
                  </p>
                </article>
              ))}
            </div>
          )}

          <p className="text-[0.84rem] text-[#5B6B61] max-w-[72ch] leading-relaxed">
            No resolve button lives here on purpose: stuck charges clear through the worker recheck
            once Paystack answers, and manual-review items clear against the Paystack statement.
            Re-charging a customer from this page would risk a double debit.
          </p>
        </>
      ) : (
        <section className="pm-card p-6 sm:p-8 text-center">
          <div className="mx-auto grid place-items-center h-14 w-14 rounded-2xl bg-[#EAF4EE] text-[#0A7C42]">
            <IconCheck size={28} />
          </div>
          <h2 className="type-display text-[1.35rem] text-[#0C1210] mt-4">No stuck payments</h2>
          <p className="text-[0.9rem] text-[#5B6B61] mt-2 max-w-[56ch] mx-auto leading-relaxed">
            Nothing is sitting non-terminal past 15 minutes and nothing is in manual review.
            Last payment credited: {lastCredited}.
          </p>
        </section>
      )}
    </div>
  );
}
