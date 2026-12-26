"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { api, ApiError, ghs } from "@/lib/api";
import { Dialog, DialogActions, DialogButton } from "@/components/admin/Dialog";
import { demoMerchants, type DemoMerchant } from "@/components/admin/demo";
import { usePlatformRates } from "@/lib/rates";
import {
  Avatar, BTN_DANGER_GHOST, BTN_GHOST, BTN_SOFT, DemoBanner, DemoTag,
  EmptyState, ErrorState, Fact, FilterChips, IconBank, IconCard, IconCheck,
  IconPhone, IconRefresh, IconStore, Notice, PageHeader, Pill, ProgressBar,
  SearchInput, SkeletonRows, classifyAdminError, hintCls, inputCls, labelCls,
  type PillTone,
} from "@/components/admin/ui";

interface Merchant {
  id: string; publicId: string; legalName: string; tradingName: string | null; status: string; createdAt: string;
  documentsUploaded: number; documentsApproved: number; payableMinor: string; liveCharges: number;
  feeAkwaPayBpsOverride: number | null; feeReserveBpsOverride: number | null;
  methods: { momo: boolean; card: boolean; bank: boolean };
}

const DEFAULT_RESERVE_BPS = 0;

const STATUS_TONE: Record<string, PillTone> = {
  active: "mint",
  pending_kyb: "warn",
  kyb_rejected: "red",
  suspended: "red",
  pending_email: "neutral",
  pending_profile: "neutral",
  closed: "neutral",
};

type ReasonAction = { merchant: Merchant; action: "reject" | "suspend" | "reinstate" };

const bpsToPct = (bps: number) => `${((Number.isFinite(bps) ? bps : 0) / 100).toFixed(2)}%`;
const statusLabel = (s: string) => (s ?? "").replace(/_/g, " ");

/**
 * Normalise a merchant row from ANY backend version.
 *
 * Deploy mismatch must never crash the console: a frontend that
 * knows about per-merchant method flags (migration 045) can be
 * served while the backend still returns the old payload with no
 * `methods` field at all. That exact mismatch crashed this page
 * on merchant click (m.methods.momo on undefined). Missing or
 * null fields fall back to the same defaults the backend uses:
 * methods enabled, counts zero, balance zero, no fee override.
 */
export function normalizeMerchant(raw: Partial<Merchant> | null | undefined): Merchant {
  const m = (raw ?? {}) as Partial<Merchant>;
  const methods = (m.methods ?? {}) as Partial<Merchant["methods"]>;
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const minor = (v: unknown) => {
    try { return BigInt(String(v ?? "0").split(".")[0] || "0").toString(); }
    catch { return "0"; }
  };
  const bps = (v: unknown) => {
    const n = Number(v);
    return v === null || v === undefined || !Number.isFinite(n) ? null : n;
  };
  return {
    id: String(m.id ?? m.publicId ?? ""),
    publicId: String(m.publicId ?? m.id ?? ""),
    legalName: String(m.legalName ?? "Merchant"),
    tradingName: m.tradingName ?? null,
    status: String(m.status ?? ""),
    createdAt: String(m.createdAt ?? ""),
    documentsUploaded: num(m.documentsUploaded),
    documentsApproved: num(m.documentsApproved),
    payableMinor: minor(m.payableMinor),
    liveCharges: num(m.liveCharges),
    feeAkwaPayBpsOverride: bps(m.feeAkwaPayBpsOverride),
    feeReserveBpsOverride: bps(m.feeReserveBpsOverride),
    methods: {
      momo: methods.momo !== false,
      card: methods.card !== false,
      bank: methods.bank !== false,
    },
  };
}

/**
 * The merchant command view (v7).
 *
 * One row per merchant carrying the numbers an operator actually
 * decides with: what we owe them, the commission rate they are
 * on — editable here (finance/owner) instead of in SQL — plus
 * live charges and documents. Row opens a detail drawer.
 *
 * Role gates mirror the backend exactly (CAPABILITIES in
 * packages/identity/src/auth.ts): suspend/reinstate and KYB
 * decisions are reviewer + owner; fee edits are finance + owner.
 * The role comes from /admin/overview's viewer field; if that
 * cannot be read, actions stay visible and the API's own 403 is
 * what the operator sees — the page never invents a permission
 * the backend did not grant.
 *
 * Method flags are per-merchant admin settings (migration 045),
 * enforced with platform routing at checkout.
 */
