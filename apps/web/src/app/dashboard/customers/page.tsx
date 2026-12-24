"use client";

import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { api, ApiError } from "@/lib/api";
import { demoPayments } from "@/lib/demo";
import { useMe, useDemo } from "@/components/dashboard/Shell";
import {
  PageHead, KpiCard, SearchBox, Banner, Empty, Rows, Pill, SegTabs,
  Initials, MethodIcon, methodMeta, Money, timeAgo, BTN_GHOST,
} from "@/components/dashboard/bits";
import { NetworkTag } from "@/components/dashboard/NetworkTag";

/**
 * Customers — grouped from the merchant's payments (live API when
 * signed in, labelled demo sample in demo mode). No separate CRM
 * table: the payment record is the source of truth, so every
 * figure here is "in the loaded payments", never lifetime.
 */
interface Row {
  id: string; reference: string; customer: string | null; amountMinor: string;
  currency: string; status: string; createdAt: string; method: string; network: string | null;
}

interface Customer {
  name: string; count: number; succeeded: number; totalMinor: bigint;
  first: string; last: string; methods: Map<string, number>;
  networks: Set<string>; payments: Row[];
}

const SORTS = [
  { value: "total", label: "Top spenders" },
  { value: "recent", label: "Most recent" },
  { value: "count", label: "Most payments" },
  { value: "name", label: "Name" },
];

