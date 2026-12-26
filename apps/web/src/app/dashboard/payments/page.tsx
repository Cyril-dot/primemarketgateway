"use client";

import { Fragment, useEffect, useMemo, useState, useCallback, useRef } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Pill, Empty, SegTabs, timeAgo, PageHead, KpiCard, SearchBox, Banner,
  MethodTile, MethodIcon, methodMeta, CopyButton, BTN_GHOST, Money,
} from "@/components/dashboard/bits";
import { NetworkTag } from "@/components/dashboard/NetworkTag";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import { demoPayments } from "@/lib/demo";
import { api, ApiError, formatMoney } from "@/lib/api";
import { usePlatformRates, fmtBps } from "@/lib/rates";

interface Payment {
  id: string; reference: string; amountMinor: string; currency: string; status: string;
  method: string; network: string | null; customer: string | null; createdAt: string;
}

const FILTERS = ["", "succeeded", "pending", "failed", "unknown", "requires_action"];
const METHODS = ["", "mobile_money", "card", "bank_transfer"];
const TERMINAL = new Set(["succeeded", "paid", "failed", "rejected", "expired", "reversed"]);
/** Collection fee deducted at settlement — the admin-set rate
    (GET /v1/rates), defaulting to 1% until it loads. */

function statusAccent(status: string): string {
  if (status === "succeeded" || status === "paid" || status === "completed") return "#0A7C42";
  if (status === "failed" || status === "rejected") return "#D92D20";
  if (["unknown", "manual_review", "pending_approval", "pending", "requires_action", "processing"].includes(status)) return "#E8A13A";
  return "#7A8A80";
}

function exactTime(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" });
}

function groupByDay(list: Payment[]): { key: string; label: string; totalMinor: bigint; rows: Payment[] }[] {
  const groups: { key: string; label: string; totalMinor: bigint; rows: Payment[] }[] = [];
  for (const p of list) {
    const d = new Date(p.createdAt);
    const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    let g = groups.find((x) => x.key === key);
    if (!g) {
      const atMidnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
      const daysAgo = Math.round((atMidnight(new Date()) - atMidnight(d)) / 86400000);
      const datePart = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      const label = daysAgo === 0 ? `Today · ${datePart}` : daysAgo === 1 ? `Yesterday · ${datePart}` : `${d.toLocaleDateString("en-GB", { weekday: "short" })} · ${datePart}`;
      g = { key, label, totalMinor: 0n, rows: [] };
      groups.push(g);
    }
    g.rows.push(p);
    if (p.status === "succeeded") g.totalMinor += BigInt(p.amountMinor);
  }
  return groups;
}

/** Honest progress: created → customer action (when needed) → final
    status. The payload carries one timestamp, so only the first
    step is timed; the rest is state, never invented times. */
