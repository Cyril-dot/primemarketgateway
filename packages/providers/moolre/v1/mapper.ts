/**
 * Moolre ⇄ PrimeMarket Pay canonical mapping.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * VERIFIED — 2026-08-18, against the official Moolre API Postman collection
 * (docs.moolre.com endpoint catalogue, user-supplied). NOT against a live
 * sandbox call yet — the collection gives exact field names, header names,
 * and real example request/response bodies for every endpoint used here,
 * which is what every mapping below is now built from. What is NOT yet
 * confirmed by an actual round trip is called out explicitly, per item,
 * below and in index.ts — this is materially better-grounded than the
 * original version of this file, but "matches the docs" and "verified
 * against a live sandbox response" are still two different claims. Do the
 * latter before real money moves through this.
 * ─────────────────────────────────────────────────────────────────────────
 */

import type { CanonicalStatus, Network } from '@primemarketpay/providers-contract';

/**
 * Channel codes for COLLECTIONS (`POST /open/transact/payment`).
 *
 * From the collection's own request notes for "Mobile Money Collection":
 * `channel: 13=MTN, 6=Telecel, 7=AT`.
 *
 * These are DIFFERENT from the transfer/payout channel codes below — Moolre
 * uses two separate code spaces for the two products, confirmed by the
 * example bodies (collection example uses `"channel": "13"`, transfer/
 * validate examples use `"channel": "1"` for the same MTN case). Do not
 * reuse one map for both directions; that was an easy mistake to make and
 * the two constants below exist specifically so it isn't made silently.
 */
export function toMoolreCollectionChannel(n: Network): string {
  switch (n) {
    case 'MTN':
      return '13';
    case 'TELECEL':
      return '6';
    case 'AIRTELTIGO':
      return '7';
  }
}

/**
 * Channel codes for TRANSFERS / PAYOUTS (`POST /open/transact/transfer`,
 * `POST /open/transact/validate`).
 *
 * From the collection's request notes: `channel: 1=MTN, 6=Telecel, 7=AT,
 * 2=Instant Bank Transfer`. `2` (bank) is handled separately in index.ts
 * since a bank payout also requires `sublistid` (the bank code from the
 * Data endpoint), which a mobile money payout does not.
 */
export function toMoolreTransferChannel(n: Network): string {
  switch (n) {
    case 'MTN':
      return '1';
    case 'TELECEL':
      return '6';
    case 'AIRTELTIGO':
      return '7';
  }
}

export const MOOLRE_BANK_TRANSFER_CHANNEL = '2';

const INBOUND_NETWORK: Record<string, Network> = {
  MTN: 'MTN',
  MTN_MOMO: 'MTN',
  TELECEL: 'TELECEL',
  VODAFONE: 'TELECEL',
  VOD: 'TELECEL',
  AIRTELTIGO: 'AIRTELTIGO',
  AIRTEL_TIGO: 'AIRTELTIGO',
  AT: 'AIRTELTIGO',
  TIGO: 'AIRTELTIGO',
  AIRTEL: 'AIRTELTIGO',
};

export function fromMoolreNetwork(raw: string | undefined | null): Network | null {
  if (!raw) return null;
  return INBOUND_NETWORK[raw.trim().toUpperCase()] ?? null;
}

/**
 * `txstatus` → canonical, for the `data.txstatus` field returned by
 * `/open/transact/status` and carried in webhook payloads.
 *
 * CONFIRMED from real example bodies in the collection: `txstatus: 1` on a
 * successful collection AND a successful transfer (both "Payment Status"
 * and "Transfer Status" examples show `"txstatus": 1` alongside
 * `"message": "Transaction Successful"`).
 *
 * NOT shown anywhere in the collection: what `txstatus` looks like for a
 * failed or still-pending transaction — every example response in the
 * collection is a success case. `0`/`2` below are kept as pending/failed
 * guesses (consistent with the `status: 0=Pending, 1=Successful, 2=Failed`
 * legend documented on the *List Transactions* endpoint, the one place in
 * this collection that does spell out a 0/1/2 scheme) — but that legend is
 * for a *different* field (`status`, a transaction filter) on a *different*
 * endpoint, not confirmed to be the same enum as `txstatus`. Anything that
 * doesn't cleanly parse falls through to `unknown` rather than being
 * guessed at as failed — guessing "failed" wrongly is the one mistake that
 * tells a customer their money vanished when it may not have.
 */
export function toCanonicalStatus(raw: string | number | undefined | null): CanonicalStatus {
  if (raw === undefined || raw === null || raw === '') return 'unknown';

  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isNaN(n)) {
    switch (n) {
      case 1:
        return 'succeeded'; // confirmed by real example responses
      case 0:
        return 'processing'; // inferred from the List Transactions status legend — not confirmed for txstatus specifically
      case 2:
        return 'failed'; // inferred from the same legend — not confirmed for txstatus specifically
      default:
        return 'unknown';
    }
  }
  return 'unknown';
}

/**
 * Envelope `status` (top-level request-accepted/rejected flag, distinct
 * from `data.txstatus` above) → boolean.
 *
 * CONFIRMED the field is inconsistently typed across real examples: a plain
 * number (`"status": 1`) in most responses, but a STRING (`"status": "1"`
 * on a successful transfer, `"status": "0"` on a rejected duplicate-
 * reference collection) in others. Both are handled here — comparing after
 * coercion to string, so `1`, `"1"`, and similar all match the same way,
 * and neither flavour is silently mishandled depending on which endpoint
 * happens to send it.
 */
export function envelopeAccepted(status: unknown): boolean {
  return String(status).trim() === '1';
}

/** Best-effort HTTP-status → PrimeMarket Pay error code. CONFIRMED the collection uses real HTTP status codes for rejections (400 on validation/duplicate-ref, 401 on auth) rather than always-200. */
export function toErrorCode(httpStatus: number, _message: string): 'AUTH_ERROR' | 'VALIDATION_REJECTED' | 'PROVIDER_UNAVAILABLE' | 'PROVIDER_ERROR' {
  if (httpStatus === 401 || httpStatus === 403) return 'AUTH_ERROR';
  if (httpStatus === 400 || httpStatus === 422) return 'VALIDATION_REJECTED';
  // 429 (rate limited) and 5xx both mean "back off and retry, no debit
  // happened" — PROVIDER_UNAVAILABLE is the contract's code for exactly
  // that (see FAILOVER_SAFE in @primemarketpay/providers-contract); there is no
  // separate RATE_LIMITED value in the ErrorCode union.
  if (httpStatus === 429 || httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';
  return 'PROVIDER_ERROR';
}
