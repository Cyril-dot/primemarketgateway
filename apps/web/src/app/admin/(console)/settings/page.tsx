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
  card_gateway?: string | null;
  bank_gateway?: string | null;
  withdrawals_enabled?: boolean;
  payouts_enabled?: boolean;
}

interface PaystackView {
  configured: boolean;
  secret_key_masked: string | null;
  public_key_masked: string | null;
  webhook_secret_masked: string | null;
  callback_token_masked: string | null;
  mode: "test" | "live" | null;
  momo_enabled: boolean;
  card_enabled: boolean;
  bank_enabled: boolean;
  payouts_enabled: boolean;
  webhook_url: string | null;
  updated_at: string | null;
  registered: boolean;
  ingress_token_env_set: boolean;
  ingress_token_matches_env: boolean | null;
}

interface PaystackTestResult {
  ok: boolean;
  status: number | null;
  message: string;
  balances?: Array<{ currency: string; balance_minor: number }>;
}

interface PayoutReadiness {
  merchant: { id: string; name: string; status: string };
  currency: string;
  mode: string;
  ready_minor: number;
  pending_minor: number;
  settled_minor: number;
  payout_account_minor: number;
  reserved_minor: number;
  reserve_minor: number;
  paystack_configured: boolean;
  paystack_payouts_enabled: boolean;
  paystack_balance_minor: number | null;
  paystack_message: string | null;
  open: boolean;
  reason: string | null;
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
  { id: "paystack", label: "Paystack gateway" },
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
 * routing endpoint yet and say so. Platform commission rates are
 * admin-set here (migration 044): collection, withdrawal, customer
 * fee and payout platform fee save to /admin/settings/commission
 * and apply to new transactions immediately; settled money keeps
 * its stamped fees. Merchant-level commission is wired separately,
 * on the Merchants page.
 */
export default function SettingsPage() {
  const [view, setView] = useState<YebeckView | null>(null);
  const [activeGateway, setActiveGateway] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);

  const [cardGateway, setCardGateway] = useState<string | null>(null);
  const [bankGateway, setBankGateway] = useState<string | null>(null);
  const [routingBusy, setRoutingBusy] = useState<string | null>(null);
  const [psView, setPsView] = useState<PaystackView | null>(null);
  const [psSecret, setPsSecret] = useState("");
  const [showPsSecret, setShowPsSecret] = useState(false);
  const [psPublic, setPsPublic] = useState("");
  const [psWebhookSecret, setPsWebhookSecret] = useState("");
  const [psToggles, setPsToggles] = useState({ momo_enabled: true, card_enabled: true, bank_enabled: true, payouts_enabled: true });
  const [psSaving, setPsSaving] = useState(false);
  const [psTesting, setPsTesting] = useState(false);
  const [psReloading, setPsReloading] = useState(false);
  const [psCopied, setPsCopied] = useState(false);
  const [psTestResult, setPsTestResult] = useState<PaystackTestResult | null>(null);
  const [payoutMerchantId, setPayoutMerchantId] = useState("");
  const [readiness, setReadiness] = useState<PayoutReadiness | null>(null);
  const [readinessBusy, setReadinessBusy] = useState(false);
  const [payoutAmount, setPayoutAmount] = useState("");
  const [payoutKind, setPayoutKind] = useState<"mobile_money" | "bank">("mobile_money");
  const [payoutAccount, setPayoutAccount] = useState("");
  const [payoutName, setPayoutName] = useState("");
  const [payoutNetwork, setPayoutNetwork] = useState("MTN");
  const [payoutBankCode, setPayoutBankCode] = useState("");
  const [payoutBusy, setPayoutBusy] = useState(false);
  const [payoutResult, setPayoutResult] = useState<{ ok: boolean; text: string } | null>(null);
  const payoutAmountMinor = Math.round(Number(payoutAmount || 0) * 100);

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

