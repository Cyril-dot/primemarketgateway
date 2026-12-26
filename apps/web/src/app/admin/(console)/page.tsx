"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api, formatMoney } from "@/lib/api";
import { demoDailyVolume, demoOverview } from "@/components/admin/demo";
import {
  DemoBanner, DemoTag, EmptyState, ErrorState, IconAlert, IconArrowRight,
  IconCheck, IconClock, IconDoc, IconRefund, IconRefresh, IconScale,
  IconSend, IconStore, KpiCard, PageHeader, SectionCard, SkeletonCards,
  classifyAdminError, BTN_GHOST,
} from "@/components/admin/ui";

interface Overview {
  stats: {
    merchantsTotal: number; merchantsActive: number; merchantsPending: number; merchantsSuspended: number;
    chargesUnresolved: number; reviewOpen: number;
    chargesStuck: number; oldestStuckChargeId: string | null; oldestStuckAgeMinutes: number | null;
    payoutsWaiting: number; payoutsFailed: number; payoutsUnknown: number; webhooksDead: number;
    todayVolumeMinor: number; commissionTotalMinor: number; withdrawnTotalMinor: number;
    lastSettlementAt: string | null;
  };
  audit: Array<{ action: string; created_at: string; admin_name: string | null; merchant_name: string | null }>;
  viewer: { role: string };
}

type LoadState =
  | { kind: "loading" }
  | { kind: "auth"; message: string }
  | { kind: "forbidden"; message: string }
  | { kind: "live"; data: Overview }
  | { kind: "demo"; data: Overview; message: string };

/**
 * Platform overview (v7).
 *
 * Ordered by what needs a human, not by what looks impressive:
 * money made today and commission kept up top, merchant counts
 * as KPIs, then every queue where somebody is waiting, linked
 * straight into the filtered page that clears it.
 *
 * Data honesty: the overview payload carries no success count
 * and no daily series, so neither is invented here. The volume
 * chart renders only in the labelled demo preview; live mode
 * shows the merchant mix and audit trail the payload does carry.
 */
