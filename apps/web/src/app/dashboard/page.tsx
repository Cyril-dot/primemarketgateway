"use client";

import Link from "next/link";
import { useEffect, useState, useCallback, useRef } from "react";
import { useMe, useDemo, type Me } from "@/components/dashboard/Shell";
import { Money, Pill, Rows, Empty, LiveMark, SegTabs } from "@/components/dashboard/bits";
import { NetworkTag } from "@/components/dashboard/NetworkTag";
import { NetworkLogo } from "@/components/dashboard/NetworkLogo";
import {
  fillDaily, statsCurrencies, windowTotals, relativeTime, methodSlices,
  type StatsResponse,
} from "@/components/dashboard/charts/series";
import { api, formatMoney } from "@/lib/api";
import { demoPayments, demoPayouts, demoStats, type DemoPayment, type DemoPayout } from "@/lib/demo";

// ── Inline icons (SVG line icons, zero emoji) ────────────────────────────────
type IconProps = { size?: number; className?: string };
function IconArrowRight({ size = 13, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}><path d="M2 8h11M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>;
}
function IconPlus({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" className={className}><path d="M12 5v14M5 12h14"/></svg>;
}
function IconSend({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className}><path d="M21 3 10.5 13.5M21 3l-6.8 18-3.7-7.5L3 9.8 21 3Z"/></svg>;
}
function IconKey({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className}><circle cx="8" cy="15.5" r="4.5"/><path d="m11.2 12.3 8.3-8.3M16.5 7.5l3 3M13.8 10.2l2.4 2.4"/></svg>;
}
function IconPhone({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className}><rect x="7" y="2.5" width="10" height="19" rx="2.4"/><path d="M10.8 18.6h2.4"/></svg>;
}
function IconCard({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className}><rect x="3" y="5.5" width="18" height="13" rx="2.2"/><path d="M3 10h18M6.5 14.8h4"/></svg>;
}
function IconBank({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className}><path d="M4 9.2 12 4l8 5.2"/><path d="M6 9.2V17M10 9.2V17M14 9.2V17M18 9.2V17"/><path d="M4.5 17h15M4.5 20.2h15"/></svg>;
}
function IconChevron({ size = 14, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" className={className}><path d="m9 5 7 7-7 7"/></svg>;
}

type Payment = DemoPayment;
type Payout = DemoPayout;

const POLL_MS = 30_000;

/**
 * Cold-start resilience: the numbers service can take the better
 * part of a minute to wake on the first load of the day, and a
 * single failed attempt used to drop the merchant straight into
 * the error panel. The stats loaders now retry on a lengthening
 * backoff — 5 attempts in all — and the error state is only
 * reached when every attempt has failed.
 */
const STATS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function DeltaChip({ delta, format }: { delta: number | null; format: (d: number) => string }) {
  if (delta === null || !Number.isFinite(delta)) return null;
  const up = delta >= 0;
  return (
    <span className={`type-mono inline-flex items-center gap-1 text-[0.62rem] px-1.5 py-0.5 rounded-full border whitespace-nowrap ${
      up ? "border-[#0A7C42]/35 bg-[#0A7C42]/10 text-[#0A7C42]" : "border-[#D92D20]/40 bg-[#D92D20]/10 text-[#B42318]"
    }`}>
      <svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true" className={up ? "" : "rotate-180"}>
        <path d="M5 1.5 9 8H1Z" />
      </svg>
      {format(Math.abs(delta))}
    </span>
  );
}

const METHOD_STYLE: Record<string, { label: string; color: string; icon: (p: IconProps) => React.ReactNode }> = {
  mobile_money: { label: "Mobile money", color: "#0A7C42", icon: (p) => <IconPhone {...p} /> },
  card: { label: "Card", color: "#D92D20", icon: (p) => <IconCard {...p} /> },
  bank_transfer: { label: "Bank transfer", color: "#052E22", icon: (p) => <IconBank {...p} /> },
};

export default function Overview() {
  const meCtx = useMe();
  const demo = useDemo();
  const [meLive, setMeLive] = useState<Me | null>(null);
  const [payments, setPayments] = useState<Payment[] | null>(null);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [stats60, setStats60] = useState<StatsResponse | null>(null);
  const [stats60Error, setStats60Error] = useState(false);
  const [payouts, setPayouts] = useState<Payout[] | null>(null);
  const [range, setRange] = useState<"7" | "30" | "60">("30");
  const [todayLabel, setTodayLabel] = useState<string>("");
  const stats60Req = useRef(0);

  useEffect(() => {
    setTodayLabel(
      new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })
    );
  }, []);

  const me = meLive ?? meCtx;
  const merchantId = meCtx?.merchant?.id ?? null;

  /* ── Loaders: in demo mode the sample data answers at once —
      no API calls, no retry backoff against a backend that
      isn't there. Live mode keeps the old behaviour. ─────── */
  const loadPayments = useCallback(async () => {
    if (demo) {
      setPayments(demoPayments());
      setLastSync(new Date());
      return;
    }
    try {
      const r = await api<{ data: Payment[] }>("/me/payments");
      setPayments(r.data);
      setLastSync(new Date());
    } catch {
      setPayments((prev) => prev ?? []);
    }
  }, [demo]);

  const loadStats60 = useCallback(() => {
    if (demo) {
      setStats60(demoStats(60));
      setStats60Error(false);
      return;
    }
    const req = ++stats60Req.current;
    setStats60Error(false);
    void (async () => {
      for (let attempt = 0; attempt <= STATS_RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) {
          await sleep(STATS_RETRY_DELAYS_MS[attempt - 1]);
          if (stats60Req.current !== req) return;
        }
        try {
          const r = await api<StatsResponse>("/me/stats?days=60");
          if (stats60Req.current !== req) return;
          setStats60(r);
          setStats60Error(false);
          return;
        } catch {
          if (stats60Req.current !== req) return;
        }
      }
      if (stats60Req.current !== req) return;
      setStats60Error(true);
    })();
  }, [demo]);

  const retryStats = useCallback(() => {
    loadStats60();
  }, [loadStats60]);

  const loadPayouts = useCallback(() => {
    if (demo) {
      setPayouts(demoPayouts());
      return;
    }
    api<{ data: Payout[] }>("/me/payouts").then((r) => setPayouts(r.data)).catch(() => setPayouts([]));
  }, [demo]);

  const loadMe = useCallback(() => {
    if (demo) return;
    api<Me>("/me").then(setMeLive).catch(() => {});
  }, [demo]);

  useEffect(() => {
    if (!merchantId) {
      if (meCtx && !meCtx.merchant) setPayments([]);
      return;
    }
    loadPayments();
    loadStats60();
    loadPayouts();
  }, [merchantId, meCtx, loadPayments, loadStats60, loadPayouts]);

  /* ── Gentle live refresh: 30s, only while the tab is visible
      and only in live mode — demo numbers don't change. ─────── */
  useEffect(() => {
    if (!merchantId || demo) return;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      loadPayments();
      loadMe();
      loadStats60();
      loadPayouts();
    };
    const interval = setInterval(refresh, POLL_MS);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [merchantId, demo, loadPayments, loadMe, loadStats60, loadPayouts]);

  // Not-active merchants never render here: the Shell gate sends
  // them to /pending (the one waiting page) before `me` is set.
  if (!meCtx || !meCtx.merchant) return <Rows n={5} />;

  const m = me!;
  const currencies = statsCurrencies(stats60);
  const cur = currencies[0] ?? "GHS";
  const statsReady = stats60 !== null;

  /* KPI windows, all from the same 60-day stats response:
     today, trailing 7 vs the 7 before, trailing 30 vs the 30
     before. Nothing is invented — a window with no stats yet
     renders as a dash, never as a fake zero. */
  const filled60 = stats60 ? fillDaily(stats60.daily, cur, 60) : [];
  const today = filled60[filled60.length - 1] ?? null;
  const cur7 = filled60.slice(-7);
  const prev7 = filled60.slice(-14, -7);
  const cur30 = filled60.slice(-30);
  const prev30 = filled60.slice(0, 30);
  const vol7 = windowTotals(cur7);
  const vol7Prev = windowTotals(prev7);
  const vol = windowTotals(cur30);
  const volPrev = windowTotals(prev30);
  const vol7Delta = vol7Prev.volumeMinor > 0 ? ((vol7.volumeMinor - vol7Prev.volumeMinor) / vol7Prev.volumeMinor) * 100 : null;
  const volDelta = volPrev.volumeMinor > 0 ? ((vol.volumeMinor - volPrev.volumeMinor) / volPrev.volumeMinor) * 100 : null;
  const rateDelta = vol.rate !== null && volPrev.rate !== null ? (vol.rate - volPrev.rate) * 100 : null;

  const latestPayout = payouts?.[0] ?? null;
  const pendingPayouts = payouts?.filter(
    (p) => !["completed", "paid", "succeeded", "failed", "rejected"].includes(p.status)).length ?? 0;
  const pendingPayments = payments?.filter(
    (p) => !["succeeded", "failed", "rejected"].includes(p.status)).length ?? 0;

  const feed = payments?.slice(0, 8) ?? null;

  /* Mobile money by network, from the payments on screen. */
  const networkRows = (() => {
    const byNetwork = new Map<string, { count: number; totalMinor: number }>();
    for (const p of payments ?? []) {
      if (p.method !== "mobile_money") continue;
      const name = p.network ?? "Other";
      const row = byNetwork.get(name) ?? { count: 0, totalMinor: 0 };
      row.count += 1;
      row.totalMinor += Number(p.amountMinor);
      byNetwork.set(name, row);
    }
    return [...byNetwork.entries()]
      .map(([network, row]) => ({ network, ...row }))
      .sort((a, b) => b.totalMinor - a.totalMinor);
  })();
  const networkMax = Math.max(1, ...networkRows.map((r) => r.totalMinor));

  /* Payment-method split (MoMo / card / bank) from the stats
     method breakdown. The three rails always show — a rail
     with no volume yet reads as zero, it doesn't vanish. */
  const slices = methodSlices(stats60?.methodBreakdown ?? [], cur);
  const methodRows = ["mobile_money", "card", "bank_transfer"].map((method) => {
    const found = slices.find((s) => s.method === method);
    return {
      method,
      label: METHOD_STYLE[method].label,
      color: METHOD_STYLE[method].color,
      count: found?.count ?? 0,
      totalMinor: found?.totalMinor ?? 0,
    };
  });
  for (const s of slices) {
    if (!METHOD_STYLE[s.method]) {
      methodRows.push({ method: s.method, label: s.label, color: "#7A8A80", count: s.count, totalMinor: s.totalMinor });
    }
  }
  const methodTotal = methodRows.reduce((sum, r) => sum + r.totalMinor, 0);
  const donut = (() => {
    if (methodTotal <= 0) return "conic-gradient(#E3EBE5 0% 100%)";
    let acc = 0;
    const parts = methodRows
      .filter((r) => r.totalMinor > 0)
      .map((r) => {
        const start = (acc / methodTotal) * 100;
        acc += r.totalMinor;
        const end = (acc / methodTotal) * 100;
        return `${r.color} ${start.toFixed(2)}% ${end.toFixed(2)}%`;
      });
    return `conic-gradient(${parts.join(", ")})`;
  })();

  /* Collections chart for the chosen range. */
  const rangeDays = Number(range);
  const chartPoints = filled60.slice(-rangeDays);
  const chartMax = Math.max(1, ...chartPoints.map((p) => p.volumeMinor));
  const chartTotals = windowTotals(chartPoints);
  const bestDay = chartPoints.reduce<(typeof chartPoints)[number] | null>(
    (best, p) => (best === null || p.volumeMinor > best.volumeMinor ? p : best), null
  );

  const modeVariant = demo ? "test" : m.merchant!.status === "active" ? "live" : "test";
  const firstName = (m.user?.fullName ?? m.merchant!.name).trim().split(/\s+/)[0];
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  const kpis: {
    label: string;
    value: React.ReactNode;
    sub: React.ReactNode;
    delta?: React.ReactNode;
    accent: string;
  }[] = [
    {
      label: "Collected today",
      accent: "#0A7C42",
      value: statsReady && today
        ? <Money minor={String(today.volumeMinor)} currency={cur} className="text-[0.88rem] min-[420px]:text-[1.05rem] xl:text-[1.25rem] font-bold whitespace-nowrap" />
        : "—",
      sub: statsReady && today
        ? `${today.succeeded} payment${today.succeeded === 1 ? "" : "s"} settled`
        : "Waiting on stats",
    },
    {
      label: "Collected · 7 days",
      accent: "#052E22",
      value: statsReady
        ? <Money minor={String(vol7.volumeMinor)} currency={cur} className="text-[0.88rem] min-[420px]:text-[1.05rem] xl:text-[1.25rem] font-bold whitespace-nowrap" />
        : "—",
      sub: "vs previous 7 days",
      delta: <DeltaChip delta={vol7Delta} format={(d) => `${d.toFixed(1)}%`} />,
    },
    {
      label: `Collected · 30 days${cur !== "GHS" ? ` · ${cur}` : ""}`,
      accent: "#D92D20",
      value: statsReady
        ? <Money minor={String(vol.volumeMinor)} currency={cur} className="text-[0.88rem] min-[420px]:text-[1.05rem] xl:text-[1.25rem] font-bold whitespace-nowrap" />
        : "—",
      sub: "vs previous 30 days",
      delta: <DeltaChip delta={volDelta} format={(d) => `${d.toFixed(1)}%`} />,
    },
    {
      label: "Success rate · 30 days",
      accent: "#0A7C42",
      value: statsReady && vol.rate !== null ? (
        <span className="pm-num text-[0.88rem] min-[420px]:text-[1.05rem] xl:text-[1.25rem] font-bold whitespace-nowrap">{(vol.rate * 100).toFixed(1)}%</span>
      ) : "—",
      sub: statsReady
        ? `${vol.succeeded.toLocaleString("en-GH")} of ${(vol.succeeded + vol.failed).toLocaleString("en-GH")} settled`
        : "Waiting on stats",
      delta: <DeltaChip delta={rateDelta} format={(d) => `${d.toFixed(1)} pts`} />,
    },
    {
      label: "Pending",
      accent: "#E8A13A",
      value: (
        <span className="pm-num text-[0.88rem] min-[420px]:text-[1.05rem] xl:text-[1.25rem] font-bold whitespace-nowrap">
          {(pendingPayments + pendingPayouts).toLocaleString("en-GH")}
        </span>
      ),
      sub: `${pendingPayments} payment${pendingPayments === 1 ? "" : "s"} · ${pendingPayouts} payout${pendingPayouts === 1 ? "" : "s"} in flight`,
    },
  ];

  const quickActions = [
    { href: "/dashboard/payment-links", label: "New payment link", sub: "Share it anywhere, get paid", icon: <IconPlus size={16} />, tone: "bg-[#D92D20]/10 text-[#D92D20]" },
    { href: "/dashboard/settlements", label: "Send a payout", sub: "Move money to MoMo or bank", icon: <IconSend size={16} />, tone: "bg-[#0A7C42]/10 text-[#0A7C42]" },
    { href: "/dashboard/developers", label: "API keys", sub: "Keys and webhooks for your site", icon: <IconKey size={16} />, tone: "bg-[#052E22]/10 text-[#052E22]" },
    { href: "/dashboard/customers", label: "Customers", sub: "Everyone who has paid you", icon: <IconPhone size={16} />, tone: "bg-[#0A7C42]/10 text-[#0A7C42]" },
  ];

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 w-full min-w-0">

      {/* ── Header row: greeting, date, quick actions ─────────────────── */}
      <header className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
          <div className="min-w-0">
            <p className="pm-label mb-1.5">{todayLabel || "Overview"}</p>
            <h1 className="font-extrabold text-[1.45rem] sm:text-[1.85rem] leading-tight tracking-tight text-[#0C1210] truncate">
              {greeting}, {firstName}
            </h1>
            <p className="text-[0.88rem] text-[#5B6B61] mt-1">
              {m.merchant!.name} — here&apos;s your money at a glance.
            </p>
          </div>
          <span className="flex items-center gap-2 shrink-0 pt-1">
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 ${
              modeVariant === "live" ? "border-[#0A7C42]/30 bg-[#EAF4EE]" : "border-[#E8A13A]/50 bg-[#FBF3DF]"
            }`}>
              <LiveMark variant={modeVariant} size="sm" />
              <span className="type-mono text-[0.56rem] tracking-[0.12em] uppercase text-[#5B6B61]">mode</span>
            </span>
            {lastSync && (
              <span className="type-mono text-[0.66rem] text-[#7A8A80] hidden min-[520px]:inline">
                updated {lastSync.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
            )}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:flex sm:flex-wrap">
          <Link
            href="/dashboard/payment-links"
            className="col-span-2 sm:col-auto inline-flex items-center justify-center gap-2 h-11 px-5 rounded-full bg-[#D92D20] text-white text-[0.88rem] font-semibold shadow-[0_10px_24px_rgba(217,45,32,0.28)] transition hover:bg-[#B42318] active:scale-[0.98]"
          >
            <IconPlus size={14} /> New payment link
          </Link>
          <Link
            href="/dashboard/settlements"
            className="inline-flex items-center justify-center gap-2 h-11 px-4 sm:px-5 rounded-full bg-[#052E22] text-white text-[0.88rem] font-semibold transition hover:bg-[#0A7C42] active:scale-[0.98]"
          >
            <IconSend size={14} /> Payout
          </Link>
          <Link
            href="/dashboard/developers"
            className="inline-flex items-center justify-center gap-2 h-11 px-4 sm:px-5 rounded-full border border-[#DCE5DF] bg-white text-[#0C1210] text-[0.88rem] font-semibold transition hover:border-[#0A7C42] active:scale-[0.98]"
          >
            <IconKey size={14} /> API keys
          </Link>
        </div>
      </header>

      {/* ── Balance hero ──────────────────────────────────────────────────
          Deep-green panel, red market bar, the balance huge and
          tabular. Payout account + reserve + settlement terms
          sit in a glass panel on the right. */}
      <section className="relative overflow-hidden rounded-[24px] bg-[#052E22] text-white shadow-[0_24px_50px_-20px_rgba(5,46,34,0.55)]">
        <div aria-hidden="true" className="absolute inset-0 bg-[radial-gradient(560px_280px_at_88%_-20%,rgba(10,124,66,0.55),transparent_65%),radial-gradient(420px_240px_at_-10%_120%,rgba(217,45,32,0.28),transparent_60%)]" />
        <div aria-hidden="true" className="absolute -right-16 -top-16 h-56 w-56 rounded-full border border-white/10" />
        <div aria-hidden="true" className="absolute -right-6 -top-6 h-36 w-36 rounded-full border border-white/10" />
        <div className="relative grid gap-6 p-5 sm:p-7 lg:grid-cols-[1fr_300px] lg:gap-8">
          <div className="min-w-0">
            <p className="type-mono text-[0.62rem] tracking-[0.16em] uppercase text-white/55 flex items-center gap-2">
              <span aria-hidden="true" className="h-[3px] w-7 rounded-full bg-[#D92D20]" />
              Available balance
            </p>
            <p className="pm-num mt-3 font-extrabold leading-none tracking-[-0.02em] text-[1.95rem] min-[420px]:text-[2.9rem] sm:text-[3.4rem] whitespace-nowrap">
              {formatMoney(m.balances.payableMinor, "GHS")}
            </p>
            <p className="mt-3 text-[0.86rem] text-white/65 leading-relaxed max-w-[46ch]">
              In payout account:{" "}
              <span className="pm-num font-semibold text-white">{formatMoney(m.balances.payoutMinor ?? "0", "GHS")}</span>
              {" "}— ready to send to MoMo instantly.
            </p>
            <div className="mt-6 flex flex-col min-[420px]:flex-row flex-wrap gap-2.5">
              <Link
                href="/dashboard/settlements"
                className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-full bg-white text-[#052E22] text-[0.88rem] font-bold transition hover:bg-[#EAF4EE] active:scale-[0.98]"
              >
                Move &amp; send money <IconArrowRight size={12} />
              </Link>
              <Link
                href="/dashboard/payments"
                className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-full border border-white/25 text-white text-[0.88rem] font-semibold transition hover:bg-white/10 active:scale-[0.98]"
              >
                View payments
              </Link>
            </div>
          </div>

          <dl className="divide-y divide-white/10 rounded-2xl border border-white/12 bg-white/[0.06] px-4 sm:px-5 py-1.5 backdrop-blur-sm self-start w-full">
            <div className="flex items-center justify-between gap-4 py-3.5 min-w-0">
              <dt className="type-mono text-[0.56rem] sm:text-[0.6rem] tracking-[0.14em] uppercase text-white/50">Payout account</dt>
              <dd className="pm-num shrink-0 text-[0.95rem] sm:text-[1.05rem] font-bold whitespace-nowrap">
                {formatMoney(m.balances.payoutMinor ?? "0", "GHS")}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5 min-w-0">
              <dt className="type-mono text-[0.56rem] sm:text-[0.6rem] tracking-[0.14em] uppercase text-white/50">Reserve held</dt>
              <dd className="pm-num shrink-0 text-[0.95rem] sm:text-[1.05rem] font-bold whitespace-nowrap">
                {formatMoney(m.balances.reserveMinor, "GHS")}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5 min-w-0">
              <dt className="type-mono text-[0.56rem] sm:text-[0.6rem] tracking-[0.14em] uppercase text-white/50">Settlement</dt>
              <dd className="pm-num shrink-0 text-[0.95rem] sm:text-[1.05rem] font-bold whitespace-nowrap">
                T+{m.merchant!.settlementDays}
                <span className="ml-1.5 hidden sm:inline text-[0.72rem] font-medium text-white/55">
                  {m.merchant!.settlementDays === 0 ? "same day" : m.merchant!.settlementDays === 1 ? "next day" : `${m.merchant!.settlementDays} days`}
                </span>
              </dd>
            </div>
          </dl>
        </div>
      </section>

      {/* ── Stats failure strip ──────────────────────────────────────────── */}
      {stats60Error && stats60 === null && (
        <div className="pm-card flex flex-wrap items-center gap-3 px-5 py-4 border-[#D92D20]/30">
          <p className="text-[0.86rem] text-[#B42318] flex-1 min-w-[220px] leading-relaxed">
            Couldn&apos;t load your chart data — the figures below are paused until it loads. Your money is unaffected.
          </p>
          <button
            onClick={retryStats}
            className="font-semibold text-[0.8rem] px-4 py-2 rounded-full bg-[#052E22] text-white hover:bg-[#0A7C42] active:scale-[0.98] transition cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* ── KPI cards ─────────────────────────────────────────────────── */}
      <section aria-label="Key figures" className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
        {kpis.map((kpi, i) => (
          <article
            key={kpi.label}
            className={`pm-card p-3.5 sm:p-5 min-w-0 ${i === kpis.length - 1 ? "col-span-2 lg:col-span-1" : ""}`}
          >
            <span aria-hidden="true" className="block h-[3px] w-8 rounded-full mb-3" style={{ background: kpi.accent }} />
            <p className="pm-label leading-snug">{kpi.label}</p>
            <div className="mt-2 flex items-center gap-2 flex-wrap min-w-0 text-[#0C1210]">
              {kpi.value}
              {kpi.delta}
            </div>
            <p className="mt-1.5 text-[0.72rem] leading-snug text-[#7A8A80]">{kpi.sub}</p>
          </article>
        ))}
      </section>

      {/* ── Collections chart + payment-method split ──────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6 items-stretch min-w-0">
        <section className="pm-card lg:col-span-8 p-5 sm:p-6 min-w-0 flex flex-col">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-bold text-[1rem] sm:text-[1.08rem] text-[#0C1210]">Collections</h2>
              <p className="text-[0.8rem] text-[#7A8A80] mt-0.5">
                {statsReady ? (
                  <>
                    <span className="pm-num font-semibold text-[#052E22]">
                      {formatMoney(String(chartTotals.volumeMinor), cur)}
                    </span>{" "}
                    in the last {rangeDays} days
                    {bestDay && bestDay.volumeMinor > 0 && (
                      <> · best day {bestDay.label} ({formatMoney(String(bestDay.volumeMinor), cur)})</>
                    )}
                  </>
                ) : (
                  "Daily settled volume"
                )}
              </p>
            </div>
            <SegTabs
              ariaLabel="Chart range"
              value={range}
              onChange={(v) => setRange(v as "7" | "30" | "60")}
              options={[
                { value: "7", label: "7D" },
                { value: "30", label: "30D" },
                { value: "60", label: "60D" },
              ]}
            />
          </div>

          {!statsReady ? (
            <div className="mt-6 flex-1 grid place-items-center py-14">
              {stats60Error ? (
                <div className="text-center">
                  <p className="font-semibold text-[0.95rem] text-[#0C1210] mb-1">Couldn&apos;t load your chart data</p>
                  <p className="text-[0.83rem] text-[#5B6B61] mb-4">The numbers service didn&apos;t answer. Your money is unaffected.</p>
                  <button
                    onClick={retryStats}
                    className="font-semibold text-[0.82rem] px-4 py-2 rounded-full bg-[#052E22] text-white hover:bg-[#0A7C42] active:scale-[0.98] transition cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <div className="w-full animate-pulse" aria-hidden="true">
                  <div className="flex items-end gap-1.5 h-44">
                    {[38, 55, 42, 70, 60, 85, 50, 66, 92, 58, 74, 48, 80, 64].map((h, i) => (
                      <div key={i} className="flex-1 rounded-t-md bg-[#E3EBE5]" style={{ height: `${h}%` }} />
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <div
                className="mt-6 flex-1 flex items-end gap-[3px] sm:gap-1.5 h-44 sm:h-52 border-b border-[#E3EBE5] pb-0"
                role="img"
                aria-label={`Daily collections, last ${rangeDays} days. Total ${formatMoney(String(chartTotals.volumeMinor), cur)}.`}
              >
                {chartPoints.map((p) => {
                  const isBest = bestDay !== null && p.day === bestDay.day && p.volumeMinor > 0;
                  const pct = Math.max(p.volumeMinor > 0 ? 4 : 1.5, (p.volumeMinor / chartMax) * 100);
                  return (
                    <div
                      key={p.day}
                      title={`${p.label} — ${formatMoney(String(p.volumeMinor), cur)} · ${p.succeeded} settled${p.failed ? ` · ${p.failed} failed` : ""}`}
                      className={`flex-1 min-w-0 rounded-t-[4px] transition-all hover:opacity-80 ${
                        isBest
                          ? "bg-[#D92D20]"
                          : p.volumeMinor > 0
                            ? "bg-gradient-to-t from-[#052E22] to-[#0A7C42]"
                            : "bg-[#E3EBE5]"
                      }`}
                      style={{ height: `${pct}%` }}
                    />
                  );
                })}
              </div>
              <div className="mt-2.5 flex items-center justify-between type-mono text-[0.64rem] text-[#7A8A80]">
                <span>{chartPoints[0]?.label}</span>
                <span className="hidden sm:inline">{chartPoints[Math.floor(chartPoints.length / 2)]?.label}</span>
                <span>{chartPoints[chartPoints.length - 1]?.label} · today</span>
              </div>
              <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1.5 text-[0.78rem] text-[#5B6B61]">
                <span>
                  Average{" "}
                  <span className="pm-num font-semibold text-[#0C1210]">
                    {formatMoney(String(Math.round(chartTotals.volumeMinor / Math.max(1, rangeDays))), cur)}
                  </span>
                  /day
                </span>
                <span>
                  <span className="pm-num font-semibold text-[#0C1210]">{chartTotals.succeeded.toLocaleString("en-GH")}</span> settled
                </span>
                <span>
                  <span className="pm-num font-semibold text-[#0C1210]">{chartTotals.failed.toLocaleString("en-GH")}</span> failed
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="h-2 w-2 rounded-[3px] bg-[#D92D20]" /> best day
                </span>
              </div>
            </>
          )}
        </section>

        {/* Payment methods: donut + MoMo/card/bank bars */}
        <section className="pm-card lg:col-span-4 p-5 sm:p-6 min-w-0">
          <h2 className="font-bold text-[1rem] sm:text-[1.08rem] text-[#0C1210]">Payment methods</h2>
          <p className="text-[0.8rem] text-[#7A8A80] mt-0.5">Share of collections · last 60 days</p>

          <div className="mt-5 flex items-center gap-3">
            <div
              aria-hidden="true"
              className="relative h-[88px] w-[88px] shrink-0 rounded-full"
              style={{ background: donut }}
            >
              <div className="absolute inset-[14px] grid place-items-center rounded-full bg-white text-center">
                <span className="px-1">
                  <span className="pm-num block text-[0.62rem] font-bold leading-tight text-[#0C1210] whitespace-nowrap">
                    {statsReady ? (methodTotal >= 100000 ? `GH₵${(methodTotal / 100000).toFixed(1)}k` : formatMoney(String(methodTotal), cur)) : "—"}
                  </span>
                  <span className="type-mono block text-[0.54rem] tracking-[0.12em] uppercase text-[#7A8A80] mt-0.5">60 days</span>
                </span>
              </div>
            </div>
            <ul className="min-w-0 flex-1 space-y-2.5">
              {methodRows.map((row) => (
                <li key={row.method} className="flex items-center gap-2 text-[0.82rem] min-w-0">
                  <span aria-hidden="true" className="h-2.5 w-2.5 rounded-[4px] shrink-0" style={{ background: row.color }} />
                  <span className="whitespace-nowrap text-[#33413A]">{row.label.replace("Mobile money","MoMo").replace("Bank transfer","Bank")}</span>
                  <span className="pm-num ml-auto shrink-0 font-semibold text-[#0C1210]">
                    {methodTotal > 0 ? `${((row.totalMinor / methodTotal) * 100).toFixed(0)}%` : "0%"}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          <ul className="mt-6 space-y-4">
            {methodRows.map((row) => {
              const style = METHOD_STYLE[row.method];
              const pct = methodTotal > 0 ? (row.totalMinor / methodTotal) * 100 : 0;
              return (
                <li key={row.method}>
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      aria-hidden="true"
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
                      style={{ background: `${row.color}14`, color: row.color }}
                    >
                      {style ? style.icon({ size: 16 }) : <IconCard size={16} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block whitespace-nowrap text-[0.86rem] font-semibold text-[#0C1210]">{row.label}</span>
                      <span className="type-mono block text-[0.66rem] text-[#7A8A80]">
                        {row.count.toLocaleString("en-GH")} payment{row.count === 1 ? "" : "s"}
                      </span>
                    </span>
                    <Money minor={String(row.totalMinor)} currency={cur} className="shrink-0 text-[0.8rem] font-semibold text-[#0C1210]" />
                  </div>
                  <div aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#EAF0EC]">
                    <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: row.color }} />
                  </div>
                </li>
              );
            })}
          </ul>
          {!statsReady && (
            <p className="mt-4 text-[0.8rem] text-[#7A8A80]">Waiting on stats — the split appears once they load.</p>
          )}
        </section>
      </div>

      {/* ── Recent payments + right rail ──────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6 items-start min-w-0">
        <section className="pm-card lg:col-span-8 min-w-0 overflow-hidden">
          <div className="flex items-center justify-between gap-3 px-5 sm:px-6 pt-5 pb-4">
            <h2 className="font-bold text-[1rem] sm:text-[1.08rem] text-[#0C1210] flex items-center gap-2.5">
              Recent payments
              <LiveMark variant="live" size="sm" label={false} />
            </h2>
            <Link href="/dashboard/payments" className="inline-flex items-center gap-1 text-[0.83rem] font-semibold text-[#0A7C42] hover:text-[#052E22] shrink-0">
              All payments <IconArrowRight size={11} />
            </Link>
          </div>

          {payments === null && <div className="px-5 sm:px-6 pb-6"><Rows /></div>}
          {payments?.length === 0 && (
            <div className="px-5 sm:px-6 pb-6">
              <Empty
                title="No payments yet"
                body="Create a payment intent with your test secret key, then approve the prompt to see it here."
              />
            </div>
          )}

          {feed && feed.length > 0 && (
            <>
              {/* Table on sm+, clean list rows below — no page overflow either way */}
              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full min-w-[500px] text-left border-t border-[#E3EBE5]">
                  <thead>
                    <tr className="type-mono text-[0.6rem] tracking-[0.14em] uppercase text-[#7A8A80]">
                      <th scope="col" className="font-medium px-4 py-3">Customer</th>
                      <th scope="col" className="font-medium px-3 py-3">Method</th>
                      <th scope="col" className="font-medium px-3 py-3">Status</th>
                      <th scope="col" className="font-medium px-3 py-3">Time</th>
                      <th scope="col" className="font-medium px-4 py-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEF3F0]">
                    {feed.map((p) => (
                      <tr key={p.id} className="pm-row-hover">
                        <td className="px-4 py-3.5 min-w-0">
                          <span className="block truncate text-[0.88rem] font-semibold text-[#0C1210] max-w-[140px]">
                            {p.customer ?? "—"}
                          </span>
                          <span className="type-mono block truncate text-[0.66rem] text-[#7A8A80] mt-0.5">{p.reference}</span>
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap">
                          <span className="flex items-center gap-2">
                            <NetworkTag network={p.network} className="text-[0.72rem] shrink-0" />
                            <span className="text-[0.82rem] text-[#5B6B61]">{p.method === "mobile_money" ? "MoMo" : p.method === "bank_transfer" ? "Bank" : "Card"}</span>
                          </span>
                        </td>
                        <td className="px-3 py-3.5 whitespace-nowrap"><Pill status={p.status} /></td>
                        <td className="px-3 py-3.5 whitespace-nowrap type-mono text-[0.72rem] text-[#7A8A80]">
                          {relativeTime(p.createdAt, lastSync ?? new Date())}
                        </td>
                        <td className="px-4 py-3.5 text-right whitespace-nowrap">
                          <Money minor={p.amountMinor} currency={p.currency} className="text-[0.92rem] font-bold text-[#0C1210]" />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <ul className="sm:hidden divide-y divide-[#EEF3F0] border-t border-[#E3EBE5]">
                {feed.map((p) => (
                  <li key={p.id} className="px-5 py-3.5">
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[0.9rem] font-semibold text-[#0C1210]">{p.customer ?? p.reference}</p>
                        <p className="type-mono truncate text-[0.66rem] text-[#7A8A80] mt-0.5">
                          {p.reference} · {relativeTime(p.createdAt, lastSync ?? new Date())}
                        </p>
                      </div>
                      <Money minor={p.amountMinor} currency={p.currency} className="shrink-0 text-[0.95rem] font-bold text-[#0C1210]" />
                    </div>
                    <div className="mt-2.5 flex items-center gap-2 flex-wrap">
                      <Pill status={p.status} />
                      <NetworkTag network={p.network} className="text-[0.72rem]" />
                      <span className="text-[0.76rem] text-[#5B6B61] capitalize">{p.method.replace(/_/g, " ")}</span>
                    </div>
                  </li>
                ))}
              </ul>

              {payments && payments.length > feed.length && (
                <p className="px-5 sm:px-6 py-4 type-mono text-[0.66rem] text-[#7A8A80] border-t border-[#EEF3F0]">
                  Showing the latest {feed.length} of your {payments.length} most recent payments — the full list is on the Payments page.
                </p>
              )}
            </>
          )}
        </section>

        <div className="lg:col-span-4 grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
          {/* Settlements / latest payout */}
          <section className="pm-card p-5 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-bold text-[1rem] text-[#0C1210]">Settlements</h2>
              <Link href="/dashboard/settlements" className="inline-flex items-center gap-1 text-[0.8rem] font-semibold text-[#0A7C42] hover:text-[#052E22] shrink-0">
                View all <IconArrowRight size={11} />
              </Link>
            </div>
            {payouts === null ? (
              <p className="mt-4 text-[0.86rem] text-[#7A8A80]">Loading…</p>
            ) : latestPayout ? (
              <div className="mt-4">
                <p className="pm-label">Latest payout</p>
                <div className="mt-2 flex items-center gap-2.5 flex-wrap">
                  <Money minor={latestPayout.netMinor} currency={latestPayout.currency} className="text-[1.45rem] font-extrabold leading-none text-[#052E22]" />
                  <Pill status={latestPayout.status} />
                </div>
                <p className="mt-2.5 truncate text-[0.84rem] text-[#33413A]">{latestPayout.destination}</p>
                <p className="type-mono text-[0.68rem] text-[#7A8A80] mt-1">
                  requested {new Date(latestPayout.requestedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                </p>
                <p className="mt-4 pt-4 border-t border-[#EEF3F0] text-[0.84rem] text-[#5B6B61] leading-relaxed">
                  {pendingPayouts > 0
                    ? `${pendingPayouts} payout${pendingPayouts === 1 ? "" : "s"} still being processed.`
                    : "Nothing in flight — every payout has landed or closed."}
                </p>
                <Link
                  href="/dashboard/settlements"
                  className="mt-4 inline-flex w-full items-center justify-center gap-2 h-10 rounded-full bg-[#052E22] text-white text-[0.85rem] font-semibold transition hover:bg-[#0A7C42] active:scale-[0.98]"
                >
                  <IconSend size={13} /> Send a payout
                </Link>
              </div>
            ) : (
              <p className="mt-4 text-[0.87rem] text-[#5B6B61] leading-relaxed">
                No payouts yet. Your first withdrawal will appear here with its status.
              </p>
            )}
          </section>

          {/* Mobile money by network */}
          <section className="pm-card p-5 sm:p-6">
            <h2 className="font-bold text-[1rem] text-[#0C1210]">Mobile money by network</h2>
            <p className="text-[0.8rem] text-[#7A8A80] mt-0.5">From your latest payments.</p>
            {payments === null ? (
              <p className="mt-4 text-[0.86rem] text-[#7A8A80]">Loading…</p>
            ) : networkRows.length === 0 ? (
              <p className="mt-4 text-[0.87rem] text-[#5B6B61] leading-relaxed">
                No mobile money payments yet.
              </p>
            ) : (
              <ul className="mt-4 space-y-4">
                {networkRows.map((row) => (
                  <li key={row.network}>
                    <div className="flex items-center gap-2.5 min-w-0">
                      <NetworkLogo network={row.network} className="h-5 w-auto shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[0.88rem] font-semibold text-[#0C1210]">{row.network}</span>
                        <span className="type-mono block text-[0.66rem] text-[#7A8A80]">
                          {row.count} payment{row.count === 1 ? "" : "s"}
                        </span>
                      </span>
                      <Money minor={String(row.totalMinor)} currency="GHS" className="shrink-0 text-[0.9rem] font-bold text-[#0C1210]" />
                    </div>
                    <div aria-hidden="true" className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#EAF0EC]">
                      <div
                        className="h-full rounded-full bg-[#0A7C42] transition-all"
                        style={{ width: `${(row.totalMinor / networkMax) * 100}%` }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Quick actions */}
          <section className="pm-card p-3 sm:p-4">
            <h2 className="font-bold text-[1rem] text-[#0C1210] px-2 pt-2 pb-1">Quick actions</h2>
            <ul>
              {quickActions.map((action) => (
                <li key={action.label}>
                  <Link
                    href={action.href}
                    className="group flex items-center gap-3 rounded-2xl px-2 py-3 transition-colors hover:bg-[#F4F7F5]"
                  >
                    <span aria-hidden="true" className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl ${action.tone}`}>
                      {action.icon}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[0.9rem] font-semibold text-[#0C1210]">{action.label}</span>
                      <span className="block truncate text-[0.76rem] text-[#7A8A80] mt-0.5">{action.sub}</span>
                    </span>
                    <IconChevron size={15} className="shrink-0 text-[#B9C6BD] transition-transform group-hover:translate-x-0.5 group-hover:text-[#0A7C42]" />
                  </Link>
                </li>
              ))}
            </ul>
            <p className="px-2 pb-2 pt-3 mt-1 border-t border-[#EEF3F0] text-[0.78rem] text-[#7A8A80] leading-relaxed">
              <span className="pm-num font-semibold text-[#052E22]">{m.counts.succeeded.toLocaleString("en-GH")}</span>{" "}
              payments settled all time · {m.counts.total.toLocaleString("en-GH")} attempted
              {demo ? " · demo data" : ""}.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
