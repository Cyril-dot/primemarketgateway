"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { api, ApiError, ghs } from "@/lib/api";
import { Dialog, DialogActions, DialogButton } from "@/components/admin/Dialog";
import { demoMerchantDetail, demoMerchants, type DemoMerchant } from "@/components/admin/demo";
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
  feeBpsOverride: number | null; feeReserveBpsOverride: number | null;
  customerFeeBpsOverride: number | null;
  methods: { momo: boolean; card: boolean; bank: boolean };
}

const DEFAULT_RESERVE_BPS = 0;
type Raw = Record<string, unknown>;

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
    feeBpsOverride: bps(
      (m as Raw).feeBpsOverride ?? (m as Raw).fee_bps_override ??
      Object.entries(m as Raw).find(([k]) => k.endsWith("BpsOverride") && k !== "feeReserveBpsOverride" && k !== "customerFeeBpsOverride")?.[1],
    ),
    feeReserveBpsOverride: bps(m.feeReserveBpsOverride),
    customerFeeBpsOverride: bps((m as Raw).customerFeeBpsOverride ?? (m as Raw).customer_fee_bps),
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
 * live charges and documents. Row opens the borderless detail page.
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
  const platformCustomerBps = rates.customerBps;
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
          platformCustomerBps={platformCustomerBps}
          canDecide={canDecide}
          canSuspend={canSuspend}
          canFees={canFees}
          onBack={() => setDetailFor(null)}
          onApprove={(m) => void simpleAct(m, "approve")}
          onReason={(m, action) => setReasonFor({ merchant: m, action })}
          onToggleMethod={(m, key, next) => void toggleMethod(m, key, next)}
          onFeesSaved={(msg) => { setNote({ tone: "ok", text: msg }); load(); }}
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
              <div className="hidden md:block border-y border-[#DCE5DF]">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[860px] text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E3EBE5]">
                        {["Merchant", "Status", "Owed to merchant", "Commission", "Live charges", "Documents", ""].map((h, i) => (
                          <th key={i} className={`pm-label px-4 py-3 font-medium whitespace-nowrap ${i >= 2 && i <= 5 ? "text-right" : ""}`}>
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((m) => {
                        const effectiveFee = m.feeBpsOverride ?? platformFeeBps;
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
                                {m.feeBpsOverride === null ? "platform default" : "custom rate"}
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
              <div className="grid md:hidden border-t border-[#DCE5DF]">
                {rows.map((m) => {
                  const effectiveFee = m.feeBpsOverride ?? platformFeeBps;
                  return (
                    <article key={m.id} className="py-4 border-b border-[#DCE5DF]">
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
                          <Figure label="Commission" value={bpsToPct(effectiveFee)} hint={m.feeBpsOverride === null ? "platform default" : "custom"} />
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

/* ── Merchant detail data ──────────────────────────────────────────
 * GET /admin/merchants/:id. Parsed defensively: camelCase or
 * snake_case, nested or flat, missing sections read as "not in
 * this record" (null) rather than crashing or inventing rows.
 * Historical payments may carry their original gateway label as
 * data; it is shown as recorded, never as a live choice. */

interface DetailDoc { id: string; type: string; uploadedAt: string; reviewedAt: string | null; approved: boolean | null; rejectReason: string | null }
interface DetailKey { id: string; mode: string; type: string; label: string; masked: string; createdAt: string; lastUsedAt: string | null; revoked: boolean }
interface DetailPayment { id: string; amountMinor: string; currency: string; status: string; method: string; network: string | null; provider: string | null; createdAt: string }
interface MerchantExtra {
  email: string | null; phone: string | null;
  suspendedReason: string | null; kybRejectReason: string | null;
  documents: DetailDoc[] | null;
  apiKeys: DetailKey[] | null;
  payoutAccount: { kind: string; account: string; name: string; network: string | null; bankCode: string | null; balanceMinor: string | null } | null;
  payments: DetailPayment[] | null;
  readyMinor: string | null; pendingMinor: string | null;
}

const asRaw = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const pick = (r: Raw, ...keys: string[]): unknown => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return null;
};
const str = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));
const minorStr = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  try { return BigInt(String(v).split(".")[0] || "0").toString(); } catch { return null; }
};

function normalizeExtra(raw: unknown): MerchantExtra {
  const root = asRaw(raw);
  const m = { ...asRaw(root.merchant), ...root };
  const docsRaw = pick(root, "documents", "kyb_documents", "kybDocuments");
  const keysRaw = pick(root, "api_keys", "apiKeys", "keys");
  const paysRaw = pick(root, "payments", "charges", "recent_payments", "recentPayments");
  const payoutRaw = pick(root, "payout_account", "payoutAccount", "payout_destination", "payoutDestination");
  const balances = asRaw(pick(root, "balances", "balance_summary", "balanceSummary"));
  const payout = payoutRaw ? asRaw(payoutRaw) : null;
  return {
    email: str(pick(m, "email", "contact_email", "contactEmail")),
    phone: str(pick(m, "phone", "contact_phone", "contactPhone")),
    suspendedReason: str(pick(m, "suspended_reason", "suspendedReason")),
    kybRejectReason: str(pick(m, "kyb_reject_reason", "kybRejectReason")),
    documents: Array.isArray(docsRaw)
      ? docsRaw.map((d, i) => {
          const r = asRaw(d);
          return {
            id: str(pick(r, "id")) ?? `doc-${i}`,
            type: str(pick(r, "doc_type", "docType", "type")) ?? "Document",
            uploadedAt: str(pick(r, "uploaded_at", "uploadedAt", "created_at", "createdAt")) ?? "",
            reviewedAt: str(pick(r, "reviewed_at", "reviewedAt")),
            approved: typeof r.approved === "boolean" ? r.approved : null,
            rejectReason: str(pick(r, "reject_reason", "rejectReason")),
          };
        })
      : null,
    apiKeys: Array.isArray(keysRaw)
      ? keysRaw.map((k, i) => {
          const r = asRaw(k);
          const prefix = str(pick(r, "lookup_prefix", "lookupPrefix", "prefix", "masked", "key_masked"));
          const lastFour = str(pick(r, "last_four", "lastFour"));
          return {
            id: str(pick(r, "id", "public_id", "publicId")) ?? `key-${i}`,
            mode: str(pick(r, "mode")) ?? "live",
            type: str(pick(r, "key_type", "keyType", "type")) ?? "secret",
            label: str(pick(r, "label", "name")) ?? "API key",
            masked: prefix ? `${prefix}••••${lastFour ?? ""}` : lastFour ? `••••${lastFour}` : "••••",
            createdAt: str(pick(r, "created_at", "createdAt")) ?? "",
            lastUsedAt: str(pick(r, "last_used_at", "lastUsedAt")),
            revoked: Boolean(pick(r, "revoked_at", "revokedAt")) || r.active === false || r.revoked === true,
          };
        })
      : null,
    payoutAccount: payout
      ? {
          kind: str(pick(payout, "kind", "destination_kind", "destinationKind", "type")) ?? "mobile_money",
          account: str(pick(payout, "account", "account_number", "accountNumber", "destination_account")) ?? "",
          name: str(pick(payout, "name", "account_name", "accountName")) ?? "",
          network: str(pick(payout, "network", "destination_network")),
          bankCode: str(pick(payout, "bank_code", "bankCode", "destination_bank_code")),
          balanceMinor: minorStr(pick(payout, "balance_minor", "balanceMinor")),
        }
      : null,
    payments: Array.isArray(paysRaw)
      ? paysRaw.map((pmt, i) => {
          const r = asRaw(pmt);
          return {
            id: str(pick(r, "public_id", "publicId", "id", "reference")) ?? `payment-${i}`,
            amountMinor: minorStr(pick(r, "amount_minor", "amountMinor", "total_minor", "charged_minor")) ?? "0",
            currency: str(pick(r, "currency")) ?? "GHS",
            status: str(pick(r, "status")) ?? "",
            method: str(pick(r, "method", "payment_method", "paymentMethod")) ?? "",
            network: str(pick(r, "network")),
            provider: str(pick(r, "provider", "provider_key", "providerKey", "gateway")),
            createdAt: str(pick(r, "created_at", "createdAt")) ?? "",
          };
        })
      : null,
    readyMinor: minorStr(pick(balances, "ready_minor", "readyMinor", "ready_for_disbursement_minor") ?? pick(m, "ready_minor", "readyMinor")),
    pendingMinor: minorStr(pick(balances, "pending_minor", "pendingMinor") ?? pick(m, "pending_minor", "pendingMinor")),
  };
}

const fmtDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "date not recorded" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};
const fmtDateTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
};

function DetailSection({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="py-6 border-b border-[#DCE5DF] min-w-0">
      <h2 className="type-display text-[1.05rem] text-[#0C1210]">{title}</h2>
      {sub && <p className="text-[0.83rem] text-[#5B6B61] mt-0.5 leading-relaxed">{sub}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/**
 * Merchant detail — borderless full-page view. No frame, no
 * drawer, no blur: sections divided by hairlines, balanced two
 * columns on desktop, one true-mobile column at 360/320px.
 */
function MerchantDetail({
  merchant: rawMerchant, demo, busy, platformFeeBps, platformCustomerBps, canDecide, canSuspend, canFees,
  onBack, onApprove, onReason, onToggleMethod, onFeesSaved,
}: {
  merchant: Merchant;
  demo: boolean;
  busy: string | null;
  platformFeeBps: number;
  platformCustomerBps: number;
  canDecide: boolean;
  canSuspend: boolean;
  canFees: boolean;
  onBack: () => void;
  onApprove: (m: Merchant) => void;
  onReason: (m: Merchant, action: "reject" | "suspend" | "reinstate") => void;
  onToggleMethod: (m: Merchant, key: "momo" | "card" | "bank", next: boolean) => void;
  onFeesSaved: (msg: string) => void;
}) {
  const m = normalizeMerchant(rawMerchant);
  const [extra, setExtra] = useState<MerchantExtra | null>(null);
  const [extraState, setExtraState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [feePct, setFeePct] = useState("");
  const [feeBusy, setFeeBusy] = useState(false);
  const [feeError, setFeeError] = useState<string | null>(null);
  const [custPct, setCustPct] = useState("");
  const [custBusy, setCustBusy] = useState(false);
  const [custError, setCustError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [keyNote, setKeyNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setExtraState("loading");
    if (demo) {
      setExtra(normalizeExtra(demoMerchantDetail(m.publicId)));
      setExtraState("ready");
      return;
    }
    api<unknown>(`/admin/merchants/${m.publicId}`)
      .then((r) => { if (!cancelled) { setExtra(normalizeExtra(r)); setExtraState("ready"); } })
      .catch(() => { if (!cancelled) { setExtra(null); setExtraState("unavailable"); } });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.publicId, demo]);

  const effectiveFee = m.feeBpsOverride ?? platformFeeBps;
  useEffect(() => { setFeePct(String(effectiveFee / 100)); }, [effectiveFee]);
  const effectiveCustomerBps = m.customerFeeBpsOverride ?? platformCustomerBps;
  useEffect(() => { setCustPct(String(effectiveCustomerBps / 100)); }, [effectiveCustomerBps]);

  async function saveCustomerFee(clear: boolean) {
    const pct = Number(custPct);
    if (!clear && (custPct.trim() === "" || !Number.isFinite(pct) || pct < 0 || pct > 20)) {
      setCustError("Enter a percentage between 0 and 20.");
      return;
    }
    setCustBusy(true);
    setCustError(null);
    try {
      await api(`/admin/merchants/${m.publicId}/fees`, {
        method: "PATCH",
        body: JSON.stringify({ customer_fee_bps: clear ? null : Math.round(pct * 100) }),
      });
      onFeesSaved(clear
        ? `${m.legalName}: customer fee back on the platform default (${bpsToPct(platformCustomerBps)}).`
        : `${m.legalName}: customer fee ${bpsToPct(Math.round(pct * 100))} — future deposits only, merchant credited in full.`);
    } catch (e) {
      setCustError((e as Error).message);
    } finally {
      setCustBusy(false);
    }
  }

  const docPct = m.documentsUploaded > 0 ? (m.documentsApproved / m.documentsUploaded) * 100 : 0;
  const kyc = m.documentsUploaded === 0
    ? "No documents"
    : m.documentsApproved === m.documentsUploaded
      ? "Verified"
      : m.status === "pending_kyb" ? "Under review" : "Not verified";
  const methods = [
    { key: "momo" as const, label: "Mobile money", sub: "Paystack direct push", icon: <IconPhone size={17} />, on: m.methods.momo },
    { key: "card" as const, label: "Card", sub: "Paystack hosted checkout", icon: <IconCard size={17} />, on: m.methods.card },
    { key: "bank" as const, label: "Bank", sub: "Paystack hosted checkout", icon: <IconBank size={17} />, on: m.methods.bank },
  ];
  const canToggle = !demo && canSuspend;

  async function saveFee(clear: boolean) {
    const pct = Number(feePct);
    if (!clear && (feePct.trim() === "" || !Number.isFinite(pct) || pct < 0 || pct > 100)) {
      setFeeError("Enter a percentage between 0 and 100.");
      return;
    }
    setFeeBusy(true);
    setFeeError(null);
    try {
      await api(`/admin/merchants/${m.publicId}/fees`, {
        method: "PATCH",
        body: JSON.stringify({
          fee_bps: clear ? null : Math.round(pct * 100),
          reserve_bps: m.feeReserveBpsOverride,
        }),
      });
      onFeesSaved(clear
        ? `${m.legalName}: back on the platform commission (${bpsToPct(platformFeeBps)}).`
        : `${m.legalName}: custom commission ${bpsToPct(Math.round(pct * 100))} — future charges only.`);
    } catch (e) {
      setFeeError((e as Error).message);
    } finally {
      setFeeBusy(false);
    }
  }

  async function revokeKey(key: DetailKey) {
    setRevoking(key.id);
    setKeyNote(null);
    try {
      await api(`/admin/merchants/${m.publicId}/api-keys/${key.id}/revoke`, { method: "POST", body: JSON.stringify({}) });
      setExtra((prev) => prev ? { ...prev, apiKeys: prev.apiKeys?.map((k) => k.id === key.id ? { ...k, revoked: true } : k) ?? null } : prev);
      setKeyNote(`Key ${key.masked} revoked. It stops working immediately.`);
    } catch (e) {
      setKeyNote((e as Error).message);
    } finally {
      setRevoking(null);
    }
  }

  const money: Array<{ label: string; value: string; hint: string; strong?: boolean }> = [
    { label: "Owed to merchant", value: ghs(m.payableMinor), hint: "Payable balance on the ledger", strong: true },
    ...(extra?.readyMinor !== null && extra?.readyMinor !== undefined
      ? [{ label: "Available for payout", value: ghs(extra.readyMinor), hint: "Next-day eligible; admin authorizes each payout" }]
      : []),
    ...(extra?.pendingMinor !== null && extra?.pendingMinor !== undefined
      ? [{ label: "Pending, opens tomorrow", value: ghs(extra.pendingMinor), hint: "Today's collections open tomorrow" }]
      : []),
    { label: "Live charges", value: m.liveCharges.toLocaleString("en-GB"), hint: "All time, live mode" },
  ];

  return (
    <section aria-label={`${m.legalName} detail`} className="min-w-0">
      <button type="button" onClick={onBack} className="text-[0.88rem] font-semibold text-[#0A7C42] cursor-pointer">
        ← Back to merchants
      </button>

      {/* Header */}
      <div className="flex items-start gap-4 flex-wrap mt-5 pb-6 border-b border-[#DCE5DF]">
        <Avatar name={m.legalName} size={52} />
        <div className="min-w-0 flex-1 basis-[calc(100%-68px)] sm:basis-auto">
          <h1 className="type-display text-[1.55rem] sm:text-[1.8rem] leading-tight text-[#0C1210] break-words">{m.legalName}</h1>
          <p className="type-mono text-[0.75rem] text-[#7A8A80] break-all mt-1">{m.publicId}</p>
          <p className="text-[0.86rem] text-[#5B6B61] mt-2 leading-relaxed break-words">
            {m.tradingName && m.tradingName !== m.legalName ? `Trades as ${m.tradingName} · ` : ""}
            Joined {fmtDate(m.createdAt)}
            {extra?.email ? ` · ${extra.email}` : ""}
            {extra?.phone ? ` · ${extra.phone}` : ""}
          </p>
          {m.status === "suspended" && extra?.suspendedReason && (
            <p className="text-[0.85rem] text-[#8F1D14] mt-1.5">Suspended: {extra.suspendedReason}</p>
          )}
          {m.status === "kyb_rejected" && extra?.kybRejectReason && (
            <p className="text-[0.85rem] text-[#8F1D14] mt-1.5">KYB rejected: {extra.kybRejectReason}</p>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Pill tone={STATUS_TONE[m.status] ?? "neutral"} dot>{statusLabel(m.status) || "unknown"}</Pill>
          {demo && <DemoTag />}
        </div>
      </div>

      {extraState === "loading" && (
        <p className="text-[0.84rem] text-[#5B6B61] py-3 border-b border-[#DCE5DF]">Loading documents, keys and payments…</p>
      )}
      {extraState === "unavailable" && (
        <p className="text-[0.84rem] text-[#7A5510] py-3 border-b border-[#DCE5DF]">
          The full record did not load, so documents, keys, payout account and payments are not shown.
          The figures below are from the merchant list.
        </p>
      )}

      {/* Money summary */}
      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-6 py-6 border-b border-[#DCE5DF]">
        {money.map((x) => (
          <div key={x.label} className="min-w-0">
            <dt className="pm-label">{x.label}</dt>
            <dd className={`mt-1.5 whitespace-nowrap leading-none ${x.strong ? "pm-num text-[1.28rem] min-[400px]:text-[1.55rem] sm:text-[2rem] font-extrabold text-[#052E22]" : "pm-num text-[1.08rem] min-[400px]:text-[1.25rem] sm:text-[1.45rem] font-bold text-[#0C1210]"}`}>
              {x.value}
            </dd>
            <p className="text-[0.76rem] text-[#7A8A80] mt-1.5 leading-relaxed">{x.hint}</p>
          </div>
        ))}
      </dl>

      <div className="grid lg:grid-cols-[minmax(0,1fr)_340px] lg:gap-x-12 items-start">
        <div className="min-w-0">
          {/* Commission */}
          <DetailSection title="Commission" sub="What PrimeMarket Pay keeps. Changes apply to future charges only.">
            <div className="grid gap-3">
              <div className="flex items-baseline justify-between gap-4 flex-wrap">
                <p className="text-[0.9rem] text-[#33413A]">
                  Platform rate <span className="type-mono font-bold text-[#0C1210]">{bpsToPct(platformFeeBps)}</span>
                </p>
                <p className="text-[0.9rem] text-[#33413A]">
                  This merchant{" "}
                  <span className="type-mono font-bold text-[#0C1210]">{bpsToPct(effectiveFee)}</span>{" "}
                  <span className="text-[#7A8A80]">({m.feeBpsOverride === null ? "platform rate" : "custom rate"})</span>
                </p>
              </div>
              {canFees ? (
                <div className="flex items-end gap-2 flex-wrap">
                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Custom rate (%)</span>
                    <input
                      type="number" min="0" max="100" step="0.05" value={feePct}
                      onChange={(e) => setFeePct(e.target.value)}
                      className={`${inputCls} type-mono w-[130px]`}
                      aria-label="Custom commission percent"
                    />
                  </label>
                  <button type="button" onClick={() => void saveFee(false)} disabled={feeBusy} className={BTN_SOFT}>
                    {feeBusy ? "Saving…" : "Save mine"}
                  </button>
                  <button type="button" onClick={() => void saveFee(true)} disabled={feeBusy || m.feeBpsOverride === null} className={BTN_GHOST}>
                    Use platform
                  </button>
                </div>
              ) : (
                <p className="text-[0.83rem] text-[#7A8A80]">{demo ? "Demo preview — commission saves against the real backend." : "Your role cannot edit commission."}</p>
              )}
              {feeError && <p role="alert" className="text-[0.85rem] text-[#B42318]">{feeError}</p>}
              <p className="text-[0.8rem] text-[#7A8A80]">
                Rolling reserve {bpsToPct(m.feeReserveBpsOverride ?? DEFAULT_RESERVE_BPS)}
                {m.feeReserveBpsOverride === null ? " (platform default)" : " (custom)"} — withheld and credited back later, not revenue.
              </p>
              <div className="border-t border-[#E3EBE5] pt-4 grid gap-3">
                <div className="flex items-baseline justify-between gap-4 flex-wrap">
                  <p className="text-[0.9rem] text-[#33413A]">
                    Customer fee — platform default <span className="type-mono font-bold text-[#0C1210]">{bpsToPct(platformCustomerBps)}</span>
                  </p>
                  <p className="text-[0.9rem] text-[#33413A]">
                    This merchant{" "}
                    <span className="type-mono font-bold text-[#0C1210]">{bpsToPct(effectiveCustomerBps)}</span>{" "}
                    <span className="text-[#7A8A80]">({m.customerFeeBpsOverride === null ? "platform default" : "custom rate"})</span>
                  </p>
                </div>
                <p className="text-[0.8rem] text-[#7A8A80]">Added on top for the customer at deposit. No collection fee — this merchant is credited the full deposit amount.</p>
                {canFees ? (
                  <div className="flex items-end gap-2 flex-wrap">
                    <label className="grid gap-1.5 min-w-0">
                      <span className={labelCls}>Merchant customer fee (%)</span>
                      <input
                        type="number" min="0" max="20" step="0.05" value={custPct}
                        onChange={(e) => setCustPct(e.target.value)}
                        className={`${inputCls} type-mono w-[130px]`}
                        aria-label="Merchant customer fee percent"
                      />
                    </label>
                    <button type="button" onClick={() => void saveCustomerFee(false)} disabled={custBusy} className={BTN_SOFT}>
                      {custBusy ? "Saving…" : "Save mine"}
                    </button>
                    <button type="button" onClick={() => void saveCustomerFee(true)} disabled={custBusy || m.customerFeeBpsOverride === null} className={BTN_GHOST}>
                      Use platform
                    </button>
                  </div>
                ) : (
                  <p className="text-[0.83rem] text-[#7A8A80]">{demo ? "Demo preview — customer fee saves against the real backend." : "Your role cannot edit fees."}</p>
                )}
                {custError && <p role="alert" className="text-[0.85rem] text-[#B42318]">{custError}</p>}
              </div>
            </div>
          </DetailSection>

          {/* Payment methods */}
          <DetailSection title="Payment methods" sub="Paystack only. Merchant switch and platform routing must both be on.">
            <div className="grid sm:grid-cols-3 gap-x-8">
              {methods.map((x) => {
                const saving = busy === `${m.publicId}:${x.key}`;
                return (
                  <div key={x.key} className="flex items-center gap-3 py-3.5 border-b border-[#E3EBE5] last:border-b-0 sm:border-b-0">
                    <span className="text-[#052E22] shrink-0">{x.icon}</span>
                    <span className="flex-1 min-w-0">
                      <span className="block font-semibold text-[0.9rem] text-[#0C1210]">{x.label}</span>
                      <span className="block text-[0.75rem] text-[#7A8A80] leading-snug">{saving ? "Saving…" : x.on ? x.sub : "Off for this merchant"}</span>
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
          </DetailSection>

          {/* KYC / documents */}
          <DetailSection title="KYC & documents" sub={`Status: ${kyc}. ${m.documentsApproved}/${m.documentsUploaded} documents approved.`}>
            <ProgressBar value={docPct} tone={docPct >= 100 && m.documentsUploaded > 0 ? "#0A7C42" : "#E8A13A"} />
            {extra?.documents === null || extra === null ? (
              <p className="text-[0.85rem] text-[#5B6B61] mt-3">
                {m.documentsUploaded === 0
                  ? "No documents uploaded yet — not verified."
                  : "Document list is not included in this record; the counts above are the record."}
              </p>
            ) : extra.documents.length === 0 ? (
              <p className="text-[0.85rem] text-[#5B6B61] mt-3">No documents uploaded yet — not verified.</p>
            ) : (
              <ul className="mt-2">
                {extra.documents.map((d) => (
                  <li key={d.id} className="flex items-baseline gap-3 flex-wrap py-3 border-b border-[#E3EBE5] last:border-b-0">
                    <span className="font-medium text-[0.9rem] text-[#0C1210] capitalize">{d.type.replace(/_/g, " ")}</span>
                    <Pill tone={d.approved === true ? "mint" : d.approved === false ? "red" : "warn"} dot>
                      {d.approved === true ? "Approved" : d.approved === false ? "Rejected" : "Awaiting review"}
                    </Pill>
                    <span className="type-mono text-[0.72rem] text-[#7A8A80] ml-auto">
                      {d.uploadedAt ? `uploaded ${fmtDate(d.uploadedAt)}` : ""}
                      {d.reviewedAt ? ` · reviewed ${fmtDate(d.reviewedAt)}` : ""}
                    </span>
                    {d.rejectReason && <span className="w-full text-[0.83rem] text-[#8F1D14]">{d.rejectReason}</span>}
                  </li>
                ))}
              </ul>
            )}
          </DetailSection>

          {/* Payments */}
          <DetailSection title="Recent payments" sub="Newest first, as recorded.">
            {extra?.payments === null || extra === null ? (
              <p className="text-[0.85rem] text-[#5B6B61]">
                Payment history is not included in this record. Live charges so far: {m.liveCharges.toLocaleString("en-GB")}.
              </p>
            ) : extra.payments.length === 0 ? (
              <p className="text-[0.85rem] text-[#5B6B61]">No payments yet.</p>
            ) : (
              <ul>
                {extra.payments.slice(0, 10).map((pmt) => (
                  <li key={pmt.id} className="flex items-baseline gap-x-3 gap-y-1 flex-wrap py-3 border-b border-[#E3EBE5] last:border-b-0">
                    <span className="pm-num font-bold text-[0.98rem] text-[#0C1210]">{ghs(pmt.amountMinor)}</span>
                    <Pill tone={pmt.status === "succeeded" || pmt.status === "paid" ? "mint" : pmt.status === "failed" ? "red" : "neutral"} dot>
                      {statusLabel(pmt.status) || "unknown"}
                    </Pill>
                    <span className="text-[0.83rem] text-[#5B6B61]">
                      {[pmt.method.replace(/_/g, " "), pmt.network].filter(Boolean).join(" · ")}
                      {pmt.provider ? ` · ${pmt.provider}` : ""}
                    </span>
                    <span className="type-mono text-[0.72rem] text-[#7A8A80] ml-auto break-all text-right">
                      {pmt.id}{pmt.createdAt ? ` · ${fmtDateTime(pmt.createdAt)}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </DetailSection>
        </div>

        <div className="min-w-0">
          {/* Payout account */}
          <DetailSection title="Payout account" sub="Where Paystack transfers for this merchant go.">
            {extra?.payoutAccount ? (
              <dl className="grid gap-4">
                <Fact label={extra.payoutAccount.kind === "bank" ? "Bank account" : "MoMo account"} mono>
                  {extra.payoutAccount.account || "—"}
                  {extra.payoutAccount.network ? ` · ${extra.payoutAccount.network}` : ""}
                  {extra.payoutAccount.bankCode ? ` · bank ${extra.payoutAccount.bankCode}` : ""}
                </Fact>
                <Fact label="Account name">{extra.payoutAccount.name || "Not recorded"}</Fact>
                {extra.payoutAccount.balanceMinor !== null && (
                  <Fact label="Payout balance" mono>{ghs(extra.payoutAccount.balanceMinor)}</Fact>
                )}
              </dl>
            ) : (
              <p className="text-[0.85rem] text-[#5B6B61] leading-relaxed">
                {extraState === "ready"
                  ? "No payout destination is recorded for this merchant yet."
                  : "Payout destination is not included in this record."}
              </p>
            )}
          </DetailSection>

          {/* API keys */}
          <DetailSection title="API keys" sub="Masked. Revoking a key stops it immediately.">
            {extra?.apiKeys === null || extra === null ? (
              <p className="text-[0.85rem] text-[#5B6B61]">Key list is not included in this record.</p>
            ) : extra.apiKeys.length === 0 ? (
              <p className="text-[0.85rem] text-[#5B6B61]">No API keys issued yet.</p>
            ) : (
              <ul>
                {extra.apiKeys.map((k) => (
                  <li key={k.id} className="py-3 border-b border-[#E3EBE5] last:border-b-0">
                    <div className="flex items-baseline gap-2.5 flex-wrap">
                      <span className="font-medium text-[0.9rem] text-[#0C1210]">{k.label}</span>
                      <Pill tone={k.revoked ? "neutral" : k.mode === "live" ? "mint" : "warn"} dot>
                        {k.revoked ? "Revoked" : `${k.mode} ${k.type}`}
                      </Pill>
                      {!k.revoked && !demo && canSuspend && (
                        <button
                          type="button" onClick={() => void revokeKey(k)} disabled={revoking === k.id}
                          className="ml-auto text-[0.82rem] font-semibold text-[#B42318] cursor-pointer disabled:opacity-40"
                        >
                          {revoking === k.id ? "Revoking…" : "Revoke"}
                        </button>
                      )}
                    </div>
                    <p className="type-mono text-[0.74rem] text-[#7A8A80] mt-1 break-all">{k.masked}</p>
                    <p className="text-[0.76rem] text-[#7A8A80] mt-0.5">
                      {k.createdAt ? `Created ${fmtDate(k.createdAt)}` : ""}
                      {k.lastUsedAt ? ` · last used ${fmtDateTime(k.lastUsedAt)}` : " · never used"}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {keyNote && <p role="status" className="text-[0.84rem] text-[#33413A] mt-3 leading-relaxed">{keyNote}</p>}
          </DetailSection>

          {/* Actions */}
          <section className="py-6 min-w-0">
            <h2 className="type-display text-[1.05rem] text-[#0C1210]">Actions</h2>
            {demo ? (
              <p className="text-[0.85rem] text-[#7A5510] mt-3">Demo preview — actions are disabled until the backend answers.</p>
            ) : (
              <>
                <div className="flex gap-2 flex-wrap mt-4">
                  {m.status === "pending_kyb" && canDecide && (<>
                    <button type="button" onClick={() => onApprove(m)} disabled={busy === m.publicId} className={BTN_SOFT}><IconCheck size={14} /> Approve</button>
                    <button type="button" onClick={() => onReason(m, "reject")} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>Reject</button>
                  </>)}
                  {m.status === "active" && canSuspend && (
                    <button type="button" onClick={() => onReason(m, "suspend")} disabled={busy === m.publicId} className={BTN_DANGER_GHOST}>Suspend merchant</button>
                  )}
                  {m.status === "suspended" && canSuspend && (
                    <button type="button" onClick={() => onReason(m, "reinstate")} disabled={busy === m.publicId} className={BTN_SOFT}>Reinstate</button>
                  )}
                  {!canDecide && !canSuspend && (
                    <p className="text-[0.85rem] text-[#7A8A80]">Your role cannot change this merchant&apos;s status.</p>
                  )}
                </div>
                <p className="text-[0.8rem] text-[#7A8A80] mt-3 leading-relaxed">
                  Suspension is immediate: live keys stop working and open sessions are revoked.
                  Money already owed stays owed.
                </p>
              </>
            )}
          </section>
        </div>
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
    setFeePct(((m.feeBpsOverride ?? platformFeeBps) / 100).toString());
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
        {m.feeBpsOverride === null
          ? <>Currently on the platform default of <b className="text-[#0C1210]">{bpsToPct(platformFeeBps)}</b>.</>
          : <>Currently on a custom rate of <b className="text-[#0C1210]">{bpsToPct(m.feeBpsOverride)}</b>.</>}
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
