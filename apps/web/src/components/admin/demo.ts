/**
 * Sample data for the admin console's DEMO preview (v7).
 *
 * Used ONLY when the backend does not answer (network failure /
 * 5xx) so every admin page is reviewable offline. Never used on
 * 401/403 — those show sign-in / access states, because faking a
 * session or a permission would be a lie. Every surface that
 * renders this data carries the DemoBanner + DEMO tags and keeps
 * its actions disabled. Generic business names only; no real
 * merchant, person, number or amount appears here.
 *
 * Shapes mirror the real API payloads field-for-field so the
 * pages render demo and live data through the same code path.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

/* ── Overview + stuck (GET /admin/overview) ──────────────────────── */

export interface DemoStuckCharge {
  publicId: string; merchantName: string; status: string;
  requestedMinor: number; amountMinor: number; currency: string;
  createdAt: string; ageMinutes: number; isToday: boolean;
  providerKey: string | null; hasRef: boolean;
  reviewReason: string | null; reviewDetail: string | null; reason: string;
}

export function demoStuckCharges(): DemoStuckCharge[] {
  return [
    {
      publicId: "chg_demo_8f31", merchantName: "Ama's Mart", status: "processing",
      requestedMinor: 25000, amountMinor: 25750, currency: "GHS",
      createdAt: ago(42 * MIN), ageMinutes: 42, isToday: true,
      providerKey: "paystack", hasRef: true, reviewReason: null, reviewDetail: null,
      reason: "Provider has not confirmed the debit yet. The worker keeps rechecking; do not re-charge the customer.",
    },
    {
      publicId: "chg_demo_8e07", merchantName: "Kojo Electronics", status: "manual_review",
      requestedMinor: 189900, amountMinor: 195597, currency: "GHS",
      createdAt: ago(5 * HOUR + 12 * MIN), ageMinutes: 312, isToday: true,
      providerKey: "paystack", hasRef: true, reviewReason: "amount_mismatch", reviewDetail: null,
      reason: "Credited amount differs from the requested amount. Held for a human check against the Paystack statement.",
    },
    {
      publicId: "chg_demo_7c92", merchantName: "Efua Fabrics", status: "pending",
      requestedMinor: 64000, amountMinor: 65920, currency: "GHS",
      createdAt: ago(26 * HOUR), ageMinutes: 1560, isToday: false,
      providerKey: "paystack", hasRef: false, reviewReason: null, reviewDetail: null,
      reason: "No provider reference on file — the prompt may never have reached the customer's phone.",
    },
  ];
}

export function demoOverview() {
  return {
    stats: {
      merchantsTotal: 128, merchantsActive: 104, merchantsPending: 9, merchantsSuspended: 3,
      chargesUnresolved: 14, reviewOpen: 4,
      chargesStuck: 3, oldestStuckChargeId: "chg_demo_7c92", oldestStuckAgeMinutes: 1560,
      payoutsWaiting: 2, payoutsFailed: 1, payoutsUnknown: 1, webhooksDead: 6,
      todayVolumeMinor: 4_823_500, commissionTotalMinor: 612_450, withdrawnTotalMinor: 12_249_000,
      lastSettlementAt: ago(9 * MIN),
    },
    audit: [
      { action: "application.approved", created_at: ago(24 * MIN), admin_name: "Efua Reviewer", merchant_name: "Northgate Pharmacy" },
      { action: "payout.marked_paid", created_at: ago(1 * HOUR + 5 * MIN), admin_name: "Kwame Finance", merchant_name: "Ama's Mart" },
      { action: "merchant.fees_updated", created_at: ago(2 * HOUR + 40 * MIN), admin_name: "Kwame Finance", merchant_name: "Kojo Electronics" },
      { action: "refund.sent", created_at: ago(4 * HOUR), admin_name: "Efua Reviewer", merchant_name: "BrightPath Tutoring" },
      { action: "settings.paystack_updated", created_at: ago(1 * DAY + 2 * HOUR), admin_name: "Platform Owner", merchant_name: null },
      { action: "merchant.suspended", created_at: ago(2 * DAY), admin_name: "Efua Reviewer", merchant_name: "OceanView Guest House" },
    ],
    stuckCharges: demoStuckCharges(),
    viewer: { role: "owner" },
  };
}

/** 14 days of sample collection volume for the demo chart. */
export function demoDailyVolume(): Array<{ day: string; label: string; minor: number; count: number }> {
  const seed = [31, 28, 36, 42, 55, 71, 63, 38, 34, 44, 49, 58, 74, 48];
  return seed.map((v, i) => {
    const d = new Date(Date.now() - (13 - i) * DAY);
    return {
      day: d.toISOString().slice(0, 10),
      label: d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }),
      minor: v * 100_000,
      count: Math.round(v * 2.4),
    };
  });
}

