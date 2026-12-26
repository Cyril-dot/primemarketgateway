/**
 * Demo data for the dashboard, used ONLY while the PrimeMarket Pay
 * backend isn't live. Nothing here is real money: the merchant,
 * the payments and the payouts are all made-up sample numbers
 * so the dashboard reads as a dashboard instead of an error
 * panel. The moment the backend answers, the real loaders run
 * and this file is never touched.
 *
 * Every figure is Ghana cedis. Daily rows are generated once
 * from a fixed seed, so the numbers are the same on every load
 * instead of reshuffling on each visit.
 */

import type { Me } from "@/components/dashboard/Shell";
import type { DailyRow, MethodRow, StatsResponse } from "@/components/dashboard/charts/series";

export interface DemoPayment {
  id: string; reference: string; amountMinor: string; currency: string; status: string;
  method: string; network: string | null; customer: string | null; createdAt: string;
}

export interface DemoPayout {
  id: string; amountMinor: string; commissionMinor: string; netMinor: string;
  currency: string; status: string; destination: string;
  requestedAt: string; completedAt: string | null; failureReason: string | null;
  eligibleAt?: string | null;
}

export const DEMO_ME: Me = {
  merchant: {
    id: "mch_demo_amas_mart",
    name: "Ama's Mart",
    status: "active",
    tradingName: "Ama's Mart",
    businessRegNumber: null,
    tin: null,
    country: "GH",
    reserveBps: 0,
    settlementDays: 1,
    rejectReason: null,
    suspendedReason: null,
  },
  user: { email: "demo@primemarketpay.com", fullName: "Ama Serwaa", phone: "0244128821", role: "merchant" },
  application: null,
  balances: { payableMinor: "482350", reserveMinor: "0", payoutMinor: "120000" },
  payoutEligibility: {
    availableMinor: "75000", pendingOpensTomorrowMinor: "45000", processingMinor: "45000",
    opensAt: new Date(Date.now() + 86_400_000).toISOString(),
    rule: "Payouts are next day and need admin authorization.",
  },
  counts: { succeeded: 128, failed: 6, unresolved: 0, total: 134 },
};

/** Fixed-seed PRNG: same demo numbers on every load. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY_MS = 86_400_000;

/** 60 days of daily rows, oldest first, ending today. */
function buildDaily(): DailyRow[] {
  const rand = mulberry32(20261117);
  const rows: DailyRow[] = [];
  for (let i = 59; i >= 0; i--) {
    const d = new Date(Date.now() - i * DAY_MS);
    const day = d.toISOString().slice(0, 10);
    if (rand() < 0.12) {
      rows.push({ day, currency: "GHS", succeeded_count: 0, failed_count: 0, succeeded_minor: "0" });
      continue;
    }
    const count = 1 + Math.floor(rand() * 6);
    const failed = rand() < 0.18 ? 1 : 0;
    // GH₵ 120 – 950 a day, busier toward the weekend.
    const weekend = d.getDay() === 5 || d.getDay() === 6 ? 1.35 : 1;
    const minor = Math.round((12000 + rand() * 83000) * weekend);
    rows.push({ day, currency: "GHS", succeeded_count: count, failed_count: failed, succeeded_minor: String(minor) });
  }
  return rows;
}

const DAILY_60 = buildDaily();

/** Stats for the last `days` days, method mix split from the same totals. */
export function demoStats(days: number): StatsResponse {
  const daily = DAILY_60.slice(-days);
  const total = daily.reduce((s, r) => s + Number(r.succeeded_minor), 0);
  const count = daily.reduce((s, r) => s + r.succeeded_count, 0);
  const momo = Math.round(total * 0.68);
  const card = Math.round(total * 0.22);
  const bank = total - momo - card;
  const methodBreakdown: MethodRow[] = [
    { method: "mobile_money", currency: "GHS", count: Math.round(count * 0.68), total_minor: String(momo) },
    { method: "card", currency: "GHS", count: Math.round(count * 0.22), total_minor: String(card) },
    { method: "bank_transfer", currency: "GHS", count: Math.max(0, count - Math.round(count * 0.68) - Math.round(count * 0.22)), total_minor: String(bank) },
  ];
  return { days, daily, methodBreakdown };
}

