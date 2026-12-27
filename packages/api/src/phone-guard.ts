/**
 * Ghana phone normalisation. Owner order 2026-12-27: NO number
 * block of any kind — no failure blockade, no in-flight wait. The
 * same number may start a new payment at any time; idempotency
 * keys and per-intent references still prevent double credit.
 * This module only canonicalises numbers for lookup/logging.
 */

/**
 * Canonical form for a Ghana number: the international 233… form,
 * so 024…, +23324… and 23324… are the same number (mirrors the GH
 * rule in @primemarketpay/providers-shared msisdn.normalise).
 * Returns null when there is no usable number.
 */
export function normaliseGhPhone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const d = raw.replace(/[^\d+]/g, "").replace(/^\+/, "");
  let local: string | null = null;
  if (d.startsWith("233") && d.length === 12) local = d.slice(3);
  else if (d.startsWith("0") && d.length === 10) local = d.slice(1);
  else if (d.length === 9) local = d;
  if (local) return `233${local}`;
  const digits = d.replace(/\D/g, "");
  return digits.length >= 7 ? digits : null;
}
