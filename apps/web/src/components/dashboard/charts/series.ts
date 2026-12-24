/**
 * Series derivation for the dashboard charts.
 *
 * Everything here is built from responses the API already serves:
 *
 *   GET /me/stats?days=N  -> daily aggregates + method breakdown,
 *                            an endpoint that exists specifically so
 *                            charts are NOT derived client-side from
 *                            the capped 100-row /me/payments list
 *                            (which would silently under-report the
 *                            moment a merchant passes 100 charges).
 *   GET /me/payments      -> latest 100 charges (activity feed only)
 *   GET /me/payouts       -> latest 50 payout requests
 *
 * Amounts stay in minor units end to end. Cross-currency sums are
 * never produced: every series is built for ONE currency, because a
 * cedi total and a naira total added together is a number in no
 * currency at all.
 */

export interface DailyRow {
  day: string; // "2026-10-07"
  currency: string;
  succeeded_count: number;
  failed_count: number;
  succeeded_minor: string;
}

export interface MethodRow {
  method: string;
  currency: string;
  count: number;
  total_minor: string;
}

export interface StatsResponse {
  days: number;
  daily: DailyRow[];
  methodBreakdown: MethodRow[];
}

export interface DayPoint {
  day: string;
  label: string; // "7 Oct"
  volumeMinor: number;
  succeeded: number;
  failed: number;
}

/** Every currency that appears in a stats response, GHS first. */
export function statsCurrencies(stats: StatsResponse | null): string[] {
  if (!stats) return ["GHS"];
  const seen = new Set<string>();
  for (const r of stats.daily) seen.add(r.currency);
  for (const r of stats.methodBreakdown) seen.add(r.currency);
  const list = [...seen];
  list.sort((a, b) => (a === "GHS" ? -1 : b === "GHS" ? 1 : a.localeCompare(b)));
  return list.length ? list : ["GHS"];
}

function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function dayLabel(key: string): string {
  const [, m, d] = key.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d} ${months[(m ?? 1) - 1]}`;
}

/**
 * A gap-filled daily series for one currency: exactly `days` points,
 * oldest first, ending today. Days the API has no row for are real
 * zeros (no charges), not missing data.
 */
export function fillDaily(daily: DailyRow[], currency: string, days: number): DayPoint[] {
  const byDay = new Map<string, DailyRow>();
  for (const r of daily) if (r.currency === currency) byDay.set(r.day, r);
  const out: DayPoint[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    const key = dayKey(d);
    const row = byDay.get(key);
    out.push({
      day: key,
      label: dayLabel(key),
      volumeMinor: row ? Number(row.succeeded_minor) : 0,
      succeeded: row?.succeeded_count ?? 0,
      failed: row?.failed_count ?? 0,
    });
  }
  return out;
}

export interface WindowTotals {
  volumeMinor: number;
  succeeded: number;
  failed: number;
  /** succeeded / (succeeded + failed), or null when nothing was attempted. */
  rate: number | null;
}

export function windowTotals(points: DayPoint[]): WindowTotals {
  let volumeMinor = 0, succeeded = 0, failed = 0;
  for (const p of points) {
    volumeMinor += p.volumeMinor;
    succeeded += p.succeeded;
    failed += p.failed;
  }
  const attempts = succeeded + failed;
  return { volumeMinor, succeeded, failed, rate: attempts > 0 ? succeeded / attempts : null };
}

/* ── Method / network taxonomy ─────────────────────────────────────────── */

export interface MethodMeta { label: string; color: string }

const METHOD_META: Record<string, MethodMeta> = {
  // Mobile money wears MTN yellow: MTN is the network the overwhelming
  // majority of Ghanaian MoMo volume runs on, and it is the colour a
  // merchant already associates with "MoMo" at a glance.
  mobile_money: { label: "Mobile money", color: "#FFCC00" },
  card: { label: "Card", color: "#0A7C42" },
  bank_transfer: { label: "Bank transfer", color: "#D92D20" },
  ussd: { label: "USSD", color: "#34B578" },
};

export function methodMeta(method: string): MethodMeta {
  return METHOD_META[method] ?? { label: method.replace(/_/g, " "), color: "#7A8A80" };
}

/**
 * The networks' own identity colours. These are deliberately NOT
 * PrimeMarket Pay palette colours: a merchant recognises their MTN /
 * Telecel / AT traffic by the networks' own branding, the same
 * reason the checkout page shows them untouched.
 */
export function networkColor(network: string | null): string | null {
  if (!network) return null;
  const k = network.toUpperCase().replace(/[^A-Z]/g, "");
  if (k.startsWith("MTN")) return "#FFCC00";
  if (k.startsWith("TELECEL") || k.startsWith("VODAFONE")) return "#E4002B";
  if (k.startsWith("AIRTEL") || k === "AT") return "#00A0DC";
  return null;
}

/** Normalised network key for the logo component: MTN / TELECEL / AIRTEL / AT. */
export function networkKey(network: string | null): "MTN" | "TELECEL" | "AIRTEL" | "AT" | null {
  if (!network) return null;
  const k = network.toUpperCase().replace(/[^A-Z]/g, "");
  if (k.startsWith("MTN")) return "MTN";
  if (k.startsWith("TELECEL") || k.startsWith("VODAFONE")) return "TELECEL";
  if (k.startsWith("AIRTEL")) return "AIRTEL";
  if (k === "AT") return "AT";
  return null;
}

export interface MethodSlice { method: string; label: string; color: string; count: number; totalMinor: number }

/** Method mix for ONE currency, largest volume first. */
export function methodSlices(breakdown: MethodRow[], currency: string): MethodSlice[] {
  const byMethod = new Map<string, MethodSlice>();
  for (const r of breakdown) {
    if (r.currency !== currency) continue;
    const meta = methodMeta(r.method);
    const cur = byMethod.get(r.method) ?? { method: r.method, ...meta, count: 0, totalMinor: 0 };
    cur.count += r.count;
    cur.totalMinor += Number(r.total_minor);
    byMethod.set(r.method, cur);
  }
  return [...byMethod.values()].sort((a, b) => b.totalMinor - a.totalMinor);
}

/** "just now" / "4m ago" / "2h ago" / "7 Oct" for the activity feed. */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime();
  const diff = Math.max(0, now.getTime() - then);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