const MIN_AGO = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** Latest payments, newest first (overview shows the first 8). */
export function demoPayments(): DemoPayment[] {
  return [
    { id: "pay_demo_1", reference: "AM-1042", amountMinor: "25000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", customer: "Kwame Mensah", createdAt: MIN_AGO(8) },
    { id: "pay_demo_2", reference: "AM-1041", amountMinor: "12000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "Telecel", customer: "Ama Serwaa", createdAt: MIN_AGO(26) },
    { id: "pay_demo_3", reference: "AM-1040", amountMinor: "50000", currency: "GHS", status: "pending", method: "mobile_money", network: "MTN", customer: "Yaw Boateng", createdAt: MIN_AGO(54) },
    { id: "pay_demo_4", reference: "AM-1039", amountMinor: "7500", currency: "GHS", status: "succeeded", method: "mobile_money", network: "AirtelTigo", customer: "Akosua Frimpong", createdAt: MIN_AGO(95) },
    { id: "pay_demo_5", reference: "AM-1038", amountMinor: "100000", currency: "GHS", status: "succeeded", method: "card", network: null, customer: "Kofi Asante", createdAt: MIN_AGO(160) },
    { id: "pay_demo_6", reference: "AM-1037", amountMinor: "34000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", customer: "Efua Danso", createdAt: MIN_AGO(240) },
    { id: "pay_demo_7", reference: "AM-1036", amountMinor: "6000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", customer: "Nana Yaa", createdAt: MIN_AGO(380) },
    { id: "pay_demo_8", reference: "AM-1035", amountMinor: "18000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "Telecel", customer: "Kwabena Osei", createdAt: MIN_AGO(560) },
    { id: "pay_demo_9", reference: "AM-1034", amountMinor: "42000", currency: "GHS", status: "succeeded", method: "card", network: null, customer: "Kwame Mensah", createdAt: MIN_AGO(60 * 26) },
    { id: "pay_demo_10", reference: "AM-1033", amountMinor: "15000", currency: "GHS", status: "failed", method: "mobile_money", network: "MTN", customer: "Efua Danso", createdAt: MIN_AGO(60 * 30) },
    { id: "pay_demo_11", reference: "AM-1032", amountMinor: "98000", currency: "GHS", status: "succeeded", method: "bank_transfer", network: null, customer: "Adjoa Nyarko", createdAt: MIN_AGO(60 * 49) },
    { id: "pay_demo_12", reference: "AM-1031", amountMinor: "25000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", customer: "Kwame Mensah", createdAt: MIN_AGO(60 * 52) },
    { id: "pay_demo_13", reference: "AM-1030", amountMinor: "19900", currency: "GHS", status: "succeeded", method: "card", network: null, customer: "Ama Serwaa", createdAt: MIN_AGO(60 * 74) },
    { id: "pay_demo_14", reference: "AM-1029", amountMinor: "60000", currency: "GHS", status: "requires_action", method: "mobile_money", network: "AirtelTigo", customer: "Fiifi Arthur", createdAt: MIN_AGO(60 * 80) },
    { id: "pay_demo_15", reference: "AM-1028", amountMinor: "31000", currency: "GHS", status: "succeeded", method: "mobile_money", network: "Telecel", customer: "Efua Danso", createdAt: MIN_AGO(60 * 97) },
    { id: "pay_demo_16", reference: "AM-1027", amountMinor: "125000", currency: "GHS", status: "succeeded", method: "bank_transfer", network: null, customer: "Adjoa Nyarko", createdAt: MIN_AGO(60 * 121) },
    { id: "pay_demo_17", reference: "AM-1026", amountMinor: "8500", currency: "GHS", status: "succeeded", method: "mobile_money", network: "MTN", customer: "Nana Yaa", createdAt: MIN_AGO(60 * 145) },
    { id: "pay_demo_18", reference: "AM-1025", amountMinor: "45000", currency: "GHS", status: "unknown", method: "mobile_money", network: "MTN", customer: "Yaw Boateng", createdAt: MIN_AGO(60 * 170) },
  ];
}

export interface DemoPaymentLink {
  id: string; slug: string; title: string; description: string | null;
  amount_minor: number | null; currency: string; is_active: boolean;
  path: string; created_at: string;
  /** Demo-only per-link stats; the live list endpoint does not
      return these yet, so live rows show an honest dash. */
  payments_count?: number; collected_minor?: number;
  methods?: string[]; expires_at?: string | null;
}

/** Sample payment links, newest first. */
export function demoPaymentLinks(): DemoPaymentLink[] {
  const daysAgo = (d: number) => new Date(Date.now() - d * DAY_MS).toISOString();
  return [
    { id: "paylink_demo_1", slug: "amas-mart", title: "Ama's Mart — Pay", description: "Pay Ama's Mart by mobile money.", amount_minor: null, currency: "GHS", is_active: true, path: "/pay/amas-mart", created_at: daysAgo(10), payments_count: 64, collected_minor: 284500, methods: ["mobile_money", "card", "bank_transfer"], expires_at: null },
    { id: "paylink_demo_2", slug: "market-stall", title: "Saturday Market Stall", description: "Fresh produce, Saturdays 7am–2pm.", amount_minor: 5000, currency: "GHS", is_active: true, path: "/pay/market-stall", created_at: daysAgo(6), payments_count: 23, collected_minor: 115000, methods: ["mobile_money", "card"], expires_at: new Date(Date.now() + 24 * DAY_MS).toISOString() },
    { id: "paylink_demo_3", slug: "delivery-fee", title: "Delivery Fee", description: null, amount_minor: 1500, currency: "GHS", is_active: false, path: "/pay/delivery-fee", created_at: daysAgo(3), payments_count: 9, collected_minor: 13500, methods: ["mobile_money"], expires_at: null },
  ];
}

export interface DemoKey {
  id: string; mode: string; type: string; masked: string;
  label: string | null; createdAt: string; lastUsedAt: string | null; active: boolean;
}

/** Sample API keys — masked the way the real list shows them. */
export function demoKeys(): DemoKey[] {
  const daysAgo = (d: number) => new Date(Date.now() - d * DAY_MS).toISOString();
  return [
    { id: "key_demo_1", mode: "test", type: "secret", masked: "ck_test_••••••••4f2a", label: "Test key", createdAt: daysAgo(12), lastUsedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(), active: true },
    { id: "key_demo_2", mode: "live", type: "secret", masked: "ck_live_••••••••9c17", label: "Live key", createdAt: daysAgo(12), lastUsedAt: null, active: true },
    { id: "key_demo_3", mode: "live", type: "publishable", masked: "pk_live_••••••••2b8d", label: "Checkout publishable", createdAt: daysAgo(12), lastUsedAt: new Date(Date.now() - 26 * 60 * 60_000).toISOString(), active: true },
    { id: "key_demo_4", mode: "test", type: "secret", masked: "ck_test_••••••••77aa", label: "Old staging key", createdAt: daysAgo(40), lastUsedAt: daysAgo(21), active: false },
  ];
}

export interface DemoWebhook {
  id: string; mode: string; url: string; masked: string;
  events: string[]; active: boolean; createdAt: string;
  lastDeliveredAt: string | null; deadCount: number;
}

/** Sample webhook endpoints. */
export function demoWebhooks(): DemoWebhook[] {
  const daysAgo = (d: number) => new Date(Date.now() - d * DAY_MS).toISOString();
  return [
    { id: "wh_demo_1", mode: "live", url: "https://primemarketgateway.onrender.com/demo/webhooks/primemarketpay", masked: "whsec_••••••••7d3e", events: ["payment.succeeded", "payout.completed"], active: true, createdAt: daysAgo(9), lastDeliveredAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(), deadCount: 0 },
    { id: "wh_demo_2", mode: "test", url: "https://primemarketgateway.onrender.com/demo/webhooks/test", masked: "whsec_••••••••b81c", events: ["payment.succeeded"], active: false, createdAt: daysAgo(20), lastDeliveredAt: null, deadCount: 2 },
  ];
}

/** Sample moves into the payout account. */
export function demoMoves(): { id: string; amount_minor: number; commission_minor: number; net_minor: number; currency: string; created_at: string }[] {
  return [
    { id: "move_demo_1", amount_minor: 100000, commission_minor: 5000, net_minor: 95000, currency: "GHS", created_at: new Date(Date.now() - 3 * DAY_MS).toISOString() },
    { id: "move_demo_2", amount_minor: 50000, commission_minor: 2500, net_minor: 47500, currency: "GHS", created_at: new Date(Date.now() - 8 * DAY_MS).toISOString() },
  ];
}

/** Latest payouts, newest first. */
export function demoPayouts(): DemoPayout[] {
  return [
    {
      id: "payout_demo_1", amountMinor: "120000", commissionMinor: "1200", netMinor: "118800",
      currency: "GHS", status: "completed", destination: "MTN MoMo · 024 412 8821",
      requestedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
      completedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(), failureReason: null,
    },
    {
      id: "payout_demo_2", amountMinor: "45000", commissionMinor: "450", netMinor: "44550",
      currency: "GHS", status: "awaiting_authorization", destination: "Telecel Cash · 020 555 0193", eligibleAt: new Date(Date.now() + 86_400_000).toISOString(),
      requestedAt: new Date(Date.now() - 6 * 60 * 60_000).toISOString(),
      completedAt: null, failureReason: null,
    },
    {
      id: "payout_demo_3", amountMinor: "47500", commissionMinor: "475", netMinor: "47025",
      currency: "GHS", status: "completed", destination: "MTN MoMo · 024 412 8821",
      requestedAt: new Date(Date.now() - 8 * DAY_MS).toISOString(),
      completedAt: new Date(Date.now() - 8 * DAY_MS).toISOString(), failureReason: null,
    },
    {
      id: "payout_demo_4", amountMinor: "20000", commissionMinor: "200", netMinor: "19800",
      currency: "GHS", status: "failed", destination: "AirtelTigo Money · 027 555 0142",
      requestedAt: new Date(Date.now() - 12 * DAY_MS).toISOString(),
      completedAt: null, failureReason: "Wallet name did not match the account name.",
    },
  ];
}

export interface DemoDelivery {
  id: string; endpointId: string; event: string; status: number;
  ok: boolean; attempts: number; at: string;
}

/** Sample webhook delivery log (demo only — no live endpoint yet). */
export function demoDeliveries(): DemoDelivery[] {
  const hAgo = (h: number) => new Date(Date.now() - h * 60 * 60_000).toISOString();
  return [
    { id: "dlv_demo_1", endpointId: "wh_demo_1", event: "payment.succeeded", status: 200, ok: true, attempts: 1, at: hAgo(3) },
    { id: "dlv_demo_2", endpointId: "wh_demo_1", event: "payout.completed", status: 200, ok: true, attempts: 1, at: hAgo(26) },
    { id: "dlv_demo_3", endpointId: "wh_demo_1", event: "payment.succeeded", status: 500, ok: false, attempts: 3, at: hAgo(31) },
    { id: "dlv_demo_4", endpointId: "wh_demo_2", event: "payment.succeeded", status: 0, ok: false, attempts: 5, at: hAgo(72) },
  ];
}

export interface DemoTeamMember {
  id: string; name: string; email: string; role: string; status: string;
}

/** Sample team (demo only — live team management is not wired yet). */
export function demoTeam(): DemoTeamMember[] {
  return [
    { id: "tm_demo_1", name: "Ama Serwaa", email: "demo@primemarketpay.com", role: "Owner", status: "active" },
    { id: "tm_demo_2", name: "Kojo Annan", email: "kojo@amas-mart.example.com", role: "Admin", status: "active" },
    { id: "tm_demo_3", name: "Esi Owusu", email: "esi@amas-mart.example.com", role: "Viewer", status: "invited" },
  ];
}