/* ── Merchants (GET /admin/merchants) ────────────────────────────── */

export interface DemoMerchant {
  id: string; publicId: string; legalName: string; tradingName: string | null;
  status: string; createdAt: string;
  documentsUploaded: number; documentsApproved: number; payableMinor: string;
  liveCharges: number; feeBpsOverride: number | null; feeReserveBpsOverride: number | null; customerFeeBpsOverride: number | null;
  /** Per-merchant method flags (migration 045), mirrored in demo rows. */
  methods: { momo: boolean; card: boolean; bank: boolean };
}

export function demoMerchants(): DemoMerchant[] {
  return [
    { id: "m1", publicId: "mch_demo_amas_mart", legalName: "Ama Serwaa Ventures", tradingName: "Ama's Mart", status: "active", createdAt: ago(210 * DAY), documentsUploaded: 5, documentsApproved: 5, payableMinor: "482350", liveCharges: 1284, feeBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null, methods: { momo: true, card: true, bank: true } },
    { id: "m2", publicId: "mch_demo_kojo_elec", legalName: "Kojo Electronics Ltd", tradingName: "Kojo Electronics", status: "active", createdAt: ago(164 * DAY), documentsUploaded: 5, documentsApproved: 5, payableMinor: "1930200", liveCharges: 3411, feeBpsOverride: 450, feeReserveBpsOverride: 500, customerFeeBpsOverride: 500, methods: { momo: true, card: true, bank: false } },
    { id: "m3", publicId: "mch_demo_efua_fabrics", legalName: "Efua Fabrics", tradingName: null, status: "active", createdAt: ago(98 * DAY), documentsUploaded: 4, documentsApproved: 4, payableMinor: "96400", liveCharges: 402, feeBpsOverride: null, feeReserveBpsOverride: 250, customerFeeBpsOverride: null, methods: { momo: true, card: false, bank: false } },
    { id: "m4", publicId: "mch_demo_northgate", legalName: "Northgate Pharmacy Ltd", tradingName: "Northgate Pharmacy", status: "pending_kyb", createdAt: ago(2 * DAY), documentsUploaded: 5, documentsApproved: 3, payableMinor: "0", liveCharges: 0, feeBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null, methods: { momo: true, card: false, bank: false } },
    { id: "m5", publicId: "mch_demo_brightpath", legalName: "BrightPath Tutoring", tradingName: null, status: "active", createdAt: ago(76 * DAY), documentsUploaded: 5, documentsApproved: 5, payableMinor: "228750", liveCharges: 619, feeBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null, methods: { momo: true, card: true, bank: true } },
    { id: "m6", publicId: "mch_demo_oceanview", legalName: "OceanView Guest House", tradingName: null, status: "suspended", createdAt: ago(301 * DAY), documentsUploaded: 5, documentsApproved: 5, payableMinor: "51200", liveCharges: 890, feeBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null, methods: { momo: true, card: true, bank: false } },
    { id: "m7", publicId: "mch_demo_yaw_foods", legalName: "Yaw Foods & Grill", tradingName: "Yaw Foods", status: "pending_kyb", createdAt: ago(6 * HOUR), documentsUploaded: 2, documentsApproved: 0, payableMinor: "0", liveCharges: 0, feeBpsOverride: null, feeReserveBpsOverride: null, customerFeeBpsOverride: null, methods: { momo: true, card: false, bank: false } },
  ];
}

/* ── Applications (GET /admin/applications) ──────────────────────── */

export interface DemoApplication {
  id: string; public_id: string; status: string; legal_name: string | null;
  trading_name: string | null; business_type: string | null; sector: string | null;
  tin: string | null; registration_number: string | null; website: string | null;
  city: string | null; region: string | null; volume: string | null;
  submitted_at: string | null; review_due_at: string | null; created_at: string;
  email: string; full_name: string | null;
  owners: number; peps: number; id_passed: number; id_attempts: number; accounts: number;
  requested_commission_bps: number | null; contact_name: string | null;
  contact_phone: string | null; contact_email: string | null;
}