export default function AdminOverview() {
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const load = useCallback(() => {
    setState({ kind: "loading" });
    api<Overview>("/admin/overview")
      .then((data) => setState({ kind: "live", data }))
      .catch((e) => {
        const c = classifyAdminError(e);
        if (c.kind === "unreachable") {
          setState({ kind: "demo", data: demoOverview(), message: c.message });
        } else {
          setState({ kind: c.kind, message: c.message });
        }
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  if (state.kind === "loading") {
    return (
      <div className="grid gap-5">
        <PageHeader title="Overview">Loading the platform picture…</PageHeader>
        <div className="rounded-3xl bg-[#052E22]/90 h-[190px] animate-pulse" aria-label="Loading" />
        <SkeletonCards n={4} />
        <SkeletonCards n={3} className="sm:grid-cols-3" />
      </div>
    );
  }

  if (state.kind === "auth" || state.kind === "forbidden") {
    return (
      <div className="grid gap-5">
        <PageHeader title="Overview" />
        <ErrorState
          title={state.kind === "auth" ? "Not signed in" : "Your role can't see the overview"}
          body={
            state.kind === "auth"
              ? "The console needs an admin session. Sign in and the platform picture will be here."
              : "The overview is limited to roles with platform visibility. Your other rooms are still in the sidebar."
          }
          detail={state.message}
          signIn={state.kind === "auth"}
          onRetry={load}
        />
      </div>
    );
  }

  const demo = state.kind === "demo";
  const data = state.data;
  const s = data.stats;

  // Anything above zero here is somebody waiting on us.
  const needsAttention: Array<{
    label: string; detail: string; value: number; href: string;
    severity: "red" | "amber"; icon: React.ReactNode;
  }> = [
    { label: "Applications awaiting review", detail: "KYB decisions owed to new merchants", value: s.merchantsPending, href: "/admin/applications", severity: "amber", icon: <IconDoc size={19} /> },
    { label: "Payouts awaiting authorization", detail: "Next-day payouts waiting for admin authorization", value: s.payoutsWaiting, href: "/admin/payouts", severity: "amber", icon: <IconSend size={19} /> },
    // Failed payouts: Paystack refused the send, so the payout is
    // `failed` — never silently approved — and the admin re-drives it
    // by hand. Unknown payouts are timeouts Paystack never
    // confirmed: money may have moved, so they need a human check,
    // never a blind re-send. Both link into the filtered list.
    { label: "Failed payouts", detail: "Provider refused — re-authorize to retry", value: s.payoutsFailed, href: "/admin/payouts?status=failed", severity: "red", icon: <IconAlert size={19} /> },
    { label: "Payouts needing checks", detail: "Paystack never confirmed — check before re-sending", value: s.payoutsUnknown, href: "/admin/payouts?status=unknown", severity: "red", icon: <IconScale size={19} /> },
    { label: "Stuck payments", detail: "15+ minutes with no resolution, plus manual review", value: s.chargesStuck, href: "/admin/stuck", severity: "red", icon: <IconClock size={19} /> },
    { label: "Unresolved charges", detail: "Charges not yet in a final state", value: s.chargesUnresolved, href: "/admin/merchants", severity: "amber", icon: <IconRefund size={19} /> },
    { label: "Ledger items in review", detail: "Journal entries held for a human look", value: s.reviewOpen, href: "/admin/merchants", severity: "amber", icon: <IconDoc size={19} /> },
    { label: "Dead webhook deliveries", detail: "Merchants not hearing about their payments", value: s.webhooksDead, href: "/admin/merchants", severity: "amber", icon: <IconAlert size={19} /> },
  ];
  const openQueues = needsAttention.filter((n) => n.value > 0).length;

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Overview"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        {demo ? (
          <>Sample {data.viewer.role} view — not a real session</>
        ) : (
          <>Signed in as <span className="type-mono text-[0.84rem]">{data.viewer.role}</span></>
        )}
        {openQueues > 0
          ? ` · ${openQueues} queue${openQueues === 1 ? "" : "s"} need${openQueues === 1 ? "s" : ""} a human.`
          : " · every queue is clear."}
      </PageHeader>

      {demo && <DemoBanner detail={state.message} onRetry={load} />}

      {/* ── Money hero ─────────────────────────────────────────── */}
      <section className="relative overflow-hidden rounded-3xl bg-[#052E22] text-white shadow-[0_24px_60px_-24px_rgba(5,46,34,0.55)]">
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-[radial-gradient(560px_300px_at_88%_0%,rgba(10,124,66,0.5),transparent_65%),radial-gradient(420px_260px_at_0%_110%,rgba(217,45,32,0.18),transparent_60%)]"
        />
        <div className="relative p-5 sm:p-7">
          <div className="flex flex-wrap items-center gap-2">
            <p className="type-mono text-[0.62rem] tracking-[0.16em] uppercase text-white/50">
              Platform money
            </p>
            {demo && <DemoTag />}
            <span className="type-mono ml-auto text-[0.66rem] text-white/50">
              Last payment credited:{" "}
              <span className="text-white/85">
                {s.lastSettlementAt
                  ? new Date(s.lastSettlementAt).toLocaleString(undefined, {
                      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
                    })
                  : "none recorded"}
              </span>
            </span>
          </div>

          <div className="grid sm:grid-cols-3 gap-6 sm:gap-0 mt-5">
            <div className="min-w-0 sm:pr-6">
              <p className="pm-num text-[2rem] sm:text-[2.35rem] font-extrabold leading-none break-words">
                {formatMoney(s.todayVolumeMinor, "GHS")}
              </p>
              <p className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-[#6CE9A6] mt-2.5">Made today</p>
              <p className="text-[0.82rem] text-white/60 mt-1">Succeeded payments, today</p>
            </div>
            <div className="min-w-0 sm:border-l sm:border-white/12 sm:px-6">
              <p className="pm-num text-[2rem] sm:text-[2.35rem] font-extrabold leading-none break-words">
                {formatMoney(s.commissionTotalMinor, "GHS")}
              </p>
              <p className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-[#FF9D94] mt-2.5">
                Withdrawal commission earned
              </p>
              {/* The base the commission was taken from, next to the
                  figure: commission on WITHDRAWALS, all time — not a
                  share of "Made today" beside it (owner order,
                  2026-11-27). The rate is admin-set and per-merchant
                  rates can differ, so no single % is claimed here. */}
              <p className="text-[0.82rem] text-white/60 mt-1">
                From {formatMoney(s.withdrawnTotalMinor, "GHS")} withdrawn · all time
              </p>
            </div>
            <div className="min-w-0 sm:border-l sm:border-white/12 sm:pl-6">
              <p className="pm-num text-[2rem] sm:text-[2.35rem] font-extrabold leading-none break-words">
                {formatMoney(s.withdrawnTotalMinor, "GHS")}
              </p>
              <p className="type-mono text-[0.62rem] uppercase tracking-[0.14em] text-white/60 mt-2.5">
                Withdrawn by merchants
              </p>
              <p className="text-[0.82rem] text-white/60 mt-1">Gross, all time</p>
            </div>
          </div>
        </div>
        <div aria-hidden="true" className="relative h-1 bg-gradient-to-r from-[#D92D20] via-[#0A7C42] to-transparent" />
      </section>

      {/* ── Merchant KPIs ──────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <KpiCard label="Total merchants" value={s.merchantsTotal} sub="Every account on the platform" icon={<IconStore size={19} />} tone="dark" href="/admin/merchants" />
        <KpiCard label="Active" value={s.merchantsActive} sub="Live and taking real money" icon={<IconCheck size={19} />} tone="green" href="/admin/merchants?status=active" />
        <KpiCard label="Pending" value={s.merchantsPending} sub="Waiting on a KYB decision" icon={<IconClock size={19} />} tone="amber" href="/admin/applications" />
        <KpiCard label="Suspended" value={s.merchantsSuspended} sub="Stopped — money owed stays owed" icon={<IconAlert size={19} />} tone="red" href="/admin/merchants?status=suspended" />
      </div>

      {demo && <DemoVolumeChart />}

      {/* ── Queues + mix ───────────────────────────────────────── */}
      <div className="grid lg:grid-cols-[minmax(0,1fr)_320px] gap-5 sm:gap-6 items-start">
        <SectionCard
          title="Needs attention"
          sub={openQueues > 0 ? "Ordered by who is waiting. Each card opens the filtered queue that clears it." : "Every queue is clear right now."}
          actions={openQueues > 0 ? (
            <span className="type-mono rounded-full bg-[#D92D20] px-2.5 py-1 text-[0.64rem] font-semibold text-white">
              {openQueues} open
            </span>
          ) : undefined}
        >
          <div className="grid sm:grid-cols-2 gap-3">
            {needsAttention.map((n) => {
              const hot = n.value > 0;
              return (
                <Link
                  key={n.label}
                  href={n.href}
                  className={`group rounded-2xl border p-4 transition active:scale-[0.99] ${
                    hot
                      ? n.severity === "red"
                        ? "border-[#D92D20]/40 bg-[#FDECEC]/60 hover:border-[#D92D20]"
                        : "border-[#E8A13A]/60 bg-[#FBF3DF]/70 hover:border-[#E8A13A]"
                      : "border-[#E3EBE5] bg-[#F8FAF8] hover:border-[#0A7C42]/50"
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <span
                      className={`grid place-items-center h-9 w-9 rounded-xl shrink-0 ${
                        hot
                          ? n.severity === "red"
                            ? "bg-[#D92D20] text-white"
                            : "bg-[#E8A13A] text-[#3D2A05]"
                          : "bg-[#EAF4EE] text-[#0A7C42]"
                      }`}
                    >
                      {hot ? n.icon : <IconCheck size={18} />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className={`pm-num text-[1.5rem] font-extrabold leading-none ${hot ? "text-[#0C1210]" : "text-[#9AA79E]"}`}>
                        {n.value}
                      </p>
                      <p className="text-[0.88rem] font-semibold text-[#0C1210] mt-1.5 leading-snug">{n.label}</p>
                      <p className="text-[0.78rem] text-[#5B6B61] mt-0.5 leading-relaxed">{n.detail}</p>
                    </div>
                    <IconArrowRight
                      size={16}
                      className="shrink-0 mt-1 text-[#9AA79E] transition-transform group-hover:translate-x-0.5 group-hover:text-[#0A7C42]"
                    />
                  </div>
                </Link>
              );
            })}
          </div>
        </SectionCard>

        <MerchantMix s={s} />
      </div>

      {/* ── Audit ──────────────────────────────────────────────── */}
      <SectionCard
        title="Recent admin activity"
        sub="The audit trail, newest first. Every console action lands here against a name."
        pad={false}
      >
        {data.audit.length === 0 ? (
          <div className="px-5 pb-5">
            <EmptyState
              title="Nothing yet"
              body="No admin actions have been recorded. Approvals, payouts and settings changes will appear here."
            />
          </div>
        ) : (
          <ol className="relative px-4 sm:px-5 pb-2">
            {data.audit.map((a, i) => (
              <li key={i} className="relative flex gap-3.5 py-3 border-b border-[#E3EBE5] last:border-b-0">
                <span className="relative flex flex-col items-center">
                  <span
                    aria-hidden="true"
                    className={`mt-1.5 h-2.5 w-2.5 rounded-full ring-4 shrink-0 ${
                      /reject|suspend|fail/i.test(a.action)
                        ? "bg-[#D92D20] ring-[#FDECEC]"
                        : /approve|paid|sent/i.test(a.action)
                          ? "bg-[#0A7C42] ring-[#EAF4EE]"
                          : "bg-[#052E22] ring-[#E3EBE5]"
                    }`}
                  />
                </span>
                <div className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                  <span className="text-[0.9rem] font-semibold text-[#0C1210] capitalize">
                    {a.action.replace(/[._]/g, " ")}
                  </span>
                  <span className="text-[0.84rem] text-[#5B6B61]">
                    {a.admin_name ?? "system"}
                    {a.merchant_name ? <> on <span className="font-medium text-[#33413A]">{a.merchant_name}</span></> : ""}
                  </span>
                  <span className="type-mono ml-auto text-[0.72rem] text-[#7A8A80] whitespace-nowrap">
                    {new Date(a.created_at).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" })}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        )}
      </SectionCard>
    </div>
  );
}

/** Merchant mix donut — real proportions from the payload. */
function MerchantMix({ s }: { s: Overview["stats"] }) {
  const other = Math.max(0, s.merchantsTotal - s.merchantsActive - s.merchantsPending - s.merchantsSuspended);
  const slices = [
    { label: "Active", value: s.merchantsActive, color: "#0A7C42" },
    { label: "Pending", value: s.merchantsPending, color: "#E8A13A" },
    { label: "Suspended", value: s.merchantsSuspended, color: "#D92D20" },
    { label: "Other states", value: other, color: "#C9D4CC" },
  ].filter((x) => x.value > 0);
  const total = Math.max(1, s.merchantsTotal);
  const R = 52;
  const C = 2 * Math.PI * R;
  let offset = 0;

  return (
    <SectionCard title="Merchant mix" sub="Where every account sits right now.">
      <div className="flex items-center gap-4 min-w-0">
        <div className="relative shrink-0">
          <svg width="96" height="96" viewBox="0 0 132 132" role="img" aria-label={`Merchant mix: ${slices.map((x) => `${x.label} ${x.value}`).join(", ")}`}>
            <circle cx="66" cy="66" r={R} fill="none" stroke="#E3EBE5" strokeWidth="15" />
            {slices.map((x) => {
              const frac = x.value / total;
              const dash = Math.max(0, frac * C - 2);
              const el = (
                <circle
                  key={x.label}
                  cx="66" cy="66" r={R} fill="none"
                  stroke={x.color} strokeWidth="15" strokeLinecap="butt"
                  strokeDasharray={`${dash} ${C - dash}`}
                  strokeDashoffset={-offset * C}
                  transform="rotate(-90 66 66)"
                />
              );
              offset += frac;
              return el;
            })}
          </svg>
          <div className="absolute inset-0 grid place-items-center text-center">
            <div>
              <p className="pm-num text-[1.5rem] font-extrabold leading-none text-[#0C1210]">{s.merchantsTotal}</p>
              <p className="pm-label mt-1">merchants</p>
            </div>
          </div>
        </div>
        <ul className="grid gap-2.5 min-w-0 flex-1">
          {slices.map((x) => (
            <li key={x.label} className="flex items-center gap-2.5 text-[0.86rem]">
              <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[4px] shrink-0" style={{ background: x.color }} />
              <span className="text-[#33413A] truncate">{x.label}</span>
              <span className="type-mono ml-auto text-[0.8rem] text-[#0C1210] font-medium">{x.value}</span>
              <span className="type-mono text-[0.72rem] text-[#7A8A80] w-9 shrink-0 text-right">
                {Math.round((x.value / total) * 100)}%
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className="grid grid-cols-2 gap-3 mt-5 pt-4 border-t border-[#E3EBE5]">
        <div>
          <p className="pm-num text-[1.15rem] font-bold text-[#0C1210]">{s.chargesUnresolved}</p>
          <p className="pm-label mt-1">Unresolved charges</p>
        </div>
        <div>
          <p className="pm-num text-[1.15rem] font-bold text-[#0C1210]">{s.reviewOpen}</p>
          <p className="pm-label mt-1">Ledger in review</p>
        </div>
      </div>
    </SectionCard>
  );
}

/**
 * Demo-only volume chart. The live overview payload has no daily
 * series, so this never renders against real data — it exists so
 * the offline preview shows the intended chart craft, labelled.
 */
function DemoVolumeChart() {
  const rows = demoDailyVolume();
  const max = Math.max(...rows.map((r) => r.minor));
  const total = rows.reduce((a, r) => a + r.minor, 0);
  const W = 720;
  const H = 190;
  const PAD = 8;
  const step = (W - PAD * 2) / rows.length;
  const barW = Math.min(30, step * 0.58);
  const points = rows.map((r, i) => {
    const x = PAD + step * i + step / 2;
    const y = H - 26 - (r.minor / max) * (H - 56);
    return { x, y, r };
  });
  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const area = `${line} L${points[points.length - 1].x.toFixed(1)},${H - 26} L${points[0].x.toFixed(1)},${H - 26} Z`;

  return (
    <SectionCard
      title="Collection volume — last 14 days"
      sub="Sample series for layout review. The live overview endpoint does not expose a daily series yet, so this chart never renders against real data."
      actions={<DemoTag />}
    >
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 mb-3">
        <p className="pm-num text-[1.4rem] font-extrabold text-[#0C1210]">{formatMoney(total, "GHS")}</p>
        <p className="text-[0.82rem] text-[#5B6B61]">sample total · {rows.reduce((a, r) => a + r.count, 0)} payments</p>
      </div>
      <div className="overflow-x-auto -mx-1 px-1">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[520px]" role="img" aria-label="Demo daily collection volume, last 14 days">
          <defs>
            <linearGradient id="pm-admin-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#0A7C42" stopOpacity="0.28" />
              <stop offset="100%" stopColor="#0A7C42" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {[0.25, 0.5, 0.75, 1].map((f) => (
            <line key={f} x1={PAD} x2={W - PAD} y1={H - 26 - f * (H - 56)} y2={H - 26 - f * (H - 56)} stroke="#E3EBE5" strokeDasharray="3 5" />
          ))}
          {points.map((p, i) => (
            <rect
              key={p.r.day}
              x={p.x - barW / 2}
              y={p.y}
              width={barW}
              height={H - 26 - p.y}
              rx="4"
              fill="#052E22"
              opacity={i === points.length - 1 ? 0.85 : 0.16}
            >
              <title>{`${p.r.label}: ${formatMoney(p.r.minor, "GHS")} · ${p.r.count} payments (demo)`}</title>
            </rect>
          ))}
          <path d={area} fill="url(#pm-admin-area)" />
          <path d={line} fill="none" stroke="#0A7C42" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
          {points.map((p, i) => (
            <circle key={p.r.day} cx={p.x} cy={p.y} r={i === points.length - 1 ? 4.5 : 3} fill="#fff" stroke={i === points.length - 1 ? "#D92D20" : "#0A7C42"} strokeWidth="2" />
          ))}
          {points.filter((_, i) => i % 2 === 0 || i === points.length - 1).map((p) => (
            <text key={p.r.day} x={p.x} y={H - 8} textAnchor="middle" fontSize="10" fill="#7A8A80" fontFamily="var(--font-mono)">
              {p.r.label}
            </text>
          ))}
        </svg>
      </div>
    </SectionCard>
  );
}
