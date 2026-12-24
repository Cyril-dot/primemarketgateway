/**
 * BluPay Africa ⇄ PrimeMarket Pay canonical mapping.
 *
 * Everything in this file is derived from EXECUTED evidence against
 * BluPay's staging and production APIs on 2026-10-14 (full staging suite
 * + a live GHS 1.00 production collection, reference BP0REt2JOY7ea),
 * cross-checked against the provider's public docs
 * (blupay-africa.gitbook.io/blupay-africa-docs) — never from docs alone:
 *
 *   - Success bodies are HTTP 200 `{ status: "success", message, data }`;
 *     business failures arrive as HTTP 4xx `{ message, error, statusCode }`
 *     (e.g. 403 "Access denied: Unauthorized Merchant/Service" from the
 *     production IP-whitelist gate, before credentials are even checked).
 *   - A collection's `data` carries BOTH spellings of its state —
 *     `transactionStatus` and `status` — with values "pending" /
 *     "successful" / "failed", plus `transactionReference` (the BP…
 *     handle status is fetched by) and our `clientTransactionRef` echoed.
 *   - Amounts on responses are the NET of BluPay's fee (a GHS 1.00
 *     collection reports amount 0.98 alongside grossAmount "1.00"), so —
 *     the same rule the LibertePay adapter follows — no amount is ever
 *     read back into a StatusResult; it would trip the poller's
 *     amount-mismatch escalation on every settled charge.
 */

import { createHash } from 'node:crypto';
import type { CanonicalStatus, ErrorCode, Network } from '@primemarketpay/providers-contract';

/** The BluPay envelope every API response arrives in. */
export interface BluPayEnvelope<T = Record<string, unknown>> {
  readonly status?: string;
  readonly message?: string;
  readonly error?: string;
  readonly statusCode?: number;
  readonly data?: T;
}

/* ------------------------------------------------------------------ *
 * Processors
 * ------------------------------------------------------------------ */

/** BluPay's processor spellings for the canonical Ghana networks. */
export function toProcessor(n: Network): string {
  switch (n) {
    case 'MTN':
      return 'mtn';
    case 'TELECEL':
      return 'telecel';
    case 'AIRTELTIGO':
      return 'airtel';
  }
}

const PROCESSORS: ReadonlySet<string> = new Set(['mtn', 'telecel', 'airtel']);

export function isProcessor(s: unknown): s is string {
  return typeof s === 'string' && PROCESSORS.has(s);
}

/* ------------------------------------------------------------------ *
 * PRIMEMARKETPAY references
 *
 * The platform reference scheme (identical construction to the
 * LibertePay adapter's — the two providers' charges live in different
 * tables here, but a reference means the same thing everywhere in
 * PrimeMarket Pay): `PRIMEMARKETPAY` + 12 uppercase base36 characters, DERIVED from
 * the seed (SHA-256 rendered base36) rather than drawn at random, so a
 * re-submitted charge re-derives the SAME reference. The reference rides
 * to BluPay as BOTH `clientTransactionRef` and the `x-idempotency-key`
 * header (applied by the chain's BluPay leg), and BluPay's own
 * idempotency dedupes a retry instead of double-debiting the customer.
 * ------------------------------------------------------------------ */

export function mintPrimeMarketPayReference(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  let value = 0n;
  for (const b of digest.subarray(0, 10)) value = (value << 8n) | BigInt(b);
  const rendered = value.toString(36).toUpperCase().padStart(16, '0');
  return `PRIMEMARKETPAY${rendered.slice(-12)}`;
}

export function isPrimeMarketPayReference(s: string): boolean {
  return /^PRIMEMARKETPAY[A-Z0-9]{12}$/.test(s);
}

/* ------------------------------------------------------------------ *
 * Status mapping
 * ------------------------------------------------------------------ */

/**
 * A BluPay transaction payload → canonical. Reads `transactionStatus`
 * first, then `status` (both spellings observed on the same object):
 *
 *   "successful" → succeeded     "pending" → processing
 *   "failed"     → failed
 *
 * Anything else is `unknown`, never `failed` — an unrecognised shape is
 * a reason to keep asking, not to declare the money gone.
 */
export function toCanonicalStatus(data: Record<string, unknown> | undefined | null): CanonicalStatus {
  if (!data) return 'unknown';
  const raw = String(data.transactionStatus ?? data.status ?? '').trim().toLowerCase();
  switch (raw) {
    case 'successful':
    case 'success':
      return 'succeeded';
    case 'pending':
    case 'processing':
      return 'processing';
    case 'failed':
    case 'failure':
      return 'failed';
    default:
      return 'unknown';
  }
}

/* ------------------------------------------------------------------ *
 * Error mapping
 * ------------------------------------------------------------------ */

/**
 * BluPay failure (HTTP status + message) → canonical ErrorCode.
 * Message-first, from observed responses:
 *
 *   "Insufficient Balance"      → INSUFFICIENT_FUNDS (the payout wallet
 *                                 float is short; no debit occurred)
 *   403 "Access denied:
 *    Unauthorized Merchant/
 *    Service"                    → AUTH_ERROR (production IP-whitelist /
 *                                 merchant-activation gate — OUR config,
 *                                 checked before credentials)
 *   401 "Unauthorized"          → AUTH_ERROR
 *   duplicate / idempotency     → DUPLICATE_REFERENCE (the first attempt
 *                                 may be live — query it, never re-issue)
 *   400                         → VALIDATION_REJECTED (field validation,
 *                                 refused before the rails)
 *   anything else               → PROVIDER_ERROR
 */
export function toErrorCode(httpStatus: number, message: string | undefined): ErrorCode {
  const msg = (message ?? '').toLowerCase();
  if (msg.includes('insufficient')) return 'INSUFFICIENT_FUNDS';
  if (msg.includes('duplicate') || msg.includes('idempotency')) return 'DUPLICATE_REFERENCE';
  if (msg.includes('access denied') || msg.includes('unauthorized') || msg.includes('unauthenticated')) return 'AUTH_ERROR';
  if (httpStatus === 401 || httpStatus === 403) return 'AUTH_ERROR';
  if (httpStatus === 400) return 'VALIDATION_REJECTED';
  return 'PROVIDER_ERROR';
}