export function demoApplications(): DemoApplication[] {
  const base = {
    business_type: "limited_company", tin: "C0000000000", registration_number: "CS000000000",
    website: null, volume: "50000", contact_email: null,
  };
  return [
    { ...base, id: "a1", public_id: "app_demo_northgate", status: "submitted", legal_name: "Northgate Pharmacy Ltd", trading_name: "Northgate Pharmacy", sector: "pharmacy", city: "Accra", region: "Greater Accra", submitted_at: ago(2 * DAY), review_due_at: ahead(5 * DAY), created_at: ago(3 * DAY), email: "owner@northgate.example.com", full_name: "Akosua Frimpong", owners: 2, peps: 0, id_passed: 2, id_attempts: 2, accounts: 1, requested_commission_bps: null, contact_name: "Akosua Frimpong", contact_phone: "024 000 0001" },
    { ...base, id: "a2", public_id: "app_demo_yaw_foods", status: "submitted", legal_name: "Yaw Foods & Grill", trading_name: "Yaw Foods", sector: "restaurant", city: "Kumasi", region: "Ashanti", submitted_at: ago(6 * HOUR), review_due_at: ahead(6 * DAY + 18 * HOUR), created_at: ago(1 * DAY), email: "yaw@yawfoods.example.com", full_name: "Yaw Boateng", owners: 1, peps: 0, id_passed: 1, id_attempts: 1, accounts: 1, requested_commission_bps: 400, contact_name: "Yaw Boateng", contact_phone: "020 000 0002" },
    { ...base, id: "a3", public_id: "app_demo_adom_solar", status: "under_review", legal_name: "Adom Solar Ltd", trading_name: "Adom Solar", sector: "energy", city: "Tamale", region: "Northern", submitted_at: ago(5 * DAY), review_due_at: ahead(2 * DAY), created_at: ago(6 * DAY), email: "hello@adomsolar.example.com", full_name: "Adom Bismark", owners: 3, peps: 1, id_passed: 2, id_attempts: 3, accounts: 2, requested_commission_bps: null, contact_name: "Adom Bismark", contact_phone: "024 000 0003" },
    { ...base, id: "a4", public_id: "app_demo_esi_beauty", status: "more_info_needed", legal_name: "Esi Beauty Bar", trading_name: null, sector: "beauty", city: "Takoradi", region: "Western", submitted_at: ago(8 * DAY), review_due_at: ago(1 * DAY), created_at: ago(9 * DAY), email: "esi@esibeauty.example.com", full_name: "Esi Mensah", owners: 1, peps: 0, id_passed: 0, id_attempts: 2, accounts: 0, requested_commission_bps: null, contact_name: "Esi Mensah", contact_phone: "027 000 0004" },
    { ...base, id: "a5", public_id: "app_demo_kente_house", status: "approved", legal_name: "Kente House Ltd", trading_name: "Kente House", sector: "retail", city: "Accra", region: "Greater Accra", submitted_at: ago(20 * DAY), review_due_at: ago(13 * DAY), created_at: ago(21 * DAY), email: "shop@kentehouse.example.com", full_name: "Kwabena Osei", owners: 2, peps: 0, id_passed: 2, id_attempts: 2, accounts: 1, requested_commission_bps: null, contact_name: "Kwabena Osei", contact_phone: "024 000 0005" },
  ];
}

/* ── Payouts (GET /admin/payouts) ────────────────────────────────── */

export interface DemoPayoutRow {
  id: string; publicId: string; amountMinor: string; currency: string; status: string;
  providerKey?: string | null; commissionMinor?: string; netMinor?: string;
  destination: { kind: string; account: string; name: string; network: string | null };
  requestedAt: string; merchantName: string; merchantPublicId: string;
  approvals: number; failureReason: string | null;
  source?: string; scheduledFor?: string | null; merchantEmail?: string | null;
  eligibleAt?: string | null;
  decisions?: Array<{ adminName: string; decision: string; note: string | null; at: string }>;
}