function StatusTimeline({ p, reduced }: { p: Payment; reduced: boolean }) {
  const terminal = TERMINAL.has(p.status);
  const accent = statusAccent(p.status);
  const steps = [
    { label: "Created", sub: exactTime(p.createdAt), color: "#7A8A80", done: true, pulse: false },
    ...(p.status === "requires_action" || p.status === "pending" || p.status === "processing"
      ? [{ label: p.status === "requires_action" ? "Awaiting customer" : "Confirming", sub: "Prompt sent — waiting on the customer / network", color: "#E8A13A", done: false, pulse: true }]
      : []),
    {
      label: p.status.replace(/_/g, " "),
      sub: terminal ? "Final — this payment will not move again" : "Not final yet",
      color: accent, done: terminal, pulse: !terminal,
    },
  ];
  return (
    <ol className="grid gap-0">
      {steps.map((step, i) => (
        <li key={i} className="relative flex gap-3 pb-5 last:pb-0">
          {i < steps.length - 1 && (
            <span aria-hidden="true" className="absolute left-[5px] top-4 h-[calc(100%-12px)] w-px bg-[#DCE5DF]" />
          )}
          <span className="relative mt-1 flex h-[11px] w-[11px] shrink-0">
            {step.pulse && !reduced && (
              <motion.span
                aria-hidden="true" className="absolute inline-flex h-full w-full rounded-full"
                style={{ backgroundColor: step.color }}
                initial={{ scale: 1, opacity: 0.55 }} animate={{ scale: 2.4, opacity: 0 }}
                transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }}
              />
            )}
            <span
              aria-hidden="true"
              className="relative inline-flex h-[11px] w-[11px] rounded-full border-2 border-white shadow"
              style={{ backgroundColor: step.color }}
            />
          </span>
          <span className="min-w-0">
            <span className="block text-[0.86rem] font-semibold capitalize text-[#0C1210]">{step.label}</span>
            <span className="block text-[0.78rem] leading-relaxed text-[#7A8A80]">{step.sub}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function PaymentDetail({ p, reduced, feeBps }: { p: Payment; reduced: boolean; feeBps: number }) {
  const gross = BigInt(p.amountMinor);
  const fee = (gross * BigInt(feeBps)) / 10000n;
  const net = gross - fee;
  const meta = methodMeta(p.method);
  const fields: { label: string; value: React.ReactNode }[] = [
    { label: "Reference", value: <span className="type-mono break-all text-[0.8rem] text-[#0C1210]">{p.reference}</span> },
    { label: "Payment ID", value: <span className="type-mono break-all text-[0.8rem] text-[#5B6B61]">{p.id}</span> },
    { label: "Customer", value: <span className="text-[0.86rem] font-medium text-[#0C1210]">{p.customer ?? "—"}</span> },
    {
      label: "Method",
      value: (
        <span className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[0.86rem] font-medium" style={{ color: meta.color }}>
            <MethodIcon method={p.method} size={15} /> {meta.label}
          </span>
          {p.network && <NetworkTag network={p.network} className="text-[0.72rem]" />}
        </span>
      ),
    },
    {
      label: "Created",
      value: <span className="text-[0.84rem] text-[#0C1210]">{exactTime(p.createdAt)} <span className="text-[#7A8A80]">· {timeAgo(p.createdAt)}</span></span>,
    },
    { label: "Status", value: <Pill status={p.status} /> },
  ];
  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
      <div className="min-w-0">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-4 min-[420px]:grid-cols-2">
          {fields.map((f) => (
            <div key={f.label} className="min-w-0">
              <dt className="pm-label mb-1">{f.label}</dt>
              <dd className="min-w-0">{f.value}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-5 flex flex-wrap gap-2">
          <CopyButton text={p.reference} label="Copy reference" />
          <button
            type="button" disabled
            title="Refunds are not available in the dashboard yet"
            className={`${BTN_GHOST} !border-[#D92D20]/30 text-[#B42318]`}
          >
            Refund
          </button>
        </div>
        <p className="mt-2.5 text-[0.78rem] leading-relaxed text-[#7A8A80]">
          Refunds aren&apos;t available in the dashboard yet — contact PrimeMarket Pay support with the
          reference above and we&apos;ll process it for you. Nothing is charged by tapping here.
        </p>
      </div>
      <div className="grid content-start gap-5">
        <div className="rounded-2xl border border-[#DCE5DF] bg-white p-4">
          <p className="pm-label mb-3">Breakdown</p>
          <dl className="grid gap-2 text-[0.86rem]">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-[#5B6B61]">Customer paid</dt>
              <dd><Money minor={gross.toString()} currency={p.currency} className="font-semibold text-[#0C1210]" /></dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-[#5B6B61]">PrimeMarket fee ({fmtBps(feeBps)})</dt>
              <dd><Money minor={fee.toString()} currency={p.currency} className="text-[#B42318]" /></dd>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-[#EEF3F0] pt-2">
              <dt className="font-semibold text-[#0C1210]">You receive</dt>
              <dd><Money minor={net.toString()} currency={p.currency} className="font-bold text-[#052E22]" /></dd>
            </div>
          </dl>
          {p.status !== "succeeded" && (
            <p className="mt-3 text-[0.76rem] leading-relaxed text-[#7A8A80]">
              Shown at the current {fmtBps(feeBps)} rate — the fee is only taken when a payment settles.
            </p>
          )}
        </div>
        <div>
          <p className="pm-label mb-3">Progress</p>
          <StatusTimeline p={p} reduced={reduced} />
        </div>
      </div>
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"
      className={`shrink-0 text-[#7A8A80] transition-transform duration-300 ${open ? "rotate-180 text-[#052E22]" : ""}`}>
      <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PaymentsSkeleton() {
  return (
    <div className="pm-card animate-pulse p-5" aria-hidden="true">
      <div className="grid gap-2.5">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 py-1.5">
            <div className="h-[38px] w-[38px] shrink-0 rounded-xl bg-[#EAF0EC]" />
            <div className="grid flex-1 gap-2">
              <div className="h-3.5 w-2/5 rounded bg-[#EAF0EC]" />
              <div className="h-3 w-3/5 rounded bg-[#EAF0EC]" />
            </div>
            <div className="h-6 w-16 shrink-0 rounded-full bg-[#EAF0EC]" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Payments() {
  const rates = usePlatformRates();
  const me = useMe();
  const demo = useDemo();
  const loadGen = useRef(0);
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [status, setStatus] = useState("");
  const [method, setMethod] = useState("");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const reduced = !!useReducedMotion();

  /* CSV export — server-built (up to 5,000 rows, status filter
     applied); demo builds from the sample rows. Search/method
     filters are screen-only and do not change the export. */
  async function exportCsv() {
    setExportBusy(true);
    setExportMsg(null);
    try {
      let blob: Blob;
      if (demo) {
        const list = demoPayments().filter((p) => !status || p.status === status);
        const header = "reference,amount_minor,currency,status,method,network,customer,created_at";
        const lines = list.map((p) =>
          [p.reference, p.amountMinor, p.currency, p.status, p.method, p.network ?? "", p.customer ?? "", p.createdAt].join(","),
        );
        blob = new Blob([[header, ...lines].join("\n")], { type: "text/csv" });
      } else {
        const q = status ? `?status=${encodeURIComponent(status)}` : "";
        const res = await fetch(`/api/v1/me/payments/export${q}`, { credentials: "include", cache: "no-store" });
        if (!res.ok) throw new Error(`Export failed (${res.status})`);
        blob = await res.blob();
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `primemarketpay-payments-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setExportMsg((e as Error).message);
    } finally {
      setExportBusy(false);
    }
  }

  const load = useCallback(() => {
    setRows(null);
    setOpenId(null);
    setLoadError(null);
    if (demo) {
      setRows(demoPayments().filter((p) => !status || p.status === status));
      return;
    }
    const gen = ++loadGen.current;
    const q = status ? `?status=${status}` : "";
    api<{ data: Payment[] }>(`/me/payments${q}`)
      .then((r) => { if (gen === loadGen.current) setRows(r.data); })
      .catch((e) => {
        if (gen !== loadGen.current) return;
        setRows([]);
        setLoadError(e instanceof ApiError ? e.message : "Could not load your payments.");
      });
  }, [status, demo]);

  useEffect(() => { if (me) load(); }, [load, me]);

  const visible = useMemo(() => {
    if (!rows) return null;
    const q = query.trim().toLowerCase();
    return rows.filter((p) =>
      (!method || p.method === method) &&
      (!q || [p.reference, p.customer ?? "", p.network ?? "", p.id].some((v) => v.toLowerCase().includes(q))),
    );
  }, [rows, method, query]);

  /* Summary of the loaded list (API caps at latest 100) — labelled
     "in view"; lifetime totals live on the Overview. */
  const summary = useMemo(() => {
    if (!rows || rows.length === 0) return null;
    const counts = new Map<string, number>();
    const succeededByCurrency = new Map<string, bigint>();
    for (const p of rows) {
      counts.set(p.status, (counts.get(p.status) ?? 0) + 1);
      if (p.status === "succeeded") {
        succeededByCurrency.set(p.currency, (succeededByCurrency.get(p.currency) ?? 0n) + BigInt(p.amountMinor));
      }
    }
    const succeeded = counts.get("succeeded") ?? 0;
    const failed = counts.get("failed") ?? 0;
    const pending = rows.filter((p) => !TERMINAL.has(p.status)).length;
    const rate = succeeded + failed > 0 ? (succeeded / (succeeded + failed)) * 100 : null;
    return { counts, succeededByCurrency, succeeded, failed, pending, rate };
  }, [rows]);

  const groups = visible ? groupByDay(visible) : null;
  const toggle = (id: string) => setOpenId((cur) => (cur === id ? null : id));
  const mainCurrency = summary ? [...summary.succeededByCurrency.keys()][0] ?? "GHS" : "GHS";
  const collected = summary?.succeededByCurrency.get(mainCurrency) ?? 0n;

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="Collections" title="Payments" demo={demo}
        sub="Every charge on your account — MoMo, card and bank. Tap a payment for its timeline, fee breakdown and customer."
        actions={
          <button type="button" onClick={exportCsv} disabled={exportBusy} className={BTN_GHOST}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3v12" /><path d="m7 11 5 5 5-5" /><path d="M4 21h16" />
            </svg>
            {exportBusy ? "Preparing…" : "Export CSV"}
          </button>
        }
      />
      {exportMsg && <Banner tone="error">{exportMsg}</Banner>}

      {/* Summary strip — in-view figures, never lifetime claims */}
      <section aria-label="Payments summary" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <KpiCard
          label="Collected in view" accent="#0A7C42"
          value={rows === null ? "—" : <Money minor={collected.toString()} currency={mainCurrency} className="whitespace-nowrap text-[1rem] sm:text-[1.3rem]" />}
          sub={summary ? `${summary.succeeded} succeeded payment${summary.succeeded === 1 ? "" : "s"} in the loaded list` : "Succeeded payments in the loaded list"}
        />
        <KpiCard
          label="Success rate" accent="#052E22"
          value={summary?.rate != null ? <span className="pm-num">{summary.rate.toFixed(1)}%</span> : "—"}
          sub={summary ? `${summary.succeeded} succeeded · ${summary.failed} failed` : "Succeeded vs failed, in view"}
        />
        <KpiCard
          label="Pending" accent="#E8A13A"
          value={<span className="pm-num">{rows === null ? "—" : summary?.pending ?? 0}</span>}
          sub="Awaiting customer or confirmation"
        />
        <KpiCard
          label="Loaded" accent="#D92D20"
          value={<span className="pm-num">{rows === null ? "—" : rows.length}</span>}
          sub="Latest payments (up to 100) — export for the full history"
        />
      </section>

      {/* Filters */}
      <section className="pm-card grid gap-3.5 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-3">
          <SearchBox value={query} onChange={setQuery} placeholder="Search reference, customer, network…" label="Search payments" />
          <SegTabs
            ariaLabel="Filter by method" value={method} onChange={setMethod}
            options={METHODS.map((m) => ({ value: m, label: m ? methodMeta(m).short : "All methods" }))}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="pm-label">Status</span>
          <SegTabs
            ariaLabel="Filter by status" value={status} onChange={setStatus}
            options={FILTERS.map((s) => ({ value: s, label: (s || "all").replace(/_/g, " ") }))}
          />
          {summary && (
            <span className="ml-auto flex flex-wrap items-center gap-x-3.5 gap-y-1">
              {[...summary.counts.entries()].map(([s, n]) => (
                <span key={s} className="inline-flex items-center gap-1.5 type-mono text-[0.68rem] text-[#5B6B61]">
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: statusAccent(s) }} />
                  {n} {s.replace(/_/g, " ")}
                </span>
              ))}
            </span>
          )}
        </div>
      </section>

      {loadError && (
        <Banner tone="error" action={<button type="button" onClick={load} className={BTN_GHOST}>Retry</button>}>
          Couldn&apos;t load your payments — {loadError} Your money is unaffected.
        </Banner>
      )}

      {rows === null && <PaymentsSkeleton />}
      {visible?.length === 0 && !loadError && (
        <Empty
          title={query || method ? "No payments match" : "Nothing here yet"}
          body={query || method
            ? "Try a different search or method — the status filter above also narrows this list."
            : "No payments match this filter. Share a payment link or create a charge with your test key to see it appear."}
        />
      )}

      {groups && groups.length > 0 && (
        <section className="pm-card min-w-0 overflow-hidden">
          {/* Mobile cards grouped by day */}
          <div className="md:hidden">
            {groups.map((g) => (
              <div key={g.key}>
                <div className="flex items-center justify-between gap-3 bg-[#F7FAF8] px-4 py-2.5">
                  <span className="pm-label">{g.label}</span>
                  {g.totalMinor > 0n && (
                    <Money minor={g.totalMinor.toString()} currency={mainCurrency} className="text-[0.78rem] font-bold text-[#052E22]" />
                  )}
                </div>
                <ul className="divide-y divide-[#EEF3F0]">
                  {g.rows.map((p, i) => {
                    const open = openId === p.id;
                    return (
                      <motion.li
                        key={p.id}
                        initial={reduced ? undefined : { opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ delay: Math.min(i, 8) * 0.03, duration: 0.3 }}
                      >
                        <button
                          type="button" onClick={() => toggle(p.id)} aria-expanded={open}
                          className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition active:bg-[#F4F7F5] cursor-pointer"
                        >
                          <MethodTile method={p.method} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[0.9rem] font-semibold text-[#0C1210]">{p.customer ?? p.reference}</span>
                            <span className="type-mono mt-0.5 block truncate text-[0.66rem] text-[#7A8A80]">
                              {p.reference} · {methodMeta(p.method).short}{p.network ? ` · ${p.network}` : ""} · {timeAgo(p.createdAt)}
                            </span>
                          </span>
                          <span className="flex shrink-0 flex-col items-end gap-1.5">
                            <Money minor={p.amountMinor} currency={p.currency} className="text-[0.95rem] font-bold text-[#0C1210]" />
                            <span className="flex items-center gap-1.5"><Pill status={p.status} /><Chevron open={open} /></span>
                          </span>
                        </button>
                        <AnimatePresence initial={false}>
                          {open && (
                            <motion.div
                              key="detail"
                              initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }}
                              exit={{ height: 0, opacity: 0 }}
                              transition={{ duration: reduced ? 0 : 0.32, ease: [0.2, 0.8, 0.2, 1] }}
                              className="overflow-hidden"
                            >
                              <div className="mx-4 mb-4 rounded-2xl bg-[#F7FAF8] p-4">
                                <PaymentDetail p={p} reduced={reduced} feeBps={rates.collectionBps} />
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </motion.li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>

          {/* Desktop table, internal scroll only */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[780px] border-collapse text-left">
              <caption className="sr-only">Payments</caption>
              <thead>
                <tr className="border-b border-[#DCE5DF]">
                  {["Customer", "Reference", "Method", "Status", "When", "Amount", ""].map((h, hi) => (
                    <th key={hi} scope="col" className={`pm-label px-4 py-3.5 font-medium ${h === "Amount" ? "text-right" : ""}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <Fragment key={g.key}>
                    <tr className="border-b border-[#EEF3F0] bg-[#F7FAF8]">
                      <td colSpan={7} className="px-4 py-2.5">
                        <span className="flex items-center justify-between gap-3">
                          <span className="pm-label">{g.label}</span>
                          {g.totalMinor > 0n && (
                            <span className="type-mono text-[0.68rem] text-[#7A8A80]">
                              collected{" "}
                              <Money minor={g.totalMinor.toString()} currency={mainCurrency} className="text-[0.82rem] font-bold text-[#052E22]" />
                            </span>
                          )}
                        </span>
                      </td>
                    </tr>
                    {g.rows.map((p) => {
                      const open = openId === p.id;
                      return (
                        <Fragment key={p.id}>
                          <tr
                            onClick={() => toggle(p.id)} aria-expanded={open}
                            className={`cursor-pointer border-b border-[#EEF3F0] transition-colors ${open ? "bg-[#F4F7F5]" : "pm-row-hover"}`}
                          >
                            <td className="px-4 py-3">
                              <span className="flex min-w-0 items-center gap-2.5">
                                <MethodTile method={p.method} size={34} />
                                <span className="max-w-[170px] truncate text-[0.88rem] font-semibold text-[#0C1210]">{p.customer ?? "—"}</span>
                              </span>
                            </td>
                            <td className="type-mono whitespace-nowrap px-4 py-3 text-[0.76rem] text-[#5B6B61]">{p.reference}</td>
                            <td className="whitespace-nowrap px-4 py-3">
                              <span className="flex items-center gap-2">
                                <span className="text-[0.82rem] font-medium" style={{ color: methodMeta(p.method).color }}>
                                  {methodMeta(p.method).short}
                                </span>
                                {p.network && <NetworkTag network={p.network} className="text-[0.7rem]" />}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3"><Pill status={p.status} /></td>
                            <td className="type-mono whitespace-nowrap px-4 py-3 text-[0.72rem] text-[#7A8A80]" title={exactTime(p.createdAt)}>
                              {timeAgo(p.createdAt)}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right">
                              <Money minor={p.amountMinor} currency={p.currency} className="text-[0.95rem] font-bold text-[#0C1210]" />
                            </td>
                            <td className="px-3 py-3"><Chevron open={open} /></td>
                          </tr>
                          {open && (
                            <tr className="border-b border-[#EEF3F0] bg-[#F7FAF8]">
                              <td colSpan={7} className="px-5 py-5">
                                <motion.div
                                  initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}
                                  transition={{ duration: reduced ? 0 : 0.25 }}
                                >
                                  <PaymentDetail p={p} reduced={reduced} feeBps={rates.collectionBps} />
                                </motion.div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-[#EEF3F0] px-4 py-3.5 type-mono text-[0.66rem] leading-relaxed text-[#7A8A80] sm:px-5">
            Showing {visible?.length ?? 0} of {rows?.length ?? 0} loaded payments{demo ? " · demo data" : ""}.
            Export CSV covers up to 5,000 rows with the status filter applied.
          </p>
        </section>
      )}
    </div>
  );
}
