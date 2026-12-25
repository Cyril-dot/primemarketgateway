/**
 * Paystack field mapping — canonical <-> Paystack, in one place.
 *
 * Documented endpoints only (paystack.com/docs, checked 2026-12-25):
 *   POST /charge                       Ghana MoMo direct charge (pay_offline)
 *   POST /charge/submit_otp            OTP step, if Paystack ever asks
 *   POST /transaction/initialize       hosted checkout (card / bank_transfer)
 *   GET  /transaction/verify/:ref      collection truth
 *   POST /refund                       native refund
 *   GET  /balance                      test connection / float
 *   POST /transferrecipient            payout recipient (mobile_money | ghipss)
 *   POST /transfer                     payout (source: balance, currency GHS)
 *   POST /transfer/finalize_transfer   OTP confirmation when enabled
 *   GET  /transfer/verify/:ref         payout truth
 *   GET  /bank?country=ghana&type=...  bank / telco codes
 *
 * Amounts are pesewas (minor units) everywhere on the wire — the
 * same unit as our canonical Money, so no conversion ever happens.
 */

import type { CanonicalStatus, Network } from '@primemarketpay/providers-contract';

export const PAYSTACK_DEFAULT_BASE_URL = 'https://api.paystack.co';

/** /charge mobile_money.provider codes are LOWERCASE (mtn/vod/atl). */
export function toPaystackChargeProvider(n: Network): string {
  return n === 'MTN' ? 'mtn' : n === 'TELECEL' ? 'vod' : 'atl';
}

/** /transferrecipient bank_code for MoMo is UPPERCASE (MTN/VOD/ATL) — opposite case, documented. */
export function toPaystackRecipientBankCode(n: Network): string {
  return n === 'MTN' ? 'MTN' : n === 'TELECEL' ? 'VOD' : 'ATL';
}

/**
 * Paystack transaction references may only contain alphanumerics
 * and `-`, `.`, `=`. Our merchant references can carry underscores
 * and other characters, so the wire reference is sanitised here —
 * deterministically, so a retry presents the SAME reference and
 * Paystack dedupes instead of double-charging. The sanitised value
 * is what we store as provider_ref and what webhooks echo back.
 */
export function paystackReference(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9\-=.]/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'pm-payment';
}

/**
 * Transfer references: lowercase a-z, 0-9, `-`, `_`, min 16 chars
 * (documented). Deterministic from our payout reference so a
 * retry after a timeout replays the same transfer, never a second
 * credit.
 */
export function paystackTransferReference(raw: string): string {
  let cleaned = raw.toLowerCase().replace(/[^a-z0-9\-_]/g, '-').replace(/-{2,}/g, '-').replace(/^-|-$/g, '');
  if (cleaned.length < 16) cleaned = `pm-payout-${cleaned}`.padEnd(16, '0');
  return cleaned.slice(0, 100);
}

/** Ghana MSISDN -> local 0-form Paystack documents for MoMo (0551234987). */
export function toLocalMsisdn(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (/^233\d{9}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^0\d{9}$/.test(digits)) return digits;
  if (/^\d{9}$/.test(digits)) return `0${digits}`;
  return null;
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** Paystack envelope: { status: boolean, message: string, data: {...} }. */
export function envelope(json: unknown): { ok: boolean; message: string; data: Record<string, unknown> } {
  const body = asRecord(json);
  return {
    ok: body.status === true,
    message: str(body.message) ?? 'Paystack returned no message',
    data: asRecord(body.data),
  };
}

/**
 * Transaction status (verify + charge.success data.status):
 * success | failed | abandoned | ongoing | pending | processing |
 * queued | timeout | reversed. Only `success` is money.
 * `abandoned` = the customer left hosted checkout without paying —
 * expired, not failed, so a retry is a fresh charge.
 */
export function transactionStatusToCanonical(s: unknown): CanonicalStatus {
  switch (str(s)) {
    case 'success': return 'succeeded';
    case 'failed': return 'failed';
    case 'abandoned': return 'expired';
    case 'reversed': return 'reversed';
    case 'timeout': return 'unknown';
    case 'ongoing':
    case 'pending':
    case 'processing':
    case 'queued':
      return 'processing';
    default: return 'unknown';
  }
}

/**
 * Charge API status (POST /charge data.status): pay_offline is the
 * documented Ghana MoMo state — prompt on the handset, authorise
 * within 180 seconds. send_otp/send_pin/send_phone/send_birthday/
 * send_address/open_url are the generic documented action states.
 */
export function chargeStatusToCanonical(s: unknown): CanonicalStatus {
  switch (str(s)) {
    case 'success': return 'succeeded';
    case 'failed': return 'failed';
    case 'timeout': return 'unknown';
    case 'pay_offline':
    case 'send_otp':
    case 'send_pin':
    case 'send_phone':
    case 'send_birthday':
    case 'send_address':
    case 'open_url':
      return 'requires_action';
    case 'pending': return 'processing';
    default: return 'unknown';
  }
}

/**
 * Transfer status: pending | otp | success | failed | reversed |
 * abandoned | blocked | rejected | received. `otp` means the
 * transfer exists but waits for the business OTP — processing,
 * never failed, never resent blind.
 */
export function transferStatusToCanonical(s: unknown): CanonicalStatus {
  switch (str(s)) {
    case 'success': return 'succeeded';
    case 'failed':
    case 'abandoned':
    case 'blocked':
    case 'rejected':
      return 'failed';
    case 'reversed': return 'reversed';
    case 'pending':
    case 'otp':
    case 'received':
    case 'processing':
      return 'processing';
    default: return 'unknown';
  }
}

/** Refund status: pending | processing | processed | failed | needs-attention. */
export function refundStatusToCanonical(s: unknown): CanonicalStatus {
  switch (str(s)) {
    case 'processed': return 'succeeded';
    case 'failed': return 'failed';
    case 'pending':
    case 'processing':
    case 'needs-attention':
      return 'processing';
    default: return 'unknown';
  }
}

/** Mode from the secret-key prefix: sk_test_ / sk_live_ (documented). */
export function modeFromSecretKey(secretKey: string | undefined): 'test' | 'live' | null {
  if (!secretKey) return null;
  if (secretKey.startsWith('sk_test_')) return 'test';
  if (secretKey.startsWith('sk_live_')) return 'live';
  return null;
}
