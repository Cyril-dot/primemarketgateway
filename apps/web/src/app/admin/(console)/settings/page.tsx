"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { demoSettings } from "@/components/admin/demo";
import {
  BTN_GHOST, BTN_PRIMARY, DemoBanner, DemoTag, ErrorState, IconAlert,
  IconBank, IconCard, IconCheck, IconPhone, IconRefresh, Notice, PageHeader,
  Pill, SectionCard, SkeletonRows, Toggle, classifyAdminError, hintCls,
  inputCls, labelCls,
} from "@/components/admin/ui";

interface YebeckView {
  configured: boolean;
  api_key_masked: string | null;
  callback_token_masked: string | null;
  webhook_url: string | null;
  updated_at: string | null;
  environment: string;
  ingress_token_env_set: boolean;
  ingress_token_matches_env: boolean | null;
  max_disbursement_minor: number;
  max_withdrawal_minor: number;
}

interface PlatformSettings {
  active_gateway?: string;
  withdrawals_enabled?: boolean;
  payouts_enabled?: boolean;
}

interface SweepWalletView {
  id: string;
  admin_user_id: string;
  admin_name: string;
  destination_kind: "mobile_money" | "bank";
  account_number: string;
  network: string | null;
  bank_code: string | null;
  account_name: string;
  created_at: string;
}

interface SweepSettingsView {
  threshold_minor: string;
  wallets: SweepWalletView[];
}

interface TestResult {
  ok: boolean;
  environment: string;
  status: number | null;
  message: string;
}

interface ReloadResult {
  ok: boolean;
  registered: boolean;
  source: string;
  error?: string;
  environment: string;
}

const SECTIONS = [
  { id: "routing", label: "Gateway routing" },
  { id: "credentials", label: "Yebeck credentials" },
  { id: "webhook", label: "Webhook URL" },
  { id: "connection", label: "Connection test" },
  { id: "fees", label: "Fees & commissions" },
  { id: "platform", label: "Platform toggles" },
  { id: "sweep", label: "Auto-sweep" },
];

/**
 * Platform settings (v7).
 *
 * Yebeck gateway credentials, the active gateway, payout limits,
 * the webhook URL, fees, platform toggles and auto-sweep.
 * Admin-only on the API (guard("*") on every endpoint here), so a
 * non-admin hitting this page gets a 401/403 from the backend and
 * sees the access message below instead of the form — same pattern
 * as the payouts page, no separate client-side auth scheme.
 *
 * Secrets are masked on read (•••• + last 4) and never round-trip:
 * an empty secret field on save means "keep the stored one", and
 * the API rejects a masked value outright, so the form never sends
 * the display value back. The show/hide toggle reveals only what
 * the operator just typed, never the stored secret.
 *
 * Honesty notes: routing is one active gateway today (Yebeck or
 * BluPay) for mobile-money collections — card and bank have no
 * routing endpoint yet and say so. Platform fee rates (inherited
 * 1% collection / 5% withdrawal, unconfirmed) have no save
 * endpoint yet either; the fields are editable for review but
 * saving is disabled and labelled, never faked. Merchant-level
 * commission IS wired, on the Merchants page.
 */
