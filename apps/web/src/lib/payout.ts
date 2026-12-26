/**
 * Next-day payout rule (owner order, 26 Dec 2026): today's
 * collections open tomorrow (Africa/Accra), and an admin
 * authorizes every payout before any Paystack transfer.
 *
 * Everything here reads defensively — the API contract adds
 * `payoutEligibility` to GET /v1/me, `eligibleAt` to payout rows
 * and pending-tomorrow fields to admin readiness, but an older
 * payload missing them must render plainly, never crash.
 */

export const PAYOUT_RULE = "Payouts are next day and need admin authorization.";

export interface PayoutEligibility {
  availableMinor: string;
  pendingOpensTomorrowMinor: string;
  processingMinor: string;
  opensAt: string | null;
  rule: string;
}

type Raw = Record<string, unknown> | null | undefined;

const asRaw = (v: unknown): Raw =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function pick(raw: Raw, ...names: string[]): unknown {
  if (!raw) return undefined;
  for (const n of names) if (raw[n] !== undefined && raw[n] !== null) return raw[n];
  return undefined;
}

/** Minor units as a non-negative integer string, whatever arrived. */
export function minorString(v: unknown, fallback = "0"): string {
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    const n = BigInt(v.trim());
    return (n < 0n ? 0n : n).toString();
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(Math.max(0, Math.floor(v)));
  if (typeof v === "bigint") return (v < 0n ? 0n : v).toString();
  return fallback;
}

export function minorNumber(v: unknown): number {
  const n = Number(minorString(v));
  return Number.isFinite(n) ? n : 0;
}

const isoOrNull = (v: unknown): string | null =>
  typeof v === "string" && !Number.isNaN(new Date(v).getTime()) ? v : null;

/** Tomorrow at Accra midnight, as an ISO instant (Accra is GMT+0). */
export function tomorrowAccraIso(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Accra", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day") + 1)).toISOString();
}

/**
 * Normalize GET /v1/me's payoutEligibility (camel or snake).
 * `fallbackAvailableMinor` is the payout-account balance, used
 * only when the field is absent (older backend).
 */
export function normalizeEligibility(me: unknown, fallbackAvailableMinor = "0"): PayoutEligibility {
  const root = asRaw(me);
  const e = asRaw(pick(root, "payoutEligibility", "payout_eligibility"));
  return {
    availableMinor: minorString(
      pick(e, "availableMinor", "available_minor", "readyMinor", "ready_minor"),
      minorString(fallbackAvailableMinor),
    ),
    pendingOpensTomorrowMinor: minorString(
      pick(e, "pendingOpensTomorrowMinor", "pending_opens_tomorrow_minor", "pendingTomorrowMinor", "pending_tomorrow_minor"),
    ),
    processingMinor: minorString(pick(e, "processingMinor", "processing_minor")),
    opensAt: isoOrNull(pick(e, "opensAt", "opens_at")) ?? tomorrowAccraIso(),
    rule: typeof pick(e, "rule") === "string" && (pick(e, "rule") as string).trim()
      ? (pick(e, "rule") as string)
      : PAYOUT_RULE,
  };
}

/** eligibleAt / eligible_at off any payout row or response. */
export function eligibleAtOf(row: unknown): string | null {
  return isoOrNull(pick(asRaw(row), "eligibleAt", "eligible_at", "eligibleOn", "eligible_on"));
}

/** "Sun 27 Dec 2026" in Accra time; null-safe. */
export function fmtAccraDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    timeZone: "Africa/Accra", weekday: "short", day: "numeric", month: "short", year: "numeric",
  });
}

export const isAwaitingAuthorization = (status: string | null | undefined): boolean =>
  status === "awaiting_authorization" || status === "pending";

/** Plain status label — legacy `pending` reads as what it now is. */
export function payoutStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "awaiting_authorization":
    case "pending":
      return "awaiting authorization";
    case "approved":
    case "processing":
    case "sending":
      return "processing";
    case "paid":
    case "completed":
    case "succeeded":
    case "disbursed":
      return "paid";
    case "rejected":
      return "rejected";
    case "failed":
      return "failed";
    case "unknown":
      return "unknown";
    default:
      return (status ?? "unknown").replace(/_/g, " ");
  }
}

/** "•••• 1001" — destination masked to its last 4 digits. */
export function maskAccount(account: string | null | undefined): string {
  const digits = (account ?? "").replace(/\D/g, "");
  if (digits.length <= 4) return digits ? `•••• ${digits}` : "••••";
  return `•••• ${digits.slice(-4)}`;
}

/** True when an eligible date is still in the future. */
export function notYetEligible(eligibleAt: string | null | undefined, now = Date.now()): boolean {
  if (!eligibleAt) return false;
  const t = new Date(eligibleAt).getTime();
  return !Number.isNaN(t) && t > now;
}