export default function MerchantsPage() {
  const rates = usePlatformRates();
  const platformFeeBps = rates.withdrawalBps;
  const [rows, setRows] = useState<Merchant[] | null>(null);
  const [status, setStatus] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [reasonFor, setReasonFor] = useState<ReasonAction | null>(null);
  const [feesFor, setFeesFor] = useState<Merchant | null>(null);
  const [detailFor, setDetailFor] = useState<Merchant | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);
  const searchTimer = useRef<number | null>(null);
  const [debouncedSearch, setDebouncedSearch] = useState("");

  // Deep links from the Overview KPI cards (/admin/merchants?status=active).
  useEffect(() => {
    try {
      const wanted = new URLSearchParams(window.location.search).get("status") ?? "";
      if (["pending_kyb", "active", "suspended", "kyb_rejected"].includes(wanted)) setStatus(wanted);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => { if (searchTimer.current) window.clearTimeout(searchTimer.current); };
  }, [search]);

  const load = useCallback(() => {
    const q = new URLSearchParams();
    if (status) q.set("status", status);
    if (debouncedSearch) q.set("q", debouncedSearch);
    api<{ data: Merchant[] }>(`/admin/merchants?${q}`)
      .then((r) => { setRows((r.data ?? []).map(normalizeMerchant)); setDemo(false); setLoadError(null); })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          // Labelled demo preview, filtered the same way the
          // server would filter, so the layout stays reviewable.
          const all = demoMerchants() as DemoMerchant[];
          const needle = debouncedSearch.trim().toLowerCase();
          setRows(all.filter((m) =>
            (!status || m.status === status) &&
            (!needle || `${m.legalName} ${m.tradingName ?? ""} ${m.publicId}`.toLowerCase().includes(needle)),
          ).map(normalizeMerchant));
          setDemo(true);
        } else {
          setRows([]);
          setDemo(false);
        }
      });
  }, [status, debouncedSearch]);

  useEffect(() => { load(); }, [load]);

  // The viewer's role, for gating the controls the backend would
  // refuse anyway. Failure leaves role null = "unknown".
  useEffect(() => {
    api<{ viewer: { role: string } }>("/admin/overview")
      .then((r) => setRole(r.viewer.role))
      .catch(() => setRole(null));
  }, []);

  const canSuspend = !demo && (role === null || role === "reviewer" || role === "owner");
  const canDecide = !demo && (role === null || role === "reviewer" || role === "owner");
  const canFees = !demo && (role === null || role === "finance" || role === "owner");

  async function simpleAct(m: Merchant, action: "approve") {
    setBusy(m.publicId);
    try {
      await api(`/admin/merchants/${m.publicId}/${action}`, { method: "POST", body: JSON.stringify({}) });
      setNote({ tone: "ok", text: `${m.legalName}: ${action} recorded.` });
      load();
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function reasonAct(text: string) {
    if (!reasonFor) return;
    const { merchant: m, action } = reasonFor;
    setBusy(m.publicId);
    try {
      await api(`/admin/merchants/${m.publicId}/${action}`, {
        method: "POST",
        body: JSON.stringify({ reason: text, note: text }),
      });
      setNote({ tone: "ok", text: `${m.legalName}: ${action} recorded.` });
      setReasonFor(null);
      load();
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function toggleMethod(raw: Merchant, key: "momo" | "card" | "bank", next: boolean) {
    const m = normalizeMerchant(raw);
    const optimistic = { ...m, methods: { ...m.methods, [key]: next } };
    setDetailFor(optimistic);
    setRows((prev) => prev?.map((r) => r.id === m.id ? optimistic : r) ?? prev);
    setBusy(`${m.publicId}:${key}`);
    try {
      const r = await api<{ methods: Merchant["methods"] }>(`/admin/merchants/${m.publicId}/methods`, {
        method: "PATCH", body: JSON.stringify({ [key]: next }),
      });
      const saved = normalizeMerchant({ ...m, methods: r.methods });
      setDetailFor(saved);
      setRows((prev) => prev?.map((row) => row.id === m.id ? saved : row) ?? prev);
      setNote({ tone: "ok", text: `${m.legalName}: ${key === "momo" ? "Mobile money" : key === "card" ? "Card" : "Bank"} ${next ? "enabled" : "turned off"}.` });
    } catch (e) {
      setDetailFor(m);
      setRows((prev) => prev?.map((r) => r.id === m.id ? m : r) ?? prev);
      setNote({ tone: "error", text: (e as Error).message });
    } finally { setBusy(null); }
  }

  const summary = useMemo(() => {
    const list = rows ?? [];
    return {
      shown: list.length,
      owedMinor: list.reduce((a, m) => a + BigInt(m.payableMinor || "0"), 0n),
      pending: list.filter((m) => m.status === "pending_kyb").length,
      active: list.filter((m) => m.status === "active").length,
    };
  }, [rows]);

  const actionsFor = (m: Merchant) => (
    <>
      {m.status === "pending_kyb" && canDecide && (
        <>
          <button type="button" onClick={(e) => { e.stopPropagation(); void simpleAct(m, "approve"); }} disabled={busy === m.publicId} className={BTN_SOFT}>
            <IconCheck size={14} /> Approve
          </button>
          <button type="button" onClick={(e) => { e.stopPropagation(); setReasonFor({ merchant: m, action: "reject" }); }} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>
            Reject
          </button>
        </>
      )}
      {m.status === "active" && canSuspend && (
        <button type="button" onClick={(e) => { e.stopPropagation(); setReasonFor({ merchant: m, action: "suspend" }); }} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>
          Suspend
        </button>
      )}
      {m.status === "suspended" && canSuspend && (
        <button type="button" onClick={(e) => { e.stopPropagation(); setReasonFor({ merchant: m, action: "reinstate" }); }} disabled={busy === m.publicId} className={BTN_SOFT}>
          Reinstate
        </button>
      )}
      {canFees && (
        <button type="button" onClick={(e) => { e.stopPropagation(); setFeesFor(m); }} disabled={busy === m.publicId} className={BTN_GHOST}>
          Edit commission
        </button>
      )}
      {demo && <DemoTag />}
    </>
  );

  if (detailFor) {
    return (
      <div className="grid gap-5">
        {note && <Notice tone={note.tone}>{note.text}</Notice>}
        <MerchantDetail
          merchant={detailFor}
          demo={demo}
          busy={busy}
          platformFeeBps={platformFeeBps}
          canDecide={canDecide}
          canSuspend={canSuspend}
          canFees={canFees}
          onBack={() => setDetailFor(null)}
          onApprove={(m) => void simpleAct(m, "approve")}
          onReason={(m, action) => setReasonFor({ merchant: m, action })}
          onFees={(m) => setFeesFor(m)}
          onToggleMethod={(m, key, next) => void toggleMethod(m, key, next)}
        />
        <ReasonDialog target={reasonFor} onClose={() => setReasonFor(null)} onSubmit={reasonAct} busy={busy !== null} />
        <FeesDialog merchant={feesFor} platformFeeBps={platformFeeBps} onClose={() => setFeesFor(null)}
          onSaved={(msg) => { setNote({ tone: "ok", text: msg }); load(); }}
          onError={(msg) => setNote({ tone: "error", text: msg })} />
      </div>
    );
  }

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Merchants"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Approving an account lets it take real money. Check the documents first.
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={load} />}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Your role can't see merchants"}
          body={
            loadError.kind === "auth"
              ? "The merchant list needs an admin session."
              : "Merchant records are limited to roles with people visibility."
          }
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={load}
        />
      ) : (
        <>
          <div className="flex gap-3 flex-wrap items-center">
            <FilterChips
              ariaLabel="Status filter"
              options={[
                { value: "", label: "All" },
                { value: "pending_kyb", label: "Pending KYB" },
                { value: "active", label: "Active" },
                { value: "suspended", label: "Suspended" },
                { value: "kyb_rejected", label: "KYB rejected" },
              ]}
              value={status}
              onChange={setStatus}
            />
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search name, trading name, id, email or phone"
              label="Search merchants"
              className="w-full sm:w-[340px] sm:ml-auto"
            />
          </div>

          {rows !== null && (
            <div className="flex flex-wrap gap-x-6 gap-y-2 border-y border-[#DCE5DF] py-3 text-[0.84rem] text-[#5B6B61]">
              <span><b className="text-[#0C1210]">{summary.shown}</b> shown</span>
              <span><b className="text-[#0C1210]">{summary.active}</b> active</span>
              <span><b className="text-[#0C1210]">{summary.pending}</b> pending KYB</span>
              <span className="sm:ml-auto">
                Owed to merchants in this view:{" "}
                <b className="pm-num text-[#0C1210]">{ghs(summary.owedMinor.toString())}</b>
              </span>
            </div>
          )}

          {note && <Notice tone={note.tone}>{note.text}</Notice>}

          {rows === null && <SkeletonRows n={5} />}
          {rows?.length === 0 && (
            <EmptyState
              icon={<IconStore size={26} />}
              title="No merchants match"
              body={
                search || status
                  ? "Nothing matches this filter and search together. Clear one and the list will widen."
                  : "No merchant accounts yet. Approved applications land here."
              }
              action={
                (search || status) ? (
                  <button type="button" className={BTN_GHOST} onClick={() => { setSearch(""); setStatus(""); }}>
                    Clear filter and search
                  </button>
                ) : undefined
              }
            />
          )}

          {rows !== null && rows.length > 0 && (
            <>
              {/* Desktop table */}
              <div className="pm-card overflow-hidden hidden md:block">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[860px] text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E3EBE5] bg-[#F8FAF8]">
                        {["Merchant", "Status", "Owed to merchant", "Commission", "Live charges", "Documents", ""].map((h, i) => (
                          <th key={i} className={`pm-label px-4 py-3 font-medium whitespace-nowrap ${i >= 2 && i <= 5 ? "text-right" : ""}`}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((m) => {
                        const effectiveFee = m.feeAkwaPayBpsOverride ?? platformFeeBps;
                        return (
                          <tr
                            key={m.id}
                            onClick={() => setDetailFor(m)}
                            className="pm-row-hover border-b border-[#E3EBE5] last:border-b-0 cursor-pointer"
                          >
                            <td className="px-4 py-3.5">
                              <div className="flex items-center gap-3 min-w-0">
                                <Avatar name={m.legalName} size={38} />
                                <div className="min-w-0">
                                  <p className="font-semibold text-[0.92rem] text-[#0C1210] truncate">{m.legalName}</p>
                                  <p className="type-mono text-[0.68rem] text-[#7A8A80] truncate">
                                    {m.tradingName && m.tradingName !== m.legalName ? `trades as ${m.tradingName} · ` : ""}{m.publicId}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="px-4 py-3.5">
                              <Pill tone={STATUS_TONE[m.status] ?? "neutral"} dot>{statusLabel(m.status)}</Pill>
                            </td>
                            <td className="px-4 py-3.5 text-right pm-num font-bold text-[0.95rem] text-[#0C1210] whitespace-nowrap">
                              {ghs(m.payableMinor)}
                            </td>
                            <td className="px-4 py-3.5 text-right whitespace-nowrap">
                              <span className="type-mono text-[0.88rem] text-[#0C1210]">{bpsToPct(effectiveFee)}</span>
                              <span className="block text-[0.7rem] text-[#7A8A80]">
                                {m.feeAkwaPayBpsOverride === null ? "platform default" : "custom rate"}
                              </span>
                            </td>
                            <td className="px-4 py-3.5 text-right type-mono text-[0.88rem] text-[#33413A]">
                              {m.liveCharges.toLocaleString("en-GB")}
                            </td>
                            <td className="px-4 py-3.5 text-right whitespace-nowrap">
                              <span className="type-mono text-[0.88rem] text-[#33413A]">
                                {m.documentsApproved}/{m.documentsUploaded}
                              </span>
                              <span className="block text-[0.7rem] text-[#7A8A80]">approved</span>
                            </td>
                            <td className="px-4 py-3.5">
                              <div className="flex gap-1.5 justify-end flex-wrap">{actionsFor(m)}</div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Phone cards */}
              <div className="grid gap-3 md:hidden">
                {rows.map((m) => {
                  const effectiveFee = m.feeAkwaPayBpsOverride ?? platformFeeBps;
                  return (
                    <article key={m.id} className="pm-card p-4">
                      <button type="button" onClick={() => setDetailFor(m)} className="w-full text-left cursor-pointer">
                        <div className="flex items-start gap-3">
                          <Avatar name={m.legalName} size={40} />
                          <div className="min-w-0 flex-1">
                            <h2 className="font-bold text-[0.98rem] text-[#0C1210] leading-snug break-words">{m.legalName}</h2>
                            {m.tradingName && m.tradingName !== m.legalName && (
                              <p className="text-[0.8rem] text-[#5B6B61]">trades as {m.tradingName}</p>
                            )}
                            <p className="type-mono text-[0.68rem] text-[#7A8A80] break-all">{m.publicId}</p>
                            <p className="mt-2">
                              <Pill tone={STATUS_TONE[m.status] ?? "neutral"} dot>{statusLabel(m.status)}</Pill>
                            </p>
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-x-4 gap-y-3 mt-4">
                          <Figure label="Owed to merchant" value={ghs(m.payableMinor)} strong />
                          <Figure label="Commission" value={bpsToPct(effectiveFee)} hint={m.feeAkwaPayBpsOverride === null ? "platform default" : "custom"} />
                          <Figure label="Live charges" value={m.liveCharges.toLocaleString("en-GB")} />
                          <Figure label="Documents" value={`${m.documentsApproved}/${m.documentsUploaded} approved`} />
                        </div>
                      </button>
                      {!demo && (
                        <div className="flex gap-2 flex-wrap mt-4 pt-4 border-t border-[#E3EBE5]">
                          {actionsFor(m)}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </>
          )}

          <p className="text-[0.82rem] text-[#5B6B61] max-w-[72ch] leading-relaxed">
            Suspension stops new activity immediately and revokes open sessions. It does not touch the
            ledger: money already owed stays owed. Commission changes apply to future charges only — a
            charge&apos;s fee is pinned when the charge is taken.
          </p>
        </>
      )}

      <ReasonDialog target={reasonFor} onClose={() => setReasonFor(null)} onSubmit={reasonAct} busy={busy !== null} />
      <FeesDialog
        merchant={feesFor}
        platformFeeBps={platformFeeBps}
        onClose={() => setFeesFor(null)}
        onSaved={(msg) => { setNote({ tone: "ok", text: msg }); load(); }}
        onError={(msg) => setNote({ tone: "error", text: msg })}
      />
    </div>
  );
}

function Figure({ label, value, hint, strong }: { label: string; value: string; hint?: string; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="pm-label">{label}</p>
      <p className={`mt-1 break-words ${strong ? "pm-num font-bold text-[1.02rem] text-[#0C1210]" : "type-mono text-[0.92rem] text-[#0C1210]"}`}>
        {value}
      </p>
      {hint && <p className="text-[0.7rem] text-[#7A8A80]">{hint}</p>}
    </div>
  );
}

/** Inline merchant detail: borderless full-page view, no drawer frame. */
function MerchantDetail({
  merchant: rawMerchant, demo, busy, platformFeeBps, canDecide, canSuspend, canFees,
  onBack, onApprove, onReason, onFees, onToggleMethod,
}: {
  merchant: Merchant;
  demo: boolean;
  busy: string | null;
  platformFeeBps: number;
  canDecide: boolean;
  canSuspend: boolean;
  canFees: boolean;
  onBack: () => void;
  onApprove: (m: Merchant) => void;
  onReason: (m: Merchant, action: "reject" | "suspend" | "reinstate") => void;
  onFees: (m: Merchant) => void;
  onToggleMethod: (m: Merchant, key: "momo" | "card" | "bank", next: boolean) => void;
}) {
  const m = normalizeMerchant(rawMerchant);
  const joined = new Date(m.createdAt);
  const joinedLabel = Number.isNaN(joined.getTime())
    ? "date not recorded"
    : joined.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const effectiveFee = m.feeAkwaPayBpsOverride ?? platformFeeBps;
  const docPct = m.documentsUploaded > 0 ? (m.documentsApproved / m.documentsUploaded) * 100 : 0;
  const kyc = m.documentsUploaded === 0
    ? "No documents"
    : m.documentsApproved === m.documentsUploaded
      ? "Verified"
      : m.status === "pending_kyb" ? "Under review" : "Not verified";
  const methods = [
    { key: "momo" as const, label: "Mobile money", icon: <IconPhone size={17} />, on: m.methods.momo },
    { key: "card" as const, label: "Card", icon: <IconCard size={17} />, on: m.methods.card },
    { key: "bank" as const, label: "Bank", icon: <IconBank size={17} />, on: m.methods.bank },
  ];
  const canToggle = !demo && canSuspend;

  return (
    <section aria-label={`${m.legalName} detail`}>
      <button type="button" onClick={onBack} className="text-[0.88rem] font-semibold text-[#0A7C42] cursor-pointer">
        ← Back to merchants
      </button>
      <div className="flex items-start gap-4 flex-wrap mt-5 pb-5 border-b border-[#DCE5DF]">
        <Avatar name={m.legalName} size={52} />
        <div className="min-w-0 flex-1 basis-[calc(100%-68px)] sm:basis-auto">
          <h1 className="type-display text-[1.7rem] leading-tight text-[#0C1210] break-words">{m.legalName}</h1>
          <p className="type-mono text-[0.75rem] text-[#7A8A80] break-all mt-1">{m.publicId}</p>
          <p className="text-[0.85rem] text-[#5B6B61] mt-2">
            {m.tradingName && m.tradingName !== m.legalName ? `Trades as ${m.tradingName} · ` : ""}
            Joined {joinedLabel}
          </p>
        </div>
        <Pill tone={STATUS_TONE[m.status] ?? "neutral"} dot>{statusLabel(m.status)}</Pill>
        {demo && <DemoTag />}
      </div>

      <div className="py-6 border-b border-[#DCE5DF]">
        <p className="pm-label">Owed to merchant</p>
        <p className="pm-num text-[2.2rem] font-extrabold leading-none mt-2 text-[#052E22]">{ghs(m.payableMinor)}</p>
        <p className="text-[0.85rem] text-[#5B6B61] mt-2">Payable balance on the ledger. Suspension never touches this.</p>
      </div>

      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-6 py-6 border-b border-[#DCE5DF]">
        <Fact label="Live charges" mono>{m.liveCharges.toLocaleString("en-GB")}</Fact>
        <Fact label="KYC status">{kyc}</Fact>
        <Fact label="Withdrawal commission" mono>
          {bpsToPct(effectiveFee)}
          <span className="block text-[0.72rem] text-[#7A8A80] font-normal">
            {m.feeAkwaPayBpsOverride === null ? "platform rate" : "custom rate"}
          </span>
        </Fact>
        <Fact label="Rolling reserve" mono>
          0.00%
          <span className="block text-[0.72rem] text-[#7A8A80] font-normal">not charged</span>
        </Fact>
      </dl>

      <div className="py-6 border-b border-[#DCE5DF]">
        <div className="flex items-baseline justify-between gap-3 mb-2">
          <p className="pm-label">Documents</p>
          <p className="type-mono text-[0.78rem] text-[#33413A]">{m.documentsApproved}/{m.documentsUploaded} approved</p>
        </div>
        <ProgressBar value={docPct} tone={docPct >= 100 && m.documentsUploaded > 0 ? "#0A7C42" : "#E8A13A"} />
        <p className="text-[0.82rem] text-[#5B6B61] mt-2">
          {m.documentsUploaded === 0 ? "No documents uploaded yet — not verified."
            : docPct >= 100 ? "Every uploaded document is approved."
            : "Some documents are still awaiting a decision."}
        </p>
      </div>

      <div className="py-6 border-b border-[#DCE5DF]">
        <p className="pm-label">Payment methods</p>
        <p className="text-[0.82rem] text-[#5B6B61] mt-1">Merchant switch and platform routing must both be on.</p>
        <div className="grid sm:grid-cols-3 gap-x-8 gap-y-2 mt-3">
          {methods.map((x) => {
            const saving = busy === `${m.publicId}:${x.key}`;
            return (
              <div key={x.key} className="flex items-center gap-3 py-3 border-b border-[#E3EBE5] sm:border-b-0">
                <span className="text-[#052E22]">{x.icon}</span>
                <span className="flex-1 min-w-0">
                  <span className="block font-semibold text-[0.9rem] text-[#0C1210]">{x.label}</span>
                  <span className="block text-[0.75rem] text-[#7A8A80]">{saving ? "Saving…" : x.on ? "Enabled" : "Off"}</span>
                </span>
                <button
                  type="button" role="switch" aria-checked={x.on}
                  aria-label={`${x.label} for ${m.legalName}`}
                  disabled={!canToggle || saving}
                  onClick={() => onToggleMethod(m, x.key, !x.on)}
                  className={`relative h-7 w-12 shrink-0 rounded-full transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${x.on ? "bg-[#0A7C42]" : "bg-[#CBD8CF]"}`}
                >
                  <span className={`absolute top-1 h-5 w-5 rounded-full bg-white transition-all ${x.on ? "left-6" : "left-1"}`} />
                </button>
              </div>
            );
          })}
        </div>
        {demo && <p className="text-[0.82rem] text-[#7A5510] mt-2">Demo preview — switches save against the real backend once it answers.</p>}
      </div>

      <div className="py-6">
        <p className="pm-label mb-3">Actions</p>
        {demo ? (
          <p className="text-[0.85rem] text-[#7A5510]">Demo preview — actions are disabled until the backend answers.</p>
        ) : (
          <div className="flex gap-2 flex-wrap">
            {m.status === "pending_kyb" && canDecide && (<>
              <button type="button" onClick={() => onApprove(m)} disabled={busy === m.publicId} className={BTN_SOFT}><IconCheck size={14} /> Approve</button>
              <button type="button" onClick={() => onReason(m, "reject")} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>Reject</button>
            </>)}
            {m.status === "active" && canSuspend && (
              <button type="button" onClick={() => onReason(m, "suspend")} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>Suspend</button>
            )}
            {m.status === "suspended" && canSuspend && (
              <button type="button" onClick={() => onReason(m, "reinstate")} disabled={busy === m.publicId} className={BTN_SOFT}>Reinstate</button>
            )}
            {canFees && (
              <button type="button" onClick={() => onFees(m)} disabled={busy === m.publicId} className={BTN_GHOST}>Edit commission</button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * Reason capture for suspend / reject / reinstate.
 *
 * A rejection or suspension without a recorded reason is useless
 * to the merchant and indefensible to a regulator — the API
 * refuses an empty reason for suspend and reject, and so does
 * this dialog. Reinstate takes an optional note.
 */
function ReasonDialog({
  target, onClose, onSubmit, busy,
}: {
  target: ReasonAction | null;
  onClose: () => void;
  onSubmit: (text: string) => void;
  busy: boolean;
}) {
  const [text, setText] = useState("");
  useEffect(() => { if (target) setText(""); }, [target]);

  if (!target) return null;
  const { merchant: m, action } = target;
  const required = action !== "reinstate";
  const titles = {
    reject: `Reject ${m.legalName}`,
    suspend: `Suspend ${m.legalName}`,
    reinstate: `Reinstate ${m.legalName}`,
  };
  const bodies = {
    reject: "The merchant will be told this reason. Their application stays on record.",
    suspend: "Suspension is immediate: live keys stop working and open sessions are revoked. Money already owed stays owed. The merchant will be told this reason.",
    reinstate: "The merchant returns to active and can take payments again. A note is kept on the audit record.",
  };

  return (
    <Dialog open onClose={onClose} title={titles[action]}>
      <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">{bodies[action]}</p>
      <label className="grid gap-1.5 mt-4">
        <span className={labelCls}>{required ? "Reason" : "Note (optional)"}</span>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          autoFocus
          placeholder={action === "reinstate" ? "Why is this account coming back?" : "Why is this happening?"}
          className={`${inputCls} resize-none`}
        />
        {required && !text.trim() && <span className={hintCls}>A reason is required — the merchant sees it.</span>}
      </label>
      <DialogActions>
        <DialogButton onClick={onClose}>Cancel</DialogButton>
        <DialogButton
          tone={action === "reinstate" ? "go" : "stop"}
          busy={busy}
          disabled={required && !text.trim()}
          onClick={() => { if (!required || text.trim()) onSubmit(text.trim()); }}
        >
          {busy ? "Saving…" : `${action[0].toUpperCase()}${action.slice(1)}`}
        </DialogButton>
      </DialogActions>
    </Dialog>
  );
}

/**
 * The commission editor.
 *
 * Commission and reserve are edited side by side but labelled as
 * what they are: the commission is PrimeMarket Pay's revenue; the
 * reserve is a rolling withholding credited back to the merchant
 * later. Conflating the two in one "fee" field is how merchants
 * end up believing they were charged 12% when they were charged
 * 5% and withheld 5%.
 */
function FeesDialog({
  merchant: m, platformFeeBps, onClose, onSaved, onError,
}: {
  merchant: Merchant | null;
  platformFeeBps: number;
  onClose: () => void;
  onSaved: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [feePct, setFeePct] = useState("");
  const [reservePct, setReservePct] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!m) return;
    setFeePct(((m.feeAkwaPayBpsOverride ?? platformFeeBps) / 100).toString());
    setReservePct(((m.feeReserveBpsOverride ?? DEFAULT_RESERVE_BPS) / 100).toString());
    setError(null);
  }, [m, platformFeeBps]);

  if (!m) return null;

  const parseBps = (s: string): number | null => {
    const n = Number(s);
    if (s.trim() === "" || Number.isNaN(n) || n < 0 || n > 100) return null;
    return Math.round(n * 100);
  };

  async function save(clear: boolean) {
    if (!m) return;
    const feeBps = clear ? null : parseBps(feePct);
    const reserveBps = clear ? null : parseBps(reservePct);
    if (!clear && (feeBps === null || reserveBps === null)) {
      setError("Enter percentages between 0 and 100 (two decimals at most).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/merchants/${m.publicId}/fees`, {
        method: "PATCH",
        body: JSON.stringify({ fee_bps: feeBps, reserve_bps: reserveBps }),
      });
      onSaved(clear
        ? `${m.legalName}: back on the platform defaults (${bpsToPct(platformFeeBps)} commission, ${bpsToPct(DEFAULT_RESERVE_BPS)} reserve).`
        : `${m.legalName}: commission ${bpsToPct(feeBps!)}, reserve ${bpsToPct(reserveBps!)} — future charges only.`);
      onClose();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : (e as Error).message;
      setError(msg);
      onError(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title={`Commission — ${m.legalName}`}>
      <p className="text-[0.9rem] text-[#5B6B61] leading-relaxed">
        {m.feeAkwaPayBpsOverride === null
          ? <>Currently on the platform default of <b className="text-[#0C1210]">{bpsToPct(platformFeeBps)}</b>.</>
          : <>Currently on a custom rate of <b className="text-[#0C1210]">{bpsToPct(m.feeAkwaPayBpsOverride)}</b>.</>}
        {" "}Changes apply to future charges only.
      </p>

      <div className="grid gap-4 mt-4">
        <label className="grid gap-1.5">
          <span className={labelCls}>Commission (%)</span>
          <input
            type="number" min="0" max="100" step="0.05"
            value={feePct}
            onChange={(e) => setFeePct(e.target.value)}
            className={`${inputCls} type-mono`}
          />
          <span className={hintCls}>What PrimeMarket Pay earns on each collection.</span>
        </label>
        <label className="grid gap-1.5">
          <span className={labelCls}>Rolling reserve (%)</span>
          <input
            type="number" min="0" max="100" step="0.05"
            value={reservePct}
            onChange={(e) => setReservePct(e.target.value)}
            className={`${inputCls} type-mono`}
          />
          <span className={hintCls}>
            Withheld from settlements and credited back later. Not revenue — kept separate on purpose.
          </span>
        </label>
      </div>

      {error && <p role="alert" className="text-[0.85rem] text-[#B42318] mt-3">{error}</p>}

      <DialogActions>
        <DialogButton onClick={() => save(true)} busy={busy}>Use defaults</DialogButton>
        <DialogButton onClick={onClose}>Cancel</DialogButton>
        <DialogButton tone="dark" onClick={() => save(false)} busy={busy}>{busy ? "Saving…" : "Save rates"}</DialogButton>
      </DialogActions>
    </Dialog>
  );
}