export default function SettingsPage() {
  const [view, setView] = useState<YebeckView | null>(null);
  const [activeGateway, setActiveGateway] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);

  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  // Payout limits, in GH₵ as typed (the API stores minor units).
  const [maxDisbursement, setMaxDisbursement] = useState("");
  const [maxWithdrawal, setMaxWithdrawal] = useState("");

  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  // Platform toggles — same /admin/settings PATCH the Payouts
  // page uses for withdrawals_enabled / payouts_enabled.
  const [wdEnabled, setWdEnabled] = useState<boolean | null>(null);
  const [poEnabled, setPoEnabled] = useState<boolean | null>(null);
  const [platformBusy, setPlatformBusy] = useState<string | null>(null);

  // Inherited fee rates, unconfirmed. Local edit state only —
  // there is no platform-fee save endpoint yet (see header).
  const [collectionFee, setCollectionFee] = useState("1");
  const [withdrawalFee, setWithdrawalFee] = useState("5");

  // Auto-sweep (owner order, 2026-11-27): the platform float out
  // of the gateway to an admin wallet at the threshold.
  const [sweep, setSweep] = useState<SweepSettingsView | null>(null);
  const [sweepThreshold, setSweepThreshold] = useState("");
  const [walletKind, setWalletKind] = useState<"mobile_money" | "bank">("mobile_money");
  const [walletAccount, setWalletAccount] = useState("");
  const [walletNetwork, setWalletNetwork] = useState<"MTN" | "TELECEL" | "AIRTELTIGO">("MTN");
  const [walletBankCode, setWalletBankCode] = useState("");
  const [walletName, setWalletName] = useState("");
  const [savingSweep, setSavingSweep] = useState(false);
  const [savingWallet, setSavingWallet] = useState(false);
  const [removingWallet, setRemovingWallet] = useState(false);

  const load = useCallback(() => {
    api<YebeckView>("/admin/settings/yebeck")
      .then((r) => {
        setView(r);
        setDemo(false);
        setLoadError(null);
        setApiKey("");
        setMaxDisbursement(String((r.max_disbursement_minor ?? 1000000) / 100));
        setMaxWithdrawal(String((r.max_withdrawal_minor ?? 1000000) / 100));
      })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        if (c.kind === "unreachable") {
          const d = demoSettings();
          setView(d.view);
          setActiveGateway(d.activeGateway);
          setWdEnabled(d.withdrawalsEnabled);
          setPoEnabled(d.payoutsEnabled);
          setSweep(d.sweep);
          setSweepThreshold(String(Number(d.sweep.threshold_minor) / 100));
          setMaxDisbursement(String(d.view.max_disbursement_minor / 100));
          setMaxWithdrawal(String(d.view.max_withdrawal_minor / 100));
          setDemo(true);
        } else {
          setView(null);
          setDemo(false);
        }
      });
    api<PlatformSettings>("/admin/settings")
      .then((r) => {
        setActiveGateway(r.active_gateway ?? "blupay");
        setWdEnabled(r.withdrawals_enabled !== false);
        setPoEnabled(r.payouts_enabled !== false);
      })
      .catch(() => {
        // Demo values (set above) survive; live failures leave
        // the toggles unknown rather than guessed.
        setActiveGateway((prev) => prev);
      });
    api<SweepSettingsView>("/admin/settings/sweep")
      .then((r) => {
        setSweep(r);
        setSweepThreshold(String(Number(r.threshold_minor ?? 500000) / 100));
      })
      .catch(() => {
        setSweep((prev) => prev);
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save() {
    setNote(null);
    setTestResult(null);
    if (!view?.configured && !apiKey) {
      setNote({ tone: "error", text: "First save needs the live API key." });
      return;
    }
    const disbursementMinor = maxDisbursement.trim() === "" ? undefined : Math.round(Number(maxDisbursement) * 100);
    const withdrawalMinor = maxWithdrawal.trim() === "" ? undefined : Math.round(Number(maxWithdrawal) * 100);
    for (const [label, v] of [["Max disbursement", disbursementMinor], ["Max withdrawal", withdrawalMinor]] as const) {
      if (v !== undefined && (!Number.isInteger(v) || v < 0)) {
        setNote({ tone: "error", text: `${label} must be a non-negative amount in GH₵.` });
        return;
      }
    }
    setSaving(true);
    try {
      const body: Record<string, string | number> = {};
      if (apiKey) body.api_key = apiKey;
      if (disbursementMinor !== undefined) body.max_disbursement_minor = disbursementMinor;
      if (withdrawalMinor !== undefined) body.max_withdrawal_minor = withdrawalMinor;
      const saved = await api<YebeckView>("/admin/settings/yebeck", {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setView(saved);
      setApiKey("");
      setMaxDisbursement(String((saved.max_disbursement_minor ?? 1000000) / 100));
      setMaxWithdrawal(String((saved.max_withdrawal_minor ?? 1000000) / 100));
      setNote({ tone: "ok", text: "Yebeck credentials saved. Applying them now…" });
      await reload();
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  async function reload() {
    setReloading(true);
    try {
      const r = await api<ReloadResult>("/admin/settings/yebeck/reload", { method: "POST" });
      setNote({
        tone: r.ok ? "ok" : "error",
        text: r.ok
          ? `Yebeck is live with the saved credentials (source: ${r.source}, ${r.environment}).`
          : `Reload did not register Yebeck${r.error ? `: ${r.error}` : "."}`,
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setReloading(false);
    }
  }

  async function testConnection() {
    setTestResult(null);
    setTesting(true);
    try {
      const r = await api<TestResult>("/admin/settings/yebeck/test", { method: "POST" });
      setTestResult(r);
    } catch (e) {
      setTestResult({ ok: false, environment: view?.environment ?? "test", status: null, message: (e as Error).message });
    } finally {
      setTesting(false);
    }
  }

  async function toggleGateway() {
    if (activeGateway === null || demo) return;
    const next = activeGateway === "yebeck" ? "blupay" : "yebeck";
    setToggling(true);
    try {
      await api("/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ active_gateway: next }),
      });
      setActiveGateway(next);
      setNote({
        tone: "ok",
        text: next === "yebeck"
          ? "Yebeck is now the active gateway — new collections and payouts go through Yebeck."
          : "Yebeck is off — collections are back on BluPay.",
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setToggling(false);
    }
  }

  async function togglePlatform(key: "withdrawals_enabled" | "payouts_enabled", next: boolean) {
    if (demo) return;
    setPlatformBusy(key);
    try {
      await api("/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ [key]: next }),
      });
      if (key === "withdrawals_enabled") setWdEnabled(next);
      else setPoEnabled(next);
      setNote({
        tone: "ok",
        text:
          key === "withdrawals_enabled"
            ? next
              ? "Withdrawals are open — merchants can request payouts again."
              : "Withdrawals paused — merchants can no longer request new payouts."
            : next
              ? "Payout sending is open — approved gateway payouts will go out again."
              : "Payout sending paused — approved gateway payouts will wait until it reopens.",
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setPlatformBusy(null);
    }
  }

  async function saveSweepThreshold() {
    setNote(null);
    const minor = Math.round(Number(sweepThreshold) * 100);
    if (!Number.isInteger(minor) || minor < 0) {
      setNote({ tone: "error", text: "Sweep threshold must be a non-negative amount in GH₵." });
      return;
    }
    setSavingSweep(true);
    try {
      const r = await api<{ threshold_minor: string }>("/admin/settings/sweep", {
        method: "PUT",
        body: JSON.stringify({ threshold_minor: minor }),
      });
      setSweep((prev) => (prev ? { ...prev, threshold_minor: r.threshold_minor } : prev));
      setNote({ tone: "ok", text: `Auto-sweep threshold set to GH₵${minor / 100}.` });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setSavingSweep(false);
    }
  }

  async function saveSweepWallet() {
    setNote(null);
    setSavingWallet(true);
    try {
      const r = await api<{ wallet: SweepWalletView }>("/admin/settings/sweep/wallet", {
        method: "POST",
        body: JSON.stringify({
          destination_kind: walletKind,
          account_number: walletAccount.trim(),
          network: walletKind === "mobile_money" ? walletNetwork : undefined,
          bank_code: walletKind === "bank" ? walletBankCode.trim() : undefined,
          account_name: walletName.trim() || undefined,
        }),
      });
      setSweep((prev) => {
        if (!prev) return prev;
        const rest = prev.wallets.filter((w) => w.admin_user_id !== r.wallet.admin_user_id);
        return { ...prev, wallets: [...rest, r.wallet] };
      });
      setWalletAccount("");
      setWalletBankCode("");
      setWalletName("");
      setNote({ tone: "ok", text: `Sweep wallet saved for ${r.wallet.admin_name} — ${r.wallet.account_name}.` });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setSavingWallet(false);
    }
  }

  async function removeSweepWallet() {
    setNote(null);
    setRemovingWallet(true);
    try {
      await api<{ deleted: boolean }>("/admin/settings/sweep/wallet", { method: "DELETE" });
      load();
      setNote({ tone: "ok", text: "Your sweep wallet was removed. Sweeps rotate over the wallets that remain." });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setRemovingWallet(false);
    }
  }

  async function copyWebhookUrl() {
    if (!view?.webhook_url) return;
    try {
      await navigator.clipboard.writeText(view.webhook_url);
    } catch {
      // Clipboard API unavailable (non-secure context): select the
      // text instead so the operator can copy it by hand.
      const el = document.getElementById("yebeck-webhook-url");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  const yebeckActive = activeGateway === "yebeck";
  const feesDirty = collectionFee !== "1" || withdrawalFee !== "5";

  return (
    <div className="grid gap-5 sm:gap-6">
      <PageHeader
        title="Settings"
        actions={
          <>
            {demo && <DemoTag />}
            <button type="button" onClick={load} className={BTN_GHOST}>
              <IconRefresh size={15} /> Refresh
            </button>
          </>
        }
      >
        Gateway routing, Yebeck credentials, payout limits, fees, platform toggles and auto-sweep.
      </PageHeader>

      {demo && loadError && <DemoBanner detail={loadError.message} onRetry={load} />}
      {note && <Notice tone={note.tone}>{note.text}</Notice>}

      {loadError && loadError.kind !== "unreachable" ? (
        <ErrorState
          title={loadError.kind === "auth" ? "Not signed in" : "Admins only"}
          body="Only admins can see settings. Sign in with an admin account."
          detail={loadError.message}
          signIn={loadError.kind === "auth"}
          onRetry={load}
        />
      ) : view === null ? (
        <SkeletonRows n={4} />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[200px_minmax(0,1fr)] gap-5 sm:gap-6 items-start">
          {/* Section sub-nav (desktop rail, phone chip row) */}
          <nav aria-label="Settings sections" className="lg:sticky lg:top-24">
            <div className="flex lg:grid gap-1.5 overflow-x-auto lg:overflow-visible pb-1 lg:pb-0 -mx-1 px-1">
              {SECTIONS.map((s) => (
                <a
                  key={s.id}
                  href={`#settings-${s.id}`}
                  className="whitespace-nowrap rounded-full lg:rounded-xl border border-[#DCE5DF] lg:border-transparent bg-white lg:bg-transparent px-3.5 py-2 text-[0.86rem] font-medium text-[#5B6B61] transition hover:border-[#0A7C42] hover:text-[#052E22] lg:hover:bg-[#EAF4EE]"
                >
                  {s.label}
                </a>
              ))}
            </div>
          </nav>

          <div className="grid grid-cols-[minmax(0,1fr)] gap-5 sm:gap-6 min-w-0">
            {/* ── Gateway routing ─────────────────────────────── */}
            <SectionCard
              id="settings-routing"
              title="Gateway routing"
              sub="One active gateway carries mobile-money collections and payouts. The selected gateway is the active one — it is never silently substituted."
              actions={
                <Pill tone={yebeckActive ? "mint" : "neutral"} dot>
                  {activeGateway === null ? "Unknown" : yebeckActive ? "Yebeck active" : "BluPay active"}
                </Pill>
              }
            >
              <div className="grid gap-2.5">
                <div className="flex items-center gap-3.5 rounded-2xl border border-[#0A7C42]/35 bg-[#EAF4EE]/60 px-4 py-3.5 flex-wrap">
                  <span className="grid place-items-center h-10 w-10 rounded-xl bg-[#052E22] text-[#6CE9A6] shrink-0">
                    <IconPhone size={19} />
                  </span>
                  <div className="flex-1 min-w-[min(100%,210px)]">
                    <p className="font-semibold text-[0.94rem] text-[#0C1210]">Mobile money</p>
                    <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed">
                      {yebeckActive
                        ? "New collections go through Yebeck (direct MoMo prompt on MTN, Telecel and AT). Payouts are automatic too — approved withdrawals are sent to the verified MoMo account."
                        : "Collections go through BluPay. Switch Yebeck on only after the credentials below are saved and the connection test passes."}
                    </p>
                    <p className="type-mono text-[0.72rem] text-[#7A8A80] mt-1">
                      Current active gateway: {activeGateway ?? "unknown"}
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="type-mono text-[0.64rem] uppercase tracking-[0.08em] text-[#5B6B61]">
                      Yebeck {yebeckActive ? "on" : "off"}
                    </span>
                    <Toggle
                      on={yebeckActive}
                      onClick={() => void toggleGateway()}
                      disabled={toggling || activeGateway === null || demo}
                      label={yebeckActive ? "Switch Yebeck off" : "Switch Yebeck on"}
                    />
                  </div>
                </div>

                {[
                  { label: "Card", icon: <IconCard size={19} /> },
                  { label: "Bank transfer", icon: <IconBank size={19} /> },
                ].map((m) => (
                  <div
                    key={m.label}
                    className="flex items-center gap-3.5 rounded-2xl border border-[#E3EBE5] bg-[#F8FAF8] px-4 py-3.5 flex-wrap"
                  >
                    <span className="grid place-items-center h-10 w-10 rounded-xl bg-white border border-[#E3EBE5] text-[#7A8A80] shrink-0">
                      {m.icon}
                    </span>
                    <div className="flex-1 min-w-[min(100%,210px)]">
                      <p className="font-semibold text-[0.94rem] text-[#33413A]">{m.label}</p>
                      <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed">
                        No routing endpoint yet — {m.label.toLowerCase()} charging is not enabled, so
                        there is nothing to route. This row goes live with the card/bank checkout endpoint.
                      </p>
                    </div>
                    <Pill tone="neutral">Not enabled</Pill>
                  </div>
                ))}
              </div>
            </SectionCard>

            {/* ── Credentials ─────────────────────────────────── */}
            <SectionCard
              id="settings-credentials"
              title="Yebeck credentials"
              sub="From Yebeck Settings — the live API key. Secrets are stored encrypted and shown masked — leave a secret empty to keep the stored one."
              actions={
                <span className="flex gap-2 flex-wrap">
                  <Pill tone={view.configured ? "mint" : "warn"} dot>
                    {view.configured ? "Configured" : "Not configured"}
                  </Pill>
                  {view.environment && <Pill tone="neutral">{view.environment}</Pill>}
                </span>
              }
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 min-w-0 sm:col-span-2">
                  <span className={labelCls}>API key</span>
                  <span className="flex gap-2">
                    <input
                      type={showApiKey ? "text" : "password"}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder={view.api_key_masked ?? "Paste the full API key"}
                      autoComplete="off"
                      disabled={demo}
                      className={`${inputCls} type-mono min-w-0 flex-1`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      disabled={demo}
                      className={`${BTN_GHOST} shrink-0`}
                    >
                      {showApiKey ? "Hide" : "Show"}
                    </button>
                  </span>
                  {view.api_key_masked && (
                    <span className="type-mono text-[0.72rem] text-[#7A8A80]">Stored: {view.api_key_masked}</span>
                  )}
                  <span className={hintCls}>
                    Show reveals only what you just typed — the stored secret is never sent back to this page.
                  </span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Max disbursement (GH₵)</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={maxDisbursement}
                    onChange={(e) => setMaxDisbursement(e.target.value)}
                    placeholder="10000"
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Largest single payout the gateway will send.</span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Max withdrawal (GH₵)</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={maxWithdrawal}
                    onChange={(e) => setMaxWithdrawal(e.target.value)}
                    placeholder="10000"
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Largest single merchant withdrawal request.</span>
                </label>
              </div>

              <div className="flex gap-2 flex-wrap mt-5">
                <button onClick={() => void save()} disabled={saving || demo} className={BTN_PRIMARY}>
                  {saving ? "Saving…" : "Save credentials"}
                </button>
                <button
                  onClick={() => void reload()}
                  disabled={reloading || !view.configured || demo}
                  className={BTN_GHOST}
                >
                  {reloading ? "Applying…" : "Apply saved credentials now"}
                </button>
              </div>
              <p className="text-[0.8rem] text-[#7A8A80] mt-3 max-w-[68ch] leading-relaxed">
                Saving applies the credentials automatically. “Apply saved credentials now” rebuilds
                the Yebeck adapter from the stored keys without a redeploy.
                {view.updated_at && <> Last saved {new Date(view.updated_at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.</>}
                {demo && <> Demo preview — saving is disabled.</>}
              </p>
            </SectionCard>

            {/* ── Webhook URL ─────────────────────────────────── */}
            <SectionCard
              id="settings-webhook"
              title="Webhook URL"
              sub="Paste exactly this URL into Yebeck Settings as the webhook / callback URL. It is shown before any save when the ingress token is set in the environment."
            >
              {view.webhook_url ? (
                <div className="flex items-center gap-2 min-w-0 flex-wrap sm:flex-nowrap">
                  <code
                    id="yebeck-webhook-url"
                    className="flex-1 min-w-0 type-mono text-[0.78rem] text-[#0C1210] bg-[#F8FAF8] border border-[#E3EBE5] rounded-xl px-3.5 py-3 break-all"
                  >
                    {view.webhook_url}
                  </code>
                  <button type="button" onClick={() => void copyWebhookUrl()} className={`${BTN_GHOST} shrink-0`}>
                    {copied ? <><IconCheck size={14} /> Copied</> : "Copy"}
                  </button>
                </div>
              ) : (
                <p className="text-[0.87rem] text-[#5B6B61]">
                  No webhook URL yet — set YEBECK_CALLBACK_TOKEN in the ingress env, or save the credentials first.
                </p>
              )}
              {view.configured && view.ingress_token_matches_env === false && (
                <p className="flex items-start gap-2 text-[0.86rem] leading-relaxed text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/55 rounded-2xl px-4 py-3 mt-3">
                  <IconAlert size={16} className="shrink-0 mt-[1px]" />
                  <span>
                    Warning: the stored callback token does not match the ingress environment.
                    Set YEBECK_CALLBACK_TOKEN in the ingress env and restart ingress, or
                    Yebeck callbacks will be rejected.
                  </span>
                </p>
              )}
            </SectionCard>

            {/* ── Connection test ─────────────────────────────── */}
            <SectionCard
              id="settings-connection"
              title="Connection test"
              sub="Checks the stored credentials against Yebeck (account balance). Nothing is charged."
            >
              <button
                onClick={() => void testConnection()}
                disabled={testing || !view.configured || demo}
                className={BTN_GHOST}
              >
                {testing ? "Testing…" : "Test connection"}
              </button>
              {demo && (
                <p className="text-[0.82rem] text-[#7A5510] mt-3">
                  Demo preview — the test runs against the real gateway once the backend answers.
                </p>
              )}
              {testResult && (
                <p
                  role="status"
                  className={`flex items-start gap-2 text-[0.87rem] leading-relaxed rounded-2xl px-4 py-3 border mt-4 ${
                    testResult.ok
                      ? "bg-[#EAF4EE] border-[#0A7C42]/35 text-[#14532D]"
                      : "bg-[#FDECEC] border-[#D92D20]/40 text-[#8F1D14]"
                  }`}
                >
                  {testResult.ok ? <IconCheck size={16} className="shrink-0 mt-[1px]" /> : <IconAlert size={16} className="shrink-0 mt-[1px]" />}
                  <span>
                    {testResult.ok ? "Passed" : "Failed"} — {testResult.message}
                    {testResult.environment ? ` (${testResult.environment})` : ""}
                    {testResult.status !== null ? ` [HTTP ${testResult.status}]` : ""}
                  </span>
                </p>
              )}
            </SectionCard>

            {/* ── Fees & commissions ──────────────────────────── */}
            <SectionCard
              id="settings-fees"
              title="Fees & commissions"
              sub="Inherited platform rates — unconfirmed. Confirm these before go-live; they are what the pricing page currently promises."
              actions={<Pill tone="warn">Unconfirmed</Pill>}
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Collection fee (%)</span>
                  <input
                    type="number" min="0" max="100" step="0.05"
                    value={collectionFee}
                    onChange={(e) => setCollectionFee(e.target.value)}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Taken from each successful collection (inherited 1%).</span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Withdrawal commission (%)</span>
                  <input
                    type="number" min="0" max="100" step="0.05"
                    value={withdrawalFee}
                    onChange={(e) => setWithdrawalFee(e.target.value)}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Kept from each merchant withdrawal (inherited 5%).</span>
                </label>
              </div>
              <div className="flex gap-2 flex-wrap items-center mt-5">
                <button type="button" disabled className="type-label inline-flex items-center justify-center gap-2 text-[0.86rem] px-5 py-2.5 rounded-full bg-[#E3EBE5] text-[#7A8A80] cursor-not-allowed whitespace-nowrap" aria-disabled="true">
                  Save fee rates
                </button>
                {feesDirty && (
                  <button
                    type="button"
                    className={BTN_GHOST}
                    onClick={() => { setCollectionFee("1"); setWithdrawalFee("5"); }}
                  >
                    Reset to inherited rates
                  </button>
                )}
              </div>
              <p className="flex items-start gap-2 text-[0.84rem] leading-relaxed text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/55 rounded-2xl px-4 py-3 mt-4">
                <IconAlert size={16} className="shrink-0 mt-[1px]" />
                <span>
                  Platform fee saving isn&apos;t wired to the backend yet, so this save stays disabled
                  rather than pretending. Per-merchant commission and reserve ARE wired — edit them
                  from{" "}
                  <Link href="/admin/merchants" className="font-semibold underline underline-offset-2">
                    Merchants
                  </Link>
                  .
                </span>
              </p>
            </SectionCard>

            {/* ── Platform toggles ────────────────────────────── */}
            <SectionCard
              id="settings-platform"
              title="Platform toggles"
              sub="The same two switches as the Payouts page, kept in sync through the same settings endpoint."
            >
              <div className="grid gap-2.5">
                <ToggleRow
                  title="Withdrawal requests"
                  on={wdEnabled}
                  busy={platformBusy === "withdrawals_enabled"}
                  disabled={demo}
                  onToggle={(next) => void togglePlatform("withdrawals_enabled", next)}
                  body="Merchants can request withdrawals and automated withdrawals queue. Pausing stops new requests; the existing queue is governed by payout sending."
                />
                <ToggleRow
                  title="Payout sending"
                  on={poEnabled}
                  busy={platformBusy === "payouts_enabled"}
                  disabled={demo}
                  onToggle={(next) => void togglePlatform("payouts_enabled", next)}
                  body="Approved gateway payouts go out on the sweep and instant dispatch. Pausing holds them safely — nothing is failed or lost."
                />
              </div>
              {demo && (
                <p className="text-[0.82rem] text-[#7A5510] mt-3">
                  Demo preview — toggles show sample states and cannot be flipped.
                </p>
              )}
            </SectionCard>

            {/* ── Auto-sweep ──────────────────────────────────── */}
            <SectionCard
              id="settings-sweep"
              title="Auto-sweep"
              sub="The gateway is not trusted to hold platform money: whenever the Yebeck balance reaches the threshold, the full balance is sent to an admin wallet automatically — no commission, no fee. When both admins have a wallet set, sweeps alternate between them, first-set first."
              actions={
                <Pill tone={sweep && sweep.wallets.length > 0 ? "mint" : "warn"} dot>
                  {sweep === null ? "Loading" : sweep.wallets.length > 0 ? "On" : "Off — no wallet set"}
                </Pill>
              }
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Sweep threshold (GH₵)</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={sweepThreshold}
                    onChange={(e) => setSweepThreshold(e.target.value)}
                    placeholder="5000"
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Sweep when the Yebeck balance reaches this amount.</span>
                </label>
              </div>
              <div className="flex gap-2 flex-wrap mt-4">
                <button
                  onClick={() => void saveSweepThreshold()}
                  disabled={savingSweep || sweep === null || demo}
                  className={BTN_PRIMARY}
                >
                  {savingSweep ? "Saving…" : "Save threshold"}
                </button>
                <Link href="/admin/sweep-log" className={BTN_GHOST}>
                  View sweep log
                </Link>
              </div>

              <div className="border-t border-[#E3EBE5] mt-6 pt-5">
                <h3 className="type-display text-[0.98rem] text-[#0C1210]">Your sweep wallet</h3>
                <p className="text-[0.83rem] text-[#5B6B61] mt-1 max-w-[62ch] leading-relaxed">
                  Where your share of the sweep goes. The account name is verified against Yebeck when you save —
                  a wallet that does not exist is refused.
                </p>
                <div className="grid gap-4 mt-4 sm:grid-cols-2">
                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Destination</span>
                    <select
                      value={walletKind}
                      onChange={(e) => setWalletKind(e.target.value as "mobile_money" | "bank")}
                      disabled={demo}
                      className={inputCls}
                    >
                      <option value="mobile_money">Mobile Money</option>
                      <option value="bank">Bank account</option>
                    </select>
                  </label>
                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>
                      {walletKind === "mobile_money" ? "MoMo number" : "Account number"}
                    </span>
                    <input
                      value={walletAccount}
                      onChange={(e) => setWalletAccount(e.target.value)}
                      placeholder={walletKind === "mobile_money" ? "024 000 0000" : "0123456789"}
                      autoComplete="off"
                      disabled={demo}
                      className={`${inputCls} type-mono`}
                    />
                  </label>
                  {walletKind === "mobile_money" ? (
                    <label className="grid gap-1.5 min-w-0">
                      <span className={labelCls}>Network</span>
                      <select
                        value={walletNetwork}
                        onChange={(e) => setWalletNetwork(e.target.value as "MTN" | "TELECEL" | "AIRTELTIGO")}
                        disabled={demo}
                        className={inputCls}
                      >
                        <option value="MTN">MTN</option>
                        <option value="TELECEL">Telecel</option>
                        <option value="AIRTELTIGO">AirtelTigo</option>
                      </select>
                    </label>
                  ) : (
                    <label className="grid gap-1.5 min-w-0">
                      <span className={labelCls}>Bank code</span>
                      <input
                        value={walletBankCode}
                        onChange={(e) => setWalletBankCode(e.target.value)}
                        placeholder="300301"
                        autoComplete="off"
                        disabled={demo}
                        className={`${inputCls} type-mono`}
                      />
                    </label>
                  )}
                  <label className="grid gap-1.5 min-w-0">
                    <span className={labelCls}>Account name (optional — verified on save)</span>
                    <input
                      value={walletName}
                      onChange={(e) => setWalletName(e.target.value)}
                      placeholder="As registered with the network"
                      autoComplete="off"
                      disabled={demo}
                      className={inputCls}
                    />
                  </label>
                </div>
                <div className="flex gap-2 flex-wrap mt-4">
                  <button
                    onClick={() => void saveSweepWallet()}
                    disabled={savingWallet || !walletAccount.trim() || demo}
                    className={BTN_PRIMARY}
                  >
                    {savingWallet ? "Saving…" : "Save my sweep wallet"}
                  </button>
                  <button
                    onClick={() => void removeSweepWallet()}
                    disabled={removingWallet || demo}
                    className="type-label inline-flex items-center justify-center gap-2 text-[0.86rem] px-5 py-2.5 rounded-full border border-[#D92D20]/40 bg-white text-[#B42318] transition hover:bg-[#FDECEC] active:scale-[0.98] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {removingWallet ? "Removing…" : "Remove my sweep wallet"}
                  </button>
                </div>
              </div>

              <div className="border-t border-[#E3EBE5] mt-6 pt-5">
                <h3 className="type-display text-[0.98rem] text-[#0C1210]">Configured wallets</h3>
                {sweep === null ? (
                  <p className="text-[0.86rem] text-[#5B6B61] mt-2">Loading</p>
                ) : sweep.wallets.length === 0 ? (
                  <p className="text-[0.86rem] text-[#5B6B61] mt-2">
                    No sweep wallet is set — the auto-sweep is off until an admin sets one.
                  </p>
                ) : (
                  <>
                    <p className="text-[0.82rem] text-[#5B6B61] mt-1">
                      Sweeps rotate in this order — first sweep to the first wallet, next to the next.
                    </p>
                    <ul className="grid gap-2 mt-3">
                      {sweep.wallets.map((w, i) => (
                        <li
                          key={w.id}
                          className="flex items-center gap-3 rounded-2xl border border-[#E3EBE5] bg-[#F8FAF8] px-3.5 py-3 flex-wrap"
                        >
                          <span className="grid place-items-center h-7 w-7 rounded-full bg-[#052E22] text-white type-mono text-[0.72rem] font-semibold shrink-0">
                            {i + 1}
                          </span>
                          <span className="text-[0.9rem] text-[#0C1210] font-semibold">{w.admin_name}</span>
                          <span className="type-mono text-[0.8rem] text-[#5B6B61] break-all">
                            {w.account_name} · {w.destination_kind === "mobile_money" ? `${w.network} ${w.account_number}` : `bank ${w.bank_code} · ${w.account_number}`}
                          </span>
                          {demo && <DemoTag />}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </SectionCard>
          </div>
        </div>
      )}
    </div>
  );
}

function ToggleRow({
  title, body, on, busy, disabled, onToggle,
}: {
  title: string;
  body: string;
  on: boolean | null;
  busy: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className={`flex items-start gap-3.5 rounded-2xl border px-4 py-3.5 flex-wrap ${on === false ? "border-[#D92D20]/40 bg-[#FDECEC]/50" : "border-[#E3EBE5] bg-white"}`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2.5 flex-wrap">
          <p className="font-semibold text-[0.94rem] text-[#0C1210]">{title}</p>
          {on !== null && (
            <Pill tone={on ? "mint" : "solidRed"} dot>{on ? "Open" : "Paused"}</Pill>
          )}
          {on === null && <Pill tone="neutral">Unknown</Pill>}
        </div>
        <p className="text-[0.82rem] text-[#5B6B61] mt-1 leading-relaxed max-w-[62ch]">{body}</p>
      </div>
      <Toggle
        on={on === true}
        onClick={() => { if (on !== null) onToggle(!on); }}
        disabled={busy || disabled || on === null}
        label={on ? `Pause ${title.toLowerCase()}` : `Reopen ${title.toLowerCase()}`}
        dangerWhenOff
      />
    </div>
  );
}
