"use client";

import { useEffect, useState, useCallback } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { demoSettings } from "@/components/admin/demo";
import { PAYOUT_RULE, eligibleAtOf, fmtAccraDate, payoutStatusLabel } from "@/lib/payout";
import {
  BTN_GHOST, BTN_PRIMARY, DemoBanner, DemoTag, ErrorState, IconAlert,
  IconBank, IconCard, IconCheck, IconPhone, IconRefresh, IconSend, Notice, PageHeader,
  Pill, SectionCard, SkeletonRows, Toggle, classifyAdminError, hintCls,
  inputCls, labelCls,
} from "@/components/admin/ui";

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
  pending_tomorrow_minor?: number;
  opens_at?: string | null;
  processing_minor?: number;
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

const SECTIONS = [
  { id: "routing", label: "Gateway routing" },
  { id: "paystack", label: "Paystack gateway" },
  { id: "fees", label: "Fees & commissions" },
  { id: "platform", label: "Platform toggles" },
];

/** A Paystack view with every field present, whatever the backend
 *  version sent. Missing fields read as not configured / off —
 *  the panel renders plainly instead of crashing. */
const EMPTY_PAYSTACK: PaystackView = {
  configured: false, secret_key_masked: null, public_key_masked: null,
  webhook_secret_masked: null, callback_token_masked: null, mode: null,
  momo_enabled: false, card_enabled: false, bank_enabled: false,
  payouts_enabled: false, webhook_url: null, updated_at: null,
  registered: false, ingress_token_env_set: false, ingress_token_matches_env: null,
};

function normalizePaystack(raw: Partial<PaystackView> | null | undefined): PaystackView {
  const r = raw ?? {};
  return {
    ...EMPTY_PAYSTACK,
    ...r,
    configured: r.configured === true,
    mode: r.mode === "live" ? "live" : r.mode === "test" ? "test" : null,
    momo_enabled: r.momo_enabled === true,
    card_enabled: r.card_enabled === true,
    bank_enabled: r.bank_enabled === true,
    payouts_enabled: r.payouts_enabled === true,
    registered: r.registered === true,
    ingress_token_env_set: r.ingress_token_env_set === true,
  };
}

/** Routing values from any backend version: only Paystack (or off)
 *  is a live choice now. A legacy value stored by an older backend
 *  reads as off here — the method stays disabled with a plain
 *  message until Paystack is selected, never silently substituted. */
const routingValue = (v: string | null | undefined): "paystack" | null =>
  v === "paystack" ? "paystack" : null;

/**
 * Platform settings — Paystack is the only gateway.
 *
 * Gateway routing is Paystack-or-off per method (MoMo direct push,
 * card hosted, bank hosted, payouts by transfer). The Paystack
 * panel holds the keys (masked, never round-tripped: an empty
 * secret field on save keeps the stored one), the per-method
 * switches, Test connection, the webhook URL to paste into
 * Paystack, and the next-day payout gate — today's collections
 * open tomorrow and every payout needs admin authorization.
 * Fees and platform toggles sit below.
 *
 * Defensive against older backend payloads: missing fields read
 * as not configured / off, and a legacy routing value reads as
 * off. Nothing here crashes on a partial payload, and no other
 * gateway is ever substituted for a method that is off.
 */
