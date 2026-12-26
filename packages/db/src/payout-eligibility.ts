/**
 * Next-day payout eligibility (owner order, 2026-12-26).
 *
 * Money collected on day D (Africa/Accra calendar) is NOT
 * payout-eligible on day D. It opens on day D+1. Accra runs UTC+0
 * year-round (no DST), so Accra midnight is UTC midnight and no
 * timezone conversion is needed — the same fact auto-withdrawal
 * relies on.
 *
 * Every payout additionally needs an admin authorization before
 * the Paystack transfer is sent (see the authorize endpoint in
 * packages/api/src/admin.ts). Eligibility answers WHEN money may
 * move; authorization answers WHO released it. Both gates must
 * pass, in that order.
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';

/** Start of the Accra calendar day containing `now`. */
export function accraDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * When money settled at `settledAt` becomes payout-eligible:
 * the start of the NEXT Accra day. Settled 23:59 → opens one
 * minute later; settled 00:01 → opens ~24h later. The rule is
 * calendar-day based, exactly as ordered ("payout is the next
 * day"), not a rolling 24-hour hold.
 */
export function payoutEligibleAt(settledAt: Date): Date {
  return new Date(accraDayStart(settledAt).getTime() + 86_400_000);
}

export function isPayoutEligible(eligibleAt: Date | null, now: Date): boolean {
  return eligibleAt == null || eligibleAt.getTime() <= now.getTime();
}

export interface PayoutBuckets {
  /** Ready in the payout account, settled yesterday or before,
   *  not reserved by an open payout. This is what can be paid. */
  availableMinor: bigint;
  /** Today's collections still held by the next-day rule. */
  pendingOpensTomorrowMinor: bigint;
  /** Authorized / in-flight payout amounts. */
  processingMinor: bigint;
  /** When today's money opens (tomorrow, Accra midnight). */
  opensAt: Date;
}

/**
 * Bucket a merchant's money for display + gating.
 *
 * `todayCollectedMinor` is what landed in merchant_payable from
 * today's collections. FIFO: today's money is the NEWEST, so it
 * is locked first — if part of it still sits in the main
 * (payable) balance, the payout account's older money stays
 * available; only the part of today's money already moved into
 * the payout account locks payout-account funds.
 */
export function payoutBuckets(input: {
  payableMinor: bigint;
  payoutMinor: bigint;
  todayCollectedMinor: bigint;
  reservedMinor: bigint;
  processingMinor: bigint;
  now: Date;
}): PayoutBuckets {
  const { payableMinor, payoutMinor, todayCollectedMinor, reservedMinor } = input;
  const lockedInPayout = todayCollectedMinor > payableMinor
    ? (todayCollectedMinor - payableMinor > payoutMinor ? payoutMinor : todayCollectedMinor - payableMinor)
    : 0n;
  const available = payoutMinor - reservedMinor - lockedInPayout;
  const totalFunds = payableMinor + payoutMinor - reservedMinor;
  const pending = todayCollectedMinor > totalFunds ? (totalFunds > 0n ? totalFunds : 0n) : todayCollectedMinor;
  return {
    availableMinor: available > 0n ? available : 0n,
    pendingOpensTomorrowMinor: pending > 0n ? pending : 0n,
    processingMinor: input.processingMinor,
    opensAt: payoutEligibleAt(input.now),
  };
}

/**
 * What landed in merchant_payable from TODAY's collections
 * (Accra day). Read from the ledger: collection journal entries
 * crediting merchant_payable. Moves into the payout account
 * credit merchant_payout, not payable, so they never count here;
 * a failed-payout reversal credits merchant_payout too (that
 * money is old, already eligible). Fail-soft to 0 pre-ledger —
 * the authorize gate re-checks with the same helper.
 */
export async function todayCollectedMinor(
  sql: NeonQueryFunction<false, false>,
  merchantId: string,
  mode: string,
  currency: string,
  now: Date,
): Promise<bigint> {
  try {
    const [row] = (await sql`
      SELECT COALESCE(SUM(p.amount_minor), 0)::text AS total
      FROM postings p
      JOIN journal_entries je ON je.id = p.entry_id
      JOIN ledger_accounts la ON la.id = p.account_id
      WHERE la.merchant_id = ${merchantId}::uuid
        AND la.code = 'merchant_payable'
        AND la.currency = ${currency}
        AND la.mode = ${mode}::api_mode
        AND p.direction = 'credit'
        AND je.idempotency_key LIKE 'collection_succeeded:%'
        AND je.occurred_at >= ${accraDayStart(now).toISOString()}::timestamptz
    `) as unknown as Array<{ total: string }>;
    return BigInt(row?.total ?? '0');
  } catch {
    return 0n;
  }
}