export function demoPayouts(): DemoPayoutRow[] {
  return [
    { id: "p0a", publicId: "po_demo_1044", amountMinor: "200000", commissionMinor: "10000", netMinor: "190000", currency: "GHS", status: "awaiting_authorization", providerKey: "paystack", destination: { kind: "momo", account: "024 000 1001", name: "Ama Serwaa", network: "MTN" }, requestedAt: ago(2 * HOUR), merchantName: "Ama's Mart", merchantPublicId: "mch_demo_amas_mart", merchantEmail: "ama@amas-mart.example.com", approvals: 0, failureReason: null, source: "merchant_request", eligibleAt: ago(1 * HOUR) },
    { id: "p0b", publicId: "po_demo_1043", amountMinor: "75000", commissionMinor: "3750", netMinor: "71250", currency: "GHS", status: "awaiting_authorization", providerKey: "paystack", destination: { kind: "momo", account: "055 000 1006", name: "Kente House Ltd", network: "MTN" }, requestedAt: ago(26 * MIN), merchantName: "Kente House", merchantPublicId: "mch_demo_kente_house", approvals: 0, failureReason: null, source: "merchant_request", eligibleAt: ahead(18 * HOUR) },
    { id: "p1", publicId: "po_demo_1042", amountMinor: "120000", commissionMinor: "6000", netMinor: "114000", currency: "GHS", status: "processing", providerKey: "paystack", destination: { kind: "momo", account: "024 000 1001", name: "Ama Serwaa", network: "MTN" }, requestedAt: ago(38 * MIN), merchantName: "Ama's Mart", merchantPublicId: "mch_demo_amas_mart", merchantEmail: "ama@amas-mart.example.com", approvals: 0, failureReason: null, source: "merchant_request" },
    { id: "p2", publicId: "po_demo_1041", amountMinor: "845000", commissionMinor: "42250", netMinor: "802750", currency: "GHS", status: "failed", providerKey: "paystack", destination: { kind: "momo", account: "020 000 1002", name: "Kojo Electronics Ltd", network: "Telecel" }, requestedAt: ago(3 * HOUR), merchantName: "Kojo Electronics", merchantPublicId: "mch_demo_kojo_elec", approvals: 0, failureReason: "Provider refused the send: destination wallet limit reached. Re-drive by hand once the merchant confirms headroom.", source: "merchant_request" },
    { id: "p3", publicId: "po_demo_1040", amountMinor: "45000", commissionMinor: "2250", netMinor: "42750", currency: "GHS", status: "unknown", providerKey: "paystack", destination: { kind: "momo", account: "027 000 1003", name: "Efua Fabrics", network: "AirtelTigo" }, requestedAt: ago(5 * HOUR), merchantName: "Efua Fabrics", merchantPublicId: "mch_demo_efua_fabrics", approvals: 0, failureReason: "Paystack timed out without confirming. Money may have moved — check the Paystack statement before any re-send.", source: "auto_withdrawal" },
    { id: "p4", publicId: "po_demo_1039", amountMinor: "260000", commissionMinor: "13000", netMinor: "247000", currency: "GHS", status: "paid", providerKey: "paystack", destination: { kind: "bank", account: "0123456789", name: "BrightPath Tutoring", network: null }, requestedAt: ago(1 * DAY + 2 * HOUR), merchantName: "BrightPath Tutoring", merchantPublicId: "mch_demo_brightpath", approvals: 1, failureReason: null, source: "merchant_request", decisions: [{ adminName: "Kwame Finance", decision: "approve", note: null, at: ago(1 * DAY + HOUR) }] },
    { id: "p5", publicId: "po_demo_1038", amountMinor: "98000", commissionMinor: "4900", netMinor: "93100", currency: "GHS", status: "paid", providerKey: "manual", destination: { kind: "momo", account: "024 000 1005", name: "Ama Serwaa", network: "MTN" }, requestedAt: ago(2 * DAY), merchantName: "Ama's Mart", merchantPublicId: "mch_demo_amas_mart", approvals: 1, failureReason: null, source: "merchant_request" },
  ];
}

/* ── Refunds (GET /admin/refunds) ────────────────────────────────── */

export interface DemoRefundRow {
  public_id: string; status: string; amount_minor: string; charged_minor: string;
  customer_msisdn: string; provider_ref: string; reason: string | null;
  refund_ref: string | null; failure_reason: string | null;
  created_at: string; decided_at: string | null;
  merchant_name: string; charge_public_id: string;
}

export function demoRefunds(): DemoRefundRow[] {
  return [
    { public_id: "rf_demo_221", status: "pending", amount_minor: "25000", charged_minor: "25750", customer_msisdn: "024 000 2001", provider_ref: "demo-pay-ref-881", reason: "Paid twice for the same order — the first prompt timed out on my phone.", refund_ref: null, failure_reason: null, created_at: ago(52 * MIN), decided_at: null, merchant_name: "Ama's Mart", charge_public_id: "chg_demo_8f31" },
    { public_id: "rf_demo_220", status: "pending", amount_minor: "189900", charged_minor: "195597", customer_msisdn: "020 000 2002", provider_ref: "demo-pay-ref-874", reason: "Item was out of stock after payment.", refund_ref: null, failure_reason: null, created_at: ago(4 * HOUR), decided_at: null, merchant_name: "Kojo Electronics", charge_public_id: "chg_demo_8e07" },
    { public_id: "rf_demo_219", status: "sent", amount_minor: "64000", charged_minor: "65920", customer_msisdn: "027 000 2003", provider_ref: "demo-pay-ref-860", reason: "Wrong size delivered.", refund_ref: "demo-refund-ref-219", failure_reason: null, created_at: ago(1 * DAY + 3 * HOUR), decided_at: ago(1 * DAY + 2 * HOUR), merchant_name: "Efua Fabrics", charge_public_id: "chg_demo_7c92" },
    { public_id: "rf_demo_218", status: "failed", amount_minor: "12000", charged_minor: "12360", customer_msisdn: "024 000 2004", provider_ref: "demo-pay-ref-845", reason: "Charged after cancelling.", refund_ref: null, failure_reason: "Wallet balance too low at send time. Top up and retry from the approved state.", created_at: ago(2 * DAY), decided_at: ago(2 * DAY - HOUR), merchant_name: "BrightPath Tutoring", charge_public_id: "chg_demo_7a10" },
  ];
}