export default function SettingsPage() {
  const [loaded, setLoaded] = useState(false);
  const [activeGateway, setActiveGateway] = useState<"paystack" | null>(null);
  const [loadError, setLoadError] = useState<{ kind: "auth" | "forbidden" | "unreachable"; message: string } | null>(null);
  const [demo, setDemo] = useState(false);

  const [cardGateway, setCardGateway] = useState<"paystack" | null>(null);
  const [bankGateway, setBankGateway] = useState<"paystack" | null>(null);
  const [routingBusy, setRoutingBusy] = useState<string | null>(null);
  const [psView, setPsView] = useState<PaystackView | null>(null);
  const [psSecret, setPsSecret] = useState("");
  const [showPsSecret, setShowPsSecret] = useState(false);
  const [psPublic, setPsPublic] = useState("");
  const [psWebhookSecret, setPsWebhookSecret] = useState("");
  const [psToggles, setPsToggles] = useState({ momo_enabled: false, card_enabled: false, bank_enabled: false, payouts_enabled: false });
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
  const [note, setNote] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null);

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

  const load = useCallback(() => {
    api<PlatformSettings>("/admin/settings")
      .then((r) => {
        setActiveGateway(routingValue(r?.active_gateway));
        setCardGateway(routingValue(r?.card_gateway));
        setBankGateway(routingValue(r?.bank_gateway));
        setWdEnabled(r?.withdrawals_enabled !== false);
        setPoEnabled(r?.payouts_enabled !== false);
        setDemo(false);
        setLoadError(null);
        setLoaded(true);
      })
      .catch((e) => {
        const c = classifyAdminError(e);
        setLoadError(c);
        setLoaded(true);
        if (c.kind === "unreachable") {
          const d = demoSettings();
          setActiveGateway(routingValue(d.activeGateway));
          setCardGateway(routingValue(d.cardGateway));
          setBankGateway(routingValue(d.bankGateway));
          setPsView(normalizePaystack(d.paystack));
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
          setDemo(true);
        } else {
          setDemo(false);
        }
      });
    api<PaystackView>("/admin/settings/paystack")
      .then((r) => {
        const view = normalizePaystack(r);
        setPsView(view);
        setPsToggles({
          momo_enabled: view.momo_enabled,
          card_enabled: view.card_enabled,
          bank_enabled: view.bank_enabled,
          payouts_enabled: view.payouts_enabled,
        });
      })
      .catch(() => {
        // Older backend / endpoint missing: the panel shows plain
        // "not configured" instead of spinning or crashing. Demo
        // values, when set, survive.
        setPsView((prev) => prev ?? EMPTY_PAYSTACK);
      });
    api<{ collection_fee_percent: number; withdrawal_commission_percent: number; customer_fee_percent: number; payout_platform_fee_percent: number }>("/admin/settings/commission")
      .then((r) => {
        const fmt = (n: number) => String(Number((Number(n) || 0).toFixed(2)));
        const loadedFees = {
          collection: fmt(r?.collection_fee_percent),
          withdrawal: fmt(r?.withdrawal_commission_percent),
          customer: fmt(r?.customer_fee_percent),
          payoutPlatform: fmt(r?.payout_platform_fee_percent),
        };
        setCollectionFee(loadedFees.collection);
        setWithdrawalFee(loadedFees.withdrawal);
        setCustomerFee(loadedFees.customer);
        setPayoutPlatformFee(loadedFees.payoutPlatform);
        setSavedFees(loadedFees);
      })
      .catch(() => {
        // Demo/default values survive; a live failure leaves the
        // last known rates on screen rather than guessed ones.
      });
  }, []);

  useEffect(() => { load(); }, [load]);

  async function setGatewayRouting(field: "active_gateway" | "card_gateway" | "bank_gateway", value: "paystack" | null) {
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
      const label = field === "active_gateway" ? "Mobile money" : field === "card_gateway" ? "Card" : "Bank";
      setNote({ tone: "ok", text: value === "paystack" ? `${label} now routes via Paystack.` : `${label} is off — it stays disabled until Paystack is selected. No other gateway is substituted.` });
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
      setPsView(normalizePaystack(saved));
      setPsSecret("");
      setPsPublic("");
      setPsWebhookSecret("");
      setNote({
        tone: saved.registration?.registered ? "ok" : "warn",
        text: saved.registration?.registered
          ? `Paystack keys saved and applied (${saved.mode ?? "test"} mode). Test the connection, then switch each method on in Gateway routing.`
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
      const r = await api<{ id: string; status: string; message: string; eligible_at?: string | null; eligibleAt?: string | null; readiness?: PayoutReadiness }>(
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
      const eligibleDate = fmtAccraDate(eligibleAtOf(r));
      setPayoutResult({
        ok: r.status !== "failed",
        text: r.status === "awaiting_authorization" || r.status === "pending"
          ? `Created — awaiting admin authorization${eligibleDate ? `, eligible ${eligibleDate}` : ""}. ${r.message} (${r.id})`
          : `${r.message} (${r.id} · ${payoutStatusLabel(r.status)})`,
      });
    } catch (e) {
      setPayoutResult({ ok: false, text: (e as Error).message });
      void checkReadiness();
    } finally {
      setPayoutBusy(false);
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
              ? "Payout sending is open — authorized Paystack payouts will go out again."
              : "Payout sending paused — authorized Paystack payouts will wait until it reopens.",
      });
    } catch (e) {
      setNote({ tone: "error", text: (e as Error).message });
    } finally {
      setPlatformBusy(null);
    }
  }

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
        Paystack only: routing per method, keys, webhook, fees and platform toggles.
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
      ) : !loaded ? (
        <SkeletonRows n={4} />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[200px_minmax(0,1fr)] gap-5 sm:gap-6 items-start">
          {/* Section sub-nav (desktop rail, phone chip row) */}
          <nav aria-label="Settings sections" className="lg:sticky lg:top-24">
            <div className="flex flex-wrap lg:grid gap-1.5 pb-1 lg:pb-0">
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
            {/* ── Gateway routing — Paystack only, per method ── */}
            <SectionCard
              id="settings-routing"
              title="Gateway routing"
              sub="Paystack is the only gateway. Each method is Paystack or off — an off or unconfigured method stays disabled with a plain message, never substituted."
              actions={
                <Pill tone={psView?.configured ? "mint" : "warn"} dot>
                  {psView?.configured ? `Paystack ${psView.mode ?? ""} configured`.trim() : "Paystack not configured"}
                </Pill>
              }
            >
              <div className="grid gap-2.5">
                {([
                  {
                    field: "active_gateway" as const,
                    label: "Mobile money",
                    sub: activeGateway === "paystack" && psToggles.momo_enabled
                      ? "Direct MoMo push via Paystack — prompt straight to the customer's phone."
                      : "Off — select Paystack and switch MoMo on below to take MoMo payments.",
                    icon: <IconPhone size={19} />,
                    value: activeGateway ?? "",
                  },
                  {
                    field: "card_gateway" as const,
                    label: "Card",
                    sub: cardGateway === "paystack" && psToggles.card_enabled
                      ? "Hosted Paystack checkout, card channel."
                      : "Off — select Paystack and switch Card on below to take card payments.",
                    icon: <IconCard size={19} />,
                    value: cardGateway ?? "",
                  },
                  {
                    field: "bank_gateway" as const,
                    label: "Bank transfer",
                    sub: bankGateway === "paystack" && psToggles.bank_enabled
                      ? "Hosted Paystack checkout, bank transfer channel."
                      : "Off — select Paystack and switch Bank on below to take bank payments.",
                    icon: <IconBank size={19} />,
                    value: bankGateway ?? "",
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
                      onChange={(e) => void setGatewayRouting(row.field, e.target.value === "paystack" ? "paystack" : null)}
                      className="shrink-0 rounded-full border border-[#0A7C42]/40 bg-white px-3.5 py-2 text-[0.87rem] font-semibold text-[#052E22] outline-none focus:border-[#0A7C42]"
                    >
                      <option value="">Not enabled</option>
                      <option value="paystack">Paystack</option>
                    </select>
                  </div>
                ))}
                <div className="flex items-center gap-3.5 rounded-2xl border border-[#0A7C42]/35 bg-[#EAF4EE]/60 px-4 py-3.5 flex-wrap">
                  <span className="grid place-items-center h-10 w-10 rounded-xl bg-[#052E22] text-[#6CE9A6] shrink-0">
                    <IconSend size={19} />
                  </span>
                  <div className="flex-1 min-w-[min(100%,200px)]">
                    <p className="font-semibold text-[0.94rem] text-[#0C1210]">Payouts</p>
                    <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed">
                      {psToggles.payouts_enabled
                        ? "Paystack transfer to merchant MoMo / bank, only from ready-for-disbursement money."
                        : "Off — switch Payouts on in the Paystack panel below and save."}
                    </p>
                  </div>
                  <Pill tone={psToggles.payouts_enabled ? "mint" : "neutral"} dot>
                    {psToggles.payouts_enabled ? "Paystack" : "Not enabled"}
                  </Pill>
                </div>
              </div>
              {!psView?.configured && (
                <p className="text-[0.85rem] text-[#7A5510] bg-[#FBF3DF] border border-[#E8A13A]/55 rounded-2xl px-4 py-3 mt-3 leading-relaxed">
                  Paystack keys are not saved yet, so every method above stays disabled at checkout
                  until keys are saved and tested below. Nothing is substituted.
                </p>
              )}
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
                  <li><span className="type-mono text-[#6CE9A6]">4</span> Select Paystack per method in Gateway routing and switch each method on.</li>
                  <li><span className="type-mono text-[#6CE9A6]">5</span> Small test payment + payout, then swap to live keys.</li>
                </ol>
                <p className="text-[0.8rem] text-white/60 leading-relaxed mt-3">
                  Payout OTP: after admin authorization, if Paystack transfer approvals are on (Dashboard → Developers → Transfer
                  approvals → “Confirm transfers before sending”), each transfer waits for the business OTP
                  and expires after 30 minutes. Finalize with the OTP.
                </p>
              </div>

              {/* Admin payout — next-day eligible money only; the
                  created payout awaits admin authorization. */}
              <div className="mt-5 rounded-2xl border border-[#0A7C42]/35 bg-[#EAF4EE]/50 px-4 py-4 sm:px-5">
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div>
                    <p className="font-semibold text-[0.96rem] text-[#052E22]">Create a payout</p>
                    <p className="text-[0.82rem] text-[#5B6B61] leading-relaxed mt-0.5">
                      {PAYOUT_RULE} Today&apos;s collections open tomorrow; the created payout awaits authorization.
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
                        ["Available for payout", readiness.ready_minor, "text-[#0A7C42]"],
                        [`Pending, opens tomorrow${fmtAccraDate(readiness.opens_at) ? ` · ${fmtAccraDate(readiness.opens_at)}` : ""}`, readiness.pending_tomorrow_minor ?? readiness.pending_minor, "text-[#7A5510]"],
                        ["Processing", readiness.processing_minor ?? 0, "text-[#33413A]"],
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
                      {readiness.merchant?.name ?? payoutMerchantId} · {readiness.mode ?? "test"} mode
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
                        ? "Creating…"
                        : !readiness.open
                          ? "Payout closed — money not ready"
                          : payoutAmountMinor > readiness.ready_minor
                            ? `Above ready amount (GH₵${(readiness.ready_minor / 100).toLocaleString("en-GH", { minimumFractionDigits: 2 })})`
                            : "Create payout request"}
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
                  body="Merchants can request withdrawals; every request awaits admin authorization. Pausing stops new requests; sending is governed by the payout sending switch."
                />
                <ToggleRow
                  title="Payout sending"
                  on={poEnabled}
                  busy={platformBusy === "payouts_enabled"}
                  disabled={demo}
                  onToggle={(next) => void togglePlatform("payouts_enabled", next)}
                  body="Authorized Paystack payouts are sent by transfer. Pausing holds them safely — nothing is failed or lost."
                />
              </div>
              {demo && (
                <p className="text-[0.82rem] text-[#7A5510] mt-3">
                  Demo preview — toggles show sample states and cannot be flipped.
                </p>
              )}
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