  // Admin-set commission rates (migration 044), in percent as
  // typed. Loaded from /admin/settings/commission; the snapshot
  // is the last saved values, for the dirty check and reset.
  const [collectionFee, setCollectionFee] = useState("1");
  const [withdrawalFee, setWithdrawalFee] = useState("5");
  const [customerFee, setCustomerFee] = useState("3");
  const [payoutPlatformFee, setPayoutPlatformFee] = useState("2");
  const [savedFees, setSavedFees] = useState({ collection: "1", withdrawal: "5", customer: "3", payoutPlatform: "2" });
  const [feesSaving, setFeesSaving] = useState(false);
  const [feesNote, setFeesNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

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
          setCardGateway(d.cardGateway);
          setBankGateway(d.bankGateway);
          setPsView(d.paystack);
          setPsToggles({
            momo_enabled: d.paystack.momo_enabled,
            card_enabled: d.paystack.card_enabled,
            bank_enabled: d.paystack.bank_enabled,
            payouts_enabled: d.paystack.payouts_enabled,
          });
          setPayoutMerchantId(d.paystackReadiness.merchant.id);
          setReadiness(d.paystackReadiness);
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
        setCardGateway(r.card_gateway ?? null);
        setBankGateway(r.bank_gateway ?? null);
        setWdEnabled(r.withdrawals_enabled !== false);
        setPoEnabled(r.payouts_enabled !== false);
      })
      .catch(() => {
        // Demo values (set above) survive; live failures leave
        // the toggles unknown rather than guessed.
        setActiveGateway((prev) => prev);
      });
    api<PaystackView>("/admin/settings/paystack")
      .then((r) => {
        setPsView(r);
        setPsToggles({
          momo_enabled: r.momo_enabled,
          card_enabled: r.card_enabled,
          bank_enabled: r.bank_enabled,
          payouts_enabled: r.payouts_enabled,
        });
      })
      .catch(() => {
        setPsView((prev) => prev);
      });
    api<{ collection_fee_percent: number; withdrawal_commission_percent: number; customer_fee_percent: number; payout_platform_fee_percent: number }>("/admin/settings/commission")
      .then((r) => {
        const fmt = (n: number) => String(Number(n.toFixed(2)));
        const loaded = {
          collection: fmt(r.collection_fee_percent),
          withdrawal: fmt(r.withdrawal_commission_percent),
          customer: fmt(r.customer_fee_percent),
          payoutPlatform: fmt(r.payout_platform_fee_percent),
        };
        setCollectionFee(loaded.collection);
        setWithdrawalFee(loaded.withdrawal);
        setCustomerFee(loaded.customer);
        setPayoutPlatformFee(loaded.payoutPlatform);
        setSavedFees(loaded);
      })
      .catch(() => {
        // Demo/default values survive; a live failure leaves the
        // last known rates on screen rather than guessed ones.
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

  async function setGatewayRouting(field: "active_gateway" | "card_gateway" | "bank_gateway", value: string | null) {
    if (demo) return;
    setRoutingBusy(field);
    try {
      await api("/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ [field]: value }),
      });
      if (field === "active_gateway") setActiveGateway(value);
      if (field === "card_gateway") setCardGateway(value);
      if (field === "bank_gateway") setBankGateway(value);
      const label = field === "active_gateway" ? "Mobile money + payouts" : field === "card_gateway" ? "Card" : "Bank";
      const name = value === null ? "Not enabled" : value === "paystack" ? "Paystack" : value === "yebeck" ? "Yebeck" : value === "mojopay" ? "MojoPay" : "BluPay";
      setNote({ tone: "ok", text: `${label} now routes via ${name}. Selected is active — never silently substituted.` });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setRoutingBusy(null);
    }
  }

  async function savePaystack() {
    setNote(null);
    setPsTestResult(null);
    if (!psView?.configured && !psSecret) {
      setNote({ tone: "error", text: "First save needs the Paystack secret key (sk_test_… or sk_live_…)." });
      return;
    }
    setPsSaving(true);
    try {
      const body: Record<string, string | boolean> = { ...psToggles };
      if (psSecret) body.secret_key = psSecret;
      if (psPublic) body.public_key = psPublic;
      if (psWebhookSecret) body.webhook_secret = psWebhookSecret;
      const saved = await api<PaystackView & { registration?: { registered: boolean; error?: string } }>(
        "/admin/settings/paystack",
        { method: "PUT", body: JSON.stringify(body) },
      );
      setPsView(saved);
      setPsSecret("");
      setPsPublic("");
      setPsWebhookSecret("");
      setNote({
        tone: saved.registration?.registered ? "ok" : "warn",
        text: saved.registration?.registered
          ? `Paystack keys saved and applied (${saved.mode ?? "test"} mode). Test the connection, then select Paystack in Gateway routing.`
          : `Paystack keys saved, but registration needs attention${saved.registration?.error ? `: ${saved.registration.error}` : "."}`,
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setPsSaving(false);
    }
  }

  async function testPaystack() {
    setPsTestResult(null);
    setPsTesting(true);
    try {
      const r = await api<PaystackTestResult>("/admin/settings/paystack/test", { method: "POST" });
      setPsTestResult(r);
    } catch (e) {
      setPsTestResult({ ok: false, status: null, message: (e as Error).message });
    } finally {
      setPsTesting(false);
    }
  }

  async function reloadPaystack() {
    setPsReloading(true);
    try {
      const r = await api<{ ok: boolean; source: string; mode: string | null; error?: string }>(
        "/admin/settings/paystack/reload",
        { method: "POST" },
      );
      setNote({
        tone: r.ok ? "ok" : "error",
        text: r.ok
          ? `Paystack is live with the saved keys (source: ${r.source}, ${r.mode ?? "test"} mode).`
          : `Reload did not register Paystack${r.error ? `: ${r.error}` : "."}`,
      });
      load();
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setPsReloading(false);
    }
  }

  async function copyPaystackWebhook() {
    if (!psView?.webhook_url) return;
    try {
      await navigator.clipboard.writeText(psView.webhook_url);
    } catch {
      const el = document.getElementById("paystack-webhook-url");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      return;
    }
    setPsCopied(true);
    setTimeout(() => setPsCopied(false), 2000);
  }

  async function checkReadiness() {
    if (!payoutMerchantId.trim() || demo) return;
    setReadinessBusy(true);
    setPayoutResult(null);
    try {
      const r = await api<PayoutReadiness>(
        `/admin/payouts/readiness?merchant_id=${encodeURIComponent(payoutMerchantId.trim())}`,
      );
      setReadiness(r);
    } catch (e) {
      setReadiness(null);
      setPayoutResult({ ok: false, text: (e as Error).message });
    } finally {
      setReadinessBusy(false);
    }
  }

  async function sendPaystackPayout() {
    if (!readiness?.open || demo) return;
    setPayoutBusy(true);
    setPayoutResult(null);
    try {
      const r = await api<{ id: string; status: string; message: string; readiness?: PayoutReadiness }>(
        "/admin/payouts/paystack",
        {
          method: "POST",
          headers: { "idempotency-key": `admin-ps-${Date.now()}` },
          body: JSON.stringify({
            merchant_id: payoutMerchantId.trim(),
            amount_minor: payoutAmountMinor,
            destination_kind: payoutKind,
            account: payoutAccount.trim(),
            account_name: payoutName.trim(),
            network: payoutKind === "mobile_money" ? payoutNetwork : undefined,
            bank_code: payoutKind === "bank" ? payoutBankCode.trim() : undefined,
          }),
        },
      );
      if (r.readiness) setReadiness(r.readiness);
      setPayoutResult({ ok: r.status !== "failed", text: `${r.message} (${r.id} · ${r.status})` });
    } catch (e) {
      setPayoutResult({ ok: false, text: (e as Error).message });
      void checkReadiness();
    } finally {
      setPayoutBusy(false);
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
  const feesDirty =
    collectionFee !== savedFees.collection ||
    withdrawalFee !== savedFees.withdrawal ||
    customerFee !== savedFees.customer ||
    payoutPlatformFee !== savedFees.payoutPlatform;

  async function saveFees() {
    if (demo) return;
    setFeesNote(null);
    const fields: Array<[string, string]> = [
      ["Collection fee", collectionFee],
      ["Withdrawal commission", withdrawalFee],
      ["Customer fee", customerFee],
      ["Payout platform fee", payoutPlatformFee],
    ];
    const bps: Record<string, number> = {};
    const keys = ["collection_fee_bps", "withdrawal_commission_bps", "customer_fee_bps", "payout_platform_fee_bps"];
    for (let i = 0; i < fields.length; i++) {
      const [label, raw] = fields[i];
      const percent = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(percent) || percent < 0 || percent > 20) {
        setFeesNote({ tone: "error", text: `${label} must be a percentage between 0 and 20.` });
        return;
      }
      if (Math.abs(percent * 100 - Math.round(percent * 100)) > 1e-9) {
        setFeesNote({ tone: "error", text: `${label} can have at most two decimals (e.g. 2.5).` });
        return;
      }
      bps[keys[i]] = Math.round(percent * 100);
    }
    setFeesSaving(true);
    try {
      const saved = await api<{ collection_fee_percent: number; withdrawal_commission_percent: number; customer_fee_percent: number; payout_platform_fee_percent: number }>(
        "/admin/settings/commission",
        { method: "PUT", body: JSON.stringify(bps) },
      );
      const fmt = (n: number) => String(Number(n.toFixed(2)));
      const loaded = {
        collection: fmt(saved.collection_fee_percent),
        withdrawal: fmt(saved.withdrawal_commission_percent),
        customer: fmt(saved.customer_fee_percent),
        payoutPlatform: fmt(saved.payout_platform_fee_percent),
      };
      setCollectionFee(loaded.collection);
      setWithdrawalFee(loaded.withdrawal);
      setCustomerFee(loaded.customer);
      setPayoutPlatformFee(loaded.payoutPlatform);
      setSavedFees(loaded);
      setFeesNote({ tone: "ok", text: "Commission rates saved. They apply to new transactions immediately; settled money is unchanged." });
    } catch (e) {
      setFeesNote({ tone: "error", text: (e as Error).message });
    } finally {
      setFeesSaving(false);
    }
  }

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
        Gateway routing, Paystack + Yebeck credentials, payout limits, fees, platform toggles and auto-sweep.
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
              sub="Select the gateway per method. Selected is active — never silently substituted. No usable keys means the method is disabled with a plain message."
              actions={
                <Pill tone="mint" dot>
                  {activeGateway === null ? "Unknown" : `${activeGateway === "paystack" ? "Paystack" : activeGateway === "yebeck" ? "Yebeck" : activeGateway === "mojopay" ? "MojoPay" : "BluPay"} active`}
                </Pill>
              }
            >
              <div className="grid gap-2.5">
                {([
                  {
                    field: "active_gateway" as const,
                    label: "Mobile money + payouts",
                    sub: activeGateway === "paystack"
                      ? "Direct MoMo push via Paystack; payouts by Paystack transfer."
                      : activeGateway === "yebeck"
                        ? "Direct MoMo prompt via Yebeck; payouts automatic."
                        : "Collections and payouts ride the selected gateway.",
                    icon: <IconPhone size={19} />,
                    value: activeGateway ?? "blupay",
                    options: [
                      ["blupay", "BluPay"],
                      ["mojopay", "MojoPay"],
                      ["yebeck", "Yebeck"],
                      ["paystack", "Paystack"],
                    ] as Array<[string, string]>,
                  },
                  {
                    field: "card_gateway" as const,
                    label: "Card",
                    sub: cardGateway === "paystack"
                      ? "Hosted Paystack checkout, card channel."
                      : "Not enabled — select Paystack to turn card charging on.",
                    icon: <IconCard size={19} />,
                    value: cardGateway ?? "",
                    options: [["", "Not enabled"], ["paystack", "Paystack"]] as Array<[string, string]>,
                  },
                  {
                    field: "bank_gateway" as const,
                    label: "Bank transfer",
                    sub: bankGateway === "paystack"
                      ? "Hosted Paystack checkout, bank transfer channel."
                      : "Not enabled — select Paystack to turn bank charging on.",
                    icon: <IconBank size={19} />,
                    value: bankGateway ?? "",
                    options: [["", "Not enabled"], ["paystack", "Paystack"]] as Array<[string, string]>,
                  },
                ]).map((row) => (
                  <div key={row.field} className="flex items-center gap-3.5 rounded-2xl border border-[#0A7C42]/35 bg-[#EAF4EE]/60 px-4 py-3.5 flex-wrap">
                    <span className="grid place-items-center h-10 w-10 rounded-xl bg-[#052E22] text-[#6CE9A6] shrink-0">
                      {row.icon}
                    </span>
                    <div className="flex-1 min-w-[min(100%,200px)]">
                      <p className="font-semibold text-[0.94rem] text-[#0C1210]">{row.label}</p>
                      <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed">{row.sub}</p>
                    </div>
                    <select
                      aria-label={`${row.label} gateway`}
                      value={row.value}
                      disabled={demo || routingBusy === row.field}
                      onChange={(e) => void setGatewayRouting(row.field, e.target.value === "" ? null : e.target.value)}
                      className="shrink-0 rounded-full border border-[#0A7C42]/40 bg-white px-3.5 py-2 text-[0.87rem] font-semibold text-[#052E22] outline-none focus:border-[#0A7C42]"
                    >
                      {row.options.map(([value, label]) => (
                        <option key={value || "none"} value={value}>{label}</option>
                      ))}
                    </select>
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
                <span className="flex w-full min-w-0 max-w-full gap-2 flex-wrap">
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

            {/* ── Paystack gateway ────────────────────────────── */}
            <SectionCard
              id="settings-paystack"
              title="Paystack gateway"
              sub="Direct MoMo push, card + bank hosted checkout, transfer payouts. Keys from Paystack dashboard → Settings → API Keys & Webhooks — test keys first."
              actions={
                <span className="flex gap-2 flex-wrap">
                  <Pill tone={psView?.configured ? "mint" : "warn"} dot>
                    {psView?.configured ? "Configured" : "Not configured"}
                  </Pill>
                  {psView?.mode && <Pill tone={psView.mode === "live" ? "mint" : "neutral"}>{psView.mode} mode</Pill>}
                  {psView?.registered && <Pill tone="mint">Registered</Pill>}
                </span>
              }
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Secret key</span>
                  <span className="flex gap-2">
                    <input
                      type={showPsSecret ? "text" : "password"}
                      value={psSecret}
                      onChange={(e) => setPsSecret(e.target.value)}
                      placeholder={psView?.secret_key_masked ?? "sk_test_…"}
                      autoComplete="off"
                      disabled={demo}
                      className={`${inputCls} type-mono min-w-0 flex-1`}
                    />
                    <button type="button" onClick={() => setShowPsSecret((v) => !v)} disabled={demo} className={`${BTN_GHOST} shrink-0`}>
                      {showPsSecret ? "Hide" : "Show"}
                    </button>
                  </span>
                  {psView?.secret_key_masked && (
                    <span className="type-mono text-[0.72rem] text-[#7A8A80]">Stored: {psView.secret_key_masked} — empty keeps it</span>
                  )}
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Public key</span>
                  <input
                    type="text"
                    value={psPublic}
                    onChange={(e) => setPsPublic(e.target.value)}
                    placeholder={psView?.public_key_masked ?? "pk_test_…"}
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  {psView?.public_key_masked && (
                    <span className="type-mono text-[0.72rem] text-[#7A8A80]">Stored: {psView.public_key_masked} — empty keeps it</span>
                  )}
                </label>
                <label className="grid gap-1.5 min-w-0 sm:col-span-2">
                  <span className={labelCls}>Webhook signing secret (optional)</span>
                  <input
                    type="password"
                    value={psWebhookSecret}
                    onChange={(e) => setPsWebhookSecret(e.target.value)}
                    placeholder={psView?.webhook_secret_masked ?? "whsec_… — only if you generated one in Paystack"}
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                </label>
              </div>

              <div className="grid gap-2.5 mt-5">
                {([
                  ["momo_enabled", "MoMo direct push", "Prompt straight to the customer's phone (MTN, Telecel, AT)."],
                  ["card_enabled", "Card checkout", "Hosted Paystack page, card channel only."],
                  ["bank_enabled", "Bank checkout", "Hosted Paystack page, bank transfer channel."],
                  ["payouts_enabled", "Payouts (transfers)", "Disbursements to merchant MoMo / bank via Paystack transfer."],
                ] as const).map(([key, label, sub]) => (
                  <div key={key} className="flex items-center gap-3.5 rounded-2xl border border-[#E3EBE5] bg-[#F8FAF8] px-4 py-3">
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold text-[0.92rem] text-[#0C1210]">{label}</p>
                      <p className="text-[0.8rem] text-[#5B6B61]">{sub}</p>
                    </div>
                    <Toggle
                      on={psToggles[key]}
                      onClick={() => setPsToggles((prev) => ({ ...prev, [key]: !prev[key] }))}
                      disabled={demo}
                      label={`${label} ${psToggles[key] ? "on" : "off"}`}
                    />
                  </div>
                ))}
              </div>

              <div className="flex gap-2 flex-wrap mt-5">
                <button onClick={() => void savePaystack()} disabled={psSaving || demo} className={BTN_PRIMARY}>
                  {psSaving ? "Saving…" : "Save Paystack keys"}
                </button>
                <button onClick={() => void testPaystack()} disabled={psTesting || !psView?.configured || demo} className={BTN_GHOST}>
                  {psTesting ? "Testing…" : "Test connection"}
                </button>
                <button onClick={() => void reloadPaystack()} disabled={psReloading || !psView?.configured || demo} className={BTN_GHOST}>
                  {psReloading ? "Applying…" : "Apply saved keys now"}
                </button>
              </div>
              {psTestResult && (
                <p
                  role="status"
                  className={`flex items-start gap-2 text-[0.87rem] leading-relaxed rounded-2xl px-4 py-3 border mt-4 ${
                    psTestResult.ok
                      ? "bg-[#EAF4EE] border-[#0A7C42]/35 text-[#14532D]"
                      : "bg-[#FDECEC] border-[#D92D20]/40 text-[#8F1D14]"
                  }`}
                >
                  {psTestResult.ok ? <IconCheck size={16} className="shrink-0 mt-[1px]" /> : <IconAlert size={16} className="shrink-0 mt-[1px]" />}
                  <span>
                    {psTestResult.ok ? "Passed" : "Failed"} — Paystack says: “{psTestResult.message}”
                    {psTestResult.balances?.map((b) => (
                      <span key={b.currency} className="block type-mono text-[0.78rem] mt-1">
                        {b.currency} balance: GH₵{(b.balance_minor / 100).toLocaleString("en-GH", { minimumFractionDigits: 2 })}
                      </span>
                    ))}
                  </span>
                </p>
              )}

              <div className="mt-5 rounded-2xl border border-[#052E22]/15 bg-[#052E22] text-white px-4 py-4 sm:px-5">
                <p className="font-semibold text-[0.94rem]">Webhook URL — paste into Paystack</p>
                <p className="text-[0.82rem] text-white/70 leading-relaxed mt-1">
                  Paystack dashboard → Settings → API Keys &amp; Webhooks → Webhook URL. Save there, then
                  send a test payment — charge.success settles here after a verify re-query.
                </p>
                {psView?.webhook_url ? (
                  <div className="flex items-center gap-2 min-w-0 flex-wrap sm:flex-nowrap mt-3">
                    <code id="paystack-webhook-url" className="flex-1 min-w-0 type-mono text-[0.76rem] bg-white/10 border border-white/15 rounded-xl px-3.5 py-3 break-all">
                      {psView.webhook_url}
                    </code>
                    <button type="button" onClick={() => void copyPaystackWebhook()} className="shrink-0 rounded-full bg-[#D92D20] hover:bg-[#B42318] text-white text-[0.85rem] font-semibold px-4 py-2.5 transition">
                      {psCopied ? "Copied" : "Copy"}
                    </button>
                  </div>
                ) : (
                  <p className="text-[0.85rem] text-white/80 mt-3">
                    No webhook URL yet — save the keys first (a callback token is generated), or set PAYSTACK_CALLBACK_TOKEN in the ingress env.
                  </p>
                )}
                {psView?.configured && psView.ingress_token_matches_env === false && (
                  <p className="text-[0.82rem] leading-relaxed text-[#FBD9A0] mt-3">
                    Warning: the stored callback token does not match the ingress environment. Set
                    PAYSTACK_CALLBACK_TOKEN in the ingress env to the stored token and restart ingress,
                    or Paystack callbacks will be rejected.
                  </p>
                )}
                <ol className="grid gap-1.5 mt-4 text-[0.84rem] text-white/85 leading-relaxed list-none">
                  <li><span className="type-mono text-[#6CE9A6]">1</span> Paste test secret + public keys above, save.</li>
                  <li><span className="type-mono text-[#6CE9A6]">2</span> Test connection — Paystack balance answers.</li>
                  <li><span className="type-mono text-[#6CE9A6]">3</span> Paste the webhook URL into Paystack, save there.</li>
                  <li><span className="type-mono text-[#6CE9A6]">4</span> Select Paystack per method in Gateway routing.</li>
                  <li><span className="type-mono text-[#6CE9A6]">5</span> Small test payment + payout, then swap to live keys.</li>
                </ol>
                <p className="text-[0.8rem] text-white/60 leading-relaxed mt-3">
                  Payout OTP: if Paystack transfer approvals are on (Dashboard → Developers → Transfer
                  approvals → “Confirm transfers before sending”), each transfer waits for the business OTP
                  and expires after 30 minutes. Turn it off for automatic payouts, or finalize with the OTP.
                </p>
              </div>

              {/* Admin payout — opens only when money is ready */}
              <div className="mt-5 rounded-2xl border border-[#0A7C42]/35 bg-[#EAF4EE]/50 px-4 py-4 sm:px-5">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <p className="font-semibold text-[0.96rem] text-[#052E22]">Pay out via Paystack</p>
                    <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed mt-0.5">
                      Opens only when the money is ready for disbursement. Pending collections never pay out.
                    </p>
                  </div>
                  <Pill tone={readiness?.open ? "mint" : "warn"} dot>
                    {readiness ? (readiness.open ? "Open — ready" : "Closed — not ready") : "Check a merchant"}
                  </Pill>
                </div>
                <div className="flex gap-2 flex-wrap mt-4">
                  <input
                    type="text"
                    value={payoutMerchantId}
                    onChange={(e) => setPayoutMerchantId(e.target.value)}
                    placeholder="Merchant ID (mch_…)"
                    autoComplete="off"
                    disabled={demo}
                    className={`${inputCls} type-mono flex-1 min-w-[min(100%,220px)]`}
                  />
                  <button type="button" onClick={() => void checkReadiness()} disabled={readinessBusy || demo || !payoutMerchantId.trim()} className={BTN_GHOST}>
                    {readinessBusy ? "Checking…" : "Check readiness"}
                  </button>
                </div>
                {readiness && (
                  <>
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 mt-4">
                      {[
                        ["Ready to pay out", readiness.ready_minor, "text-[#0A7C42]"],
                        ["Pending settlement", readiness.pending_minor, "text-[#7A5510]"],
                        ["Settled, not moved", readiness.settled_minor, "text-[#33413A]"],
                        ["Paystack balance", readiness.paystack_balance_minor ?? 0, "text-[#33413A]"],
                      ].map(([label, minor, tone]) => (
                        <div key={label as string} className="rounded-2xl bg-white border border-[#DCE5DF] px-3 py-3 min-w-0 sm:px-3.5">
                          <p className="text-[0.64rem] uppercase tracking-[0.05em] text-[#7A8A80] font-semibold leading-snug">{label}</p>
                          <p className={`type-mono font-bold text-[0.86rem] min-[380px]:text-[0.95rem] sm:text-[1.02rem] mt-1 whitespace-nowrap ${tone}`}>
                            GH₵{(Number(minor) / 100).toLocaleString("en-GH", { minimumFractionDigits: 2 })}
                          </p>
                        </div>
                      ))}
                    </div>
                    <p className="text-[0.82rem] text-[#5B6B61] mt-2.5">
                      {readiness.merchant.name} · {readiness.mode} mode
                      {readiness.reason ? ` — ${readiness.reason}` : " — payout is open."}
                    </p>
                    <div className="grid gap-3 sm:grid-cols-2 mt-4">
                      <label className="grid gap-1.5 min-w-0">
                        <span className={labelCls}>Amount (GH₵)</span>
                        <input type="number" min="0" step="0.01" value={payoutAmount} onChange={(e) => setPayoutAmount(e.target.value)} placeholder="0.00" disabled={demo} className={`${inputCls} type-mono`} />
                      </label>
                      <label className="grid gap-1.5 min-w-0">
                        <span className={labelCls}>Destination</span>
                        <select value={payoutKind} onChange={(e) => setPayoutKind(e.target.value as "mobile_money" | "bank")} disabled={demo} className={inputCls}>
                          <option value="mobile_money">MoMo</option>
                          <option value="bank">Bank</option>
                        </select>
                      </label>
                      <label className="grid gap-1.5 min-w-0">
                        <span className={labelCls}>{payoutKind === "bank" ? "Account number" : "MoMo number"}</span>
                        <input type="text" value={payoutAccount} onChange={(e) => setPayoutAccount(e.target.value)} placeholder={payoutKind === "bank" ? "0123456789" : "055 000 0000"} autoComplete="off" disabled={demo} className={`${inputCls} type-mono`} />
                      </label>
                      <label className="grid gap-1.5 min-w-0">
                        <span className={labelCls}>Account name</span>
                        <input type="text" value={payoutName} onChange={(e) => setPayoutName(e.target.value)} placeholder="Full name on the account" autoComplete="off" disabled={demo} className={inputCls} />
                      </label>
                      {payoutKind === "mobile_money" ? (
                        <label className="grid gap-1.5 min-w-0">
                          <span className={labelCls}>Network</span>
                          <select value={payoutNetwork} onChange={(e) => setPayoutNetwork(e.target.value)} disabled={demo} className={inputCls}>
                            <option value="MTN">MTN</option>
                            <option value="TELECEL">Telecel</option>
                            <option value="AIRTELTIGO">AirtelTigo</option>
                          </select>
                        </label>
                      ) : (
                        <label className="grid gap-1.5 min-w-0">
                          <span className={labelCls}>Bank code</span>
                          <input type="text" value={payoutBankCode} onChange={(e) => setPayoutBankCode(e.target.value)} placeholder="Paystack Ghana bank code" autoComplete="off" disabled={demo} className={`${inputCls} type-mono`} />
                        </label>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void sendPaystackPayout()}
                      disabled={payoutBusy || demo || !readiness.open || payoutAmountMinor <= 0 || payoutAmountMinor > readiness.ready_minor}
                      className={`${BTN_PRIMARY} mt-4`}
                    >
                      {payoutBusy
                        ? "Sending…"
                        : !readiness.open
                          ? "Payout closed — money not ready"
                          : payoutAmountMinor > readiness.ready_minor
                            ? `Above ready amount (GH₵${(readiness.ready_minor / 100).toLocaleString("en-GH", { minimumFractionDigits: 2 })})`
                            : "Send payout via Paystack"}
                    </button>
                    {payoutResult && (
                      <p role="status" className={`text-[0.87rem] leading-relaxed rounded-2xl px-4 py-3 border mt-4 ${payoutResult.ok ? "bg-[#EAF4EE] border-[#0A7C42]/35 text-[#14532D]" : "bg-[#FDECEC] border-[#D92D20]/40 text-[#8F1D14]"}`}>
                        {payoutResult.text}
                      </p>
                    )}
                  </>
                )}
              </div>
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
              sub="Set by you. A change applies to new transactions immediately; settled money keeps the fees it was stamped with."
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Collection fee (%)</span>
                  <input
                    type="number" min="0" max="20" step="0.05"
                    value={collectionFee}
                    onChange={(e) => setCollectionFee(e.target.value)}
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Deducted from the merchant when a payment settles.</span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Withdrawal commission (%)</span>
                  <input
                    type="number" min="0" max="20" step="0.05"
                    value={withdrawalFee}
                    onChange={(e) => setWithdrawalFee(e.target.value)}
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Kept when a merchant moves money to their payout account. A per-merchant rate set on Merchants still wins.</span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Customer fee (%)</span>
                  <input
                    type="number" min="0" max="20" step="0.05"
                    value={customerFee}
                    onChange={(e) => setCustomerFee(e.target.value)}
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Added on top for the customer to pay when a payment is created.</span>
                </label>
                <label className="grid gap-1.5 min-w-0">
                  <span className={labelCls}>Payout platform fee (%)</span>
                  <input
                    type="number" min="0" max="20" step="0.05"
                    value={payoutPlatformFee}
                    onChange={(e) => setPayoutPlatformFee(e.target.value)}
                    disabled={demo}
                    className={`${inputCls} type-mono`}
                  />
                  <span className={hintCls}>Extra platform cut stacked on automatic payouts, on top of the withdrawal commission.</span>
                </label>
              </div>
              <div className="flex gap-2 flex-wrap items-center mt-5">
                <button
                  type="button"
                  onClick={() => void saveFees()}
                  disabled={demo || feesSaving || !feesDirty}
                  className={BTN_PRIMARY}
                >
                  {feesSaving ? "Saving…" : "Save fee rates"}
                </button>
                {feesDirty && (
                  <button
                    type="button"
                    className={BTN_GHOST}
                    onClick={() => {
                      setCollectionFee(savedFees.collection);
                      setWithdrawalFee(savedFees.withdrawal);
                      setCustomerFee(savedFees.customer);
                      setPayoutPlatformFee(savedFees.payoutPlatform);
                      setFeesNote(null);
                    }}
                  >
                    Reset to saved rates
                  </button>
                )}
              </div>
              {feesNote && (
                <p
                  role="status"
                  className={`flex items-start gap-2 text-[0.87rem] leading-relaxed rounded-2xl px-4 py-3 border mt-4 ${
                    feesNote.tone === "ok"
                      ? "bg-[#EAF4EE] border-[#0A7C42]/35 text-[#14532D]"
                      : "bg-[#FDECEC] border-[#D92D20]/40 text-[#8F1D14]"
                  }`}
                >
                  {feesNote.tone === "ok" ? <IconCheck size={16} className="shrink-0 mt-[1px]" /> : <IconAlert size={16} className="shrink-0 mt-[1px]" />}
                  <span>{feesNote.text}</span>
                </p>
              )}
              <p className="text-[0.84rem] leading-relaxed text-[#5B6B61] mt-4">
                Each rate can be 0–20%. Per-merchant commission is separate — edit it from{" "}
                <Link href="/admin/merchants" className="font-semibold underline underline-offset-2">
                  Merchants
                </Link>
                .
              </p>
              {demo && (
                <p className="text-[0.82rem] text-[#7A5510] mt-3">
                  Demo preview — rates save against the real backend once it answers.
                </p>
              )}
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