/* ── Settings (GET /admin/settings*) ─────────────────────────────── */

export function demoSettings() {
  return {
    activeGateway: "paystack",
    cardGateway: "paystack",
    bankGateway: "paystack",
    paystack: {
      configured: true,
      secret_key_masked: "••••demo",
      public_key_masked: "••••demo",
      webhook_secret_masked: null,
      callback_token_masked: "••••demo",
      mode: "test" as const,
      momo_enabled: true,
      card_enabled: true,
      bank_enabled: true,
      payouts_enabled: true,
      webhook_url: "https://primemarketgateway.onrender.com/provider/paystack/callback/demo",
      updated_at: ago(2 * DAY),
      registered: true,
      ingress_token_env_set: true,
      ingress_token_matches_env: true,
    },
    paystackReadiness: {
      merchant: { id: "mch_demo_amas_mart", name: "Ama's Mart", status: "active" },
      currency: "GHS",
      mode: "test",
      ready_minor: 482350,
      pending_minor: 128400,
      pending_tomorrow_minor: 128400,
      opens_at: ahead(18 * HOUR),
      processing_minor: 261250,
      settled_minor: 96400,
      payout_account_minor: 482350,
      reserved_minor: 0,
      reserve_minor: 0,
      paystack_configured: true,
      paystack_payouts_enabled: true,
      paystack_balance_minor: 1250000,
      paystack_message: "Balances retrieved",
      open: true,
      reason: null as string | null,
    },
    withdrawalsEnabled: true,
    payoutsEnabled: true
  };
}

/* ── Merchant detail (GET /admin/merchants/:id) ──────────────────── */

export function demoMerchantDetail(publicId: string) {
  return {
    merchant: { public_id: publicId, email: "owner@merchant.example.com", phone: "024 000 0000" },
    documents: [
      { id: "d1", doc_type: "business_registration", uploaded_at: ago(200 * DAY), reviewed_at: ago(199 * DAY), approved: true, reject_reason: null },
      { id: "d2", doc_type: "owner_id", uploaded_at: ago(200 * DAY), reviewed_at: ago(199 * DAY), approved: true, reject_reason: null },
      { id: "d3", doc_type: "proof_of_address", uploaded_at: ago(199 * DAY), reviewed_at: null, approved: null, reject_reason: null },
    ],
    api_keys: [
      { id: "k1", mode: "live", key_type: "secret", lookup_prefix: "sk_live_demo", last_four: "demo", label: "Production", created_at: ago(190 * DAY), last_used_at: ago(2 * HOUR), revoked_at: null },
      { id: "k2", mode: "test", key_type: "secret", lookup_prefix: "sk_test_demo", last_four: "demo", label: "Testing", created_at: ago(205 * DAY), last_used_at: ago(3 * DAY), revoked_at: null },
    ],
    payout_account: { kind: "mobile_money", account: "024 000 1001", name: "Demo Merchant", network: "MTN", bank_code: null, balance_minor: "482350" },
    payments: [
      { id: "chg_demo_1", amount_minor: "103000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", provider: "paystack", created_at: ago(3 * HOUR) },
      { id: "chg_demo_2", amount_minor: "25750", currency: "GHS", status: "succeeded", method: "card", network: null, provider: "paystack", created_at: ago(1 * DAY) },
      { id: "chg_demo_3", amount_minor: "65920", currency: "GHS", status: "failed", method: "mobile_money", network: "Telecel", provider: "paystack", created_at: ago(2 * DAY) },
    ],
    balances: { ready_minor: "482350", pending_minor: "128400", payout_account_minor: "482350" },
  };
}