export default function CustomersPage() {
  const me = useMe();
  const demo = useDemo();
  const reduced = !!useReducedMotion();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState("total");
  const [openName, setOpenName] = useState<string | null>(null);

  useEffect(() => {
    if (!me) return;
    setError(null);
    if (demo) { setRows(demoPayments()); return; }
    api<{ data: Row[] }>("/me/payments")
      .then((r) => setRows(r.data))
      .catch((e) => {
        setRows([]);
        setError(e instanceof ApiError ? e.message : "Could not load your customers.");
      });
  }, [demo, me]);

  const customers = useMemo<Customer[]>(() => {
    const map = new Map<string, Customer>();
    for (const r of rows ?? []) {
      if (!r.customer) continue;
      const c = map.get(r.customer) ?? {
        name: r.customer, count: 0, succeeded: 0, totalMinor: 0n,
        first: r.createdAt, last: r.createdAt,
        methods: new Map<string, number>(), networks: new Set<string>(), payments: [],
      };
      c.count += 1;
      if (r.status === "succeeded" || r.status === "successful" || r.status === "paid") {
        c.succeeded += 1;
        c.totalMinor += BigInt(r.amountMinor);
      }
      if (r.createdAt > c.last) c.last = r.createdAt;
      if (r.createdAt < c.first) c.first = r.createdAt;
      c.methods.set(r.method, (c.methods.get(r.method) ?? 0) + 1);
      if (r.network) c.networks.add(r.network);
      c.payments.push(r);
      map.set(r.customer, c);
    }
    const list = [...map.values()];
    for (const c of list) c.payments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const query = q.trim().toLowerCase();
    return list
      .filter((c) => !query || c.name.toLowerCase().includes(query))
      .sort((a, b) => {
        if (sort === "recent") return b.last.localeCompare(a.last);
        if (sort === "count") return b.count - a.count;
        if (sort === "name") return a.name.localeCompare(b.name);
        return a.totalMinor === b.totalMinor ? 0 : a.totalMinor > b.totalMinor ? -1 : 1;
      });
  }, [rows, q, sort]);

  const allCustomers = useMemo(() => new Set((rows ?? []).map((r) => r.customer).filter(Boolean)).size, [rows]);
  const totalCollected = useMemo(
    () => (rows ?? []).filter((r) => r.status === "succeeded").reduce((s, r) => s + BigInt(r.amountMinor), 0n),
    [rows],
  );
  const repeatCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows ?? []) if (r.customer) counts.set(r.customer, (counts.get(r.customer) ?? 0) + 1);
    return [...counts.values()].filter((n) => n > 1).length;
  }, [rows]);
  const avgMinor = allCustomers > 0 ? totalCollected / BigInt(allCustomers) : 0n;
  const maxTotal = customers.reduce((m, c) => (c.totalMinor > m ? c.totalMinor : m), 0n);

  return (
    <div className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
      <PageHead
        eyebrow="Collections" title="Customers" demo={demo}
        sub="Everyone who has paid you, grouped from your payment records. Tap a customer for their full history."
      />

      <section aria-label="Customer summary" className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <KpiCard label="Customers" accent="#052E22" value={<span className="pm-num">{rows === null ? "—" : allCustomers}</span>} sub="In the loaded payments" />
        <KpiCard
          label="Collected from them" accent="#0A7C42"
          value={rows === null ? "—" : <Money minor={totalCollected.toString()} currency="GHS" className="whitespace-nowrap text-[1rem] sm:text-[1.3rem]" />}
          sub="Succeeded payments, in view"
        />
        <KpiCard
          label="Average per customer" accent="#D92D20"
          value={rows === null ? "—" : <Money minor={avgMinor.toString()} currency="GHS" className="whitespace-nowrap text-[1rem] sm:text-[1.3rem]" />}
          sub="Collected per customer, in view"
        />
        <KpiCard label="Repeat customers" accent="#0A7C42" value={<span className="pm-num">{rows === null ? "—" : repeatCount}</span>} sub="Paid more than once, in view" />
      </section>

      <section className="pm-card flex flex-wrap items-center gap-3 p-4 sm:p-5">
        <SearchBox value={q} onChange={setQ} placeholder="Search customers…" label="Search customers" />
        <SegTabs ariaLabel="Sort customers" value={sort} onChange={setSort} options={SORTS} />
      </section>

      {error && (
        <Banner tone="error">Couldn&apos;t load your customers — {error} Your money is unaffected.</Banner>
      )}

      {rows === null ? (
        <div className="pm-card p-5"><Rows n={5} /></div>
      ) : customers.length === 0 && !error ? (
        <Empty
          title={q ? "No customers match" : "No customers yet"}
          body={q ? "Try a different name." : "Share a payment link to get your first payment — the customer will appear here automatically."}
        />
      ) : (
        <section className="pm-card min-w-0 overflow-hidden">
          <ul className="divide-y divide-[#EEF3F0]">
            {customers.map((c, i) => {
              const open = openName === c.name;
              const share = maxTotal > 0n ? Number((c.totalMinor * 100n) / maxTotal) : 0;
              return (
                <motion.li
                  key={c.name}
                  initial={reduced ? undefined : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: Math.min(i, 8) * 0.03, duration: 0.3 }}
                >
                  <button
                    type="button" aria-expanded={open}
                    onClick={() => setOpenName(open ? null : c.name)}
                    className="flex w-full items-center gap-3.5 px-4 py-4 text-left transition hover:bg-[#F4F7F5] active:bg-[#F4F7F5] cursor-pointer sm:px-5"
                  >
                    <Initials name={c.name} size={44} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="break-words font-bold text-[#0C1210]">{c.name}</span>
                        {c.count > 1 && (
                          <span className="rounded-full border border-[#0A7C42]/35 bg-[#0A7C42]/10 px-2 py-0.5 type-mono text-[0.6rem] uppercase tracking-[0.1em] text-[#0A7C42]">
                            Repeat
                          </span>
                        )}
                      </span>
                      <span className="mt-0.5 block text-[0.82rem] text-[#5B6B61]">
                        {c.count} payment{c.count === 1 ? "" : "s"} · last {timeAgo(c.last)}
                      </span>
                      <span className="mt-2 flex flex-wrap items-center gap-1.5">
                        {[...c.methods.keys()].map((m) => (
                          <span key={m} className="inline-flex items-center gap-1 rounded-full border border-[#DCE5DF] bg-white px-2 py-0.5 text-[0.7rem] font-medium" style={{ color: methodMeta(m).color }}>
                            <MethodIcon method={m} size={12} /> {methodMeta(m).short}
                          </span>
                        ))}
                        {[...c.networks].map((n) => <NetworkTag key={n} network={n} className="text-[0.68rem]" />)}
                      </span>
                      <span aria-hidden="true" className="mt-2.5 block h-1.5 max-w-[280px] overflow-hidden rounded-full bg-[#EAF0EC]">
                        <span className="block h-full rounded-full bg-gradient-to-r from-[#052E22] to-[#0A7C42] transition-all" style={{ width: `${share}%` }} />
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <Money minor={c.totalMinor.toString()} currency="GHS" className="block whitespace-nowrap text-[1rem] font-extrabold text-[#052E22] sm:text-[1.1rem]" />
                      <span className="mt-0.5 block text-[0.74rem] text-[#7A8A80]">total spent</span>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"
                        className={`ml-auto mt-1.5 text-[#7A8A80] transition-transform duration-300 ${open ? "rotate-180" : ""}`}>
                        <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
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
                        <div className="mx-4 mb-4 rounded-2xl bg-[#F7FAF8] p-4 sm:mx-5 sm:p-5">
                          <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                            <div className="min-w-0">
                              <dt className="pm-label">Total spent</dt>
                              <dd className="mt-1"><Money minor={c.totalMinor.toString()} currency="GHS" className="text-[1.05rem] font-extrabold text-[#052E22]" /></dd>
                            </div>
                            <div className="min-w-0">
                              <dt className="pm-label">Payments</dt>
                              <dd className="pm-num mt-1 text-[1.05rem] font-extrabold text-[#0C1210]">
                                {c.count} <span className="text-[0.78rem] font-medium text-[#7A8A80]">({c.succeeded} succeeded)</span>
                              </dd>
                            </div>
                            <div className="min-w-0">
                              <dt className="pm-label">First payment</dt>
                              <dd className="mt-1 text-[0.88rem] font-medium text-[#0C1210]">
                                {new Date(c.first).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                              </dd>
                            </div>
                            <div className="min-w-0">
                              <dt className="pm-label">Last payment</dt>
                              <dd className="mt-1 text-[0.88rem] font-medium text-[#0C1210]">
                                {new Date(c.last).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                                <span className="text-[#7A8A80]"> · {timeAgo(c.last)}</span>
                              </dd>
                            </div>
                          </dl>

                          <div className="mt-5 grid gap-4 lg:grid-cols-[240px_1fr]">
                            <div className="rounded-2xl border border-[#DCE5DF] bg-white p-4">
                              <p className="pm-label mb-3">How they pay</p>
                              <ul className="grid gap-3">
                                {[...c.methods.entries()].map(([m, n]) => (
                                  <li key={m}>
                                    <div className="flex items-center gap-2 text-[0.84rem]">
                                      <span style={{ color: methodMeta(m).color }}><MethodIcon method={m} size={15} /></span>
                                      <span className="flex-1 font-medium text-[#0C1210]">{methodMeta(m).label}</span>
                                      <span className="type-mono text-[0.72rem] text-[#7A8A80]">{n}×</span>
                                    </div>
                                    <div aria-hidden="true" className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[#EAF0EC]">
                                      <div className="h-full rounded-full" style={{ width: `${(n / c.count) * 100}%`, background: methodMeta(m).color }} />
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            </div>
                            <div className="min-w-0">
                              <p className="pm-label mb-2">Payment history</p>
                              <ul className="divide-y divide-[#EEF3F0] rounded-2xl border border-[#DCE5DF] bg-white px-4">
                                {c.payments.map((p) => (
                                  <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3">
                                    <span className="type-mono min-w-0 flex-1 truncate text-[0.76rem] text-[#5B6B61]">
                                      {p.reference} · {methodMeta(p.method).short}{p.network ? ` · ${p.network}` : ""} · {timeAgo(p.createdAt)}
                                    </span>
                                    <Pill status={p.status} />
                                    <Money minor={p.amountMinor} currency={p.currency} className="whitespace-nowrap text-[0.92rem] font-bold text-[#0C1210]" />
                                  </li>
                                ))}
                              </ul>
                              <p className="mt-3 text-[0.78rem] leading-relaxed text-[#7A8A80]">
                                Contact details aren&apos;t stored on payment records, so there&apos;s nothing
                                to email or message from here yet.
                              </p>
                            </div>
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.li>
              );
            })}
          </ul>
          <p className="flex flex-wrap items-center gap-3 border-t border-[#EEF3F0] px-4 py-3.5 type-mono text-[0.66rem] leading-relaxed text-[#7A8A80] sm:px-5">
            <span className="flex-1 min-w-[200px]">
              Grouped from the latest loaded payments{demo ? " · demo data" : ""} — older customers may not appear.
            </span>
            <a href="/dashboard/payment-links" className={BTN_GHOST}>New payment link</a>
          </p>
        </section>
      )}
    </div>
  );
}
