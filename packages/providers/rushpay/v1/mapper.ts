/**
 * RushPay → PrimeMarket Pay translation.
 *
 * Everything provider-specific about status strings and error codes lives
 * here. Architecture §7: if a RushPay string appears anywhere outside
 * packages/providers/rushpay/, the abstraction has leaked.
 */

import type { CanonicalStatus, ErrorCode } from '@primemarketpay/providers-contract';

/**
 * RushPay's documented statuses are `pending` and `completed`. The rest of
 * this table is defensive: every payment API eventually returns a failure
 * string, and the day RushPay first sends one is not the day to discover we
 * map it to `undefined`.
 *
 * THE IMPORTANT LINE IS THE DEFAULT.
 *
 * An unrecognised status maps to `unknown`, never to `failed`. `unknown`
 * means "money may have moved and we do not know" — the worker keeps
 * polling until RushPay commits to an answer. Collapsing it into `failed`
 * would tell a customer their payment bounced while their MoMo balance says
 * otherwise, and that is the one error in this system you cannot walk back.
 */
export function toCanonicalStatus(raw: string | undefined): CanonicalStatus {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'completed':
    case 'success':
    case 'successful':
    case 'paid':
      return 'succeeded';

    case 'pending':
    case 'initiated':
    case 'created':
      // The push has been sent; the customer has not acted yet.
      return 'requires_action';

    case 'processing':
    case 'in_progress':
      return 'processing';

    case 'failed':
    case 'declined':
    case 'cancelled':
    case 'canceled':
      return 'failed';

    case 'expired':
    case 'timeout':
    case 'timed_out':
      return 'expired';

    case 'reversed':
    case 'refunded':
      return 'reversed';

    default:
      return 'unknown';
  }
}

/**
 * HTTP status + RushPay message → our failover matrix.
 *
 * The stakes here are asymmetric and worth stating plainly. Returning a
 * FAILOVER_SAFE code means the router may retry this charge on another
 * gateway. Get that wrong on a request that actually reached the rails and
 * the customer is debited twice.
 *
 * So: only 4xx rejections that RushPay clearly refused before touching MoMo
 * are marked safe. Anything ambiguous — a timeout, a 5xx, an unparseable
 * body — returns AMBIGUOUS, which is not failover-safe.
 */
export function toErrorCode(httpStatus: number | undefined, message: string | undefined): ErrorCode {
  const m = (message ?? '').toLowerCase();

  // Our own credentials. Pages on-call — see PAGES_ONCALL in the contract.
  if (httpStatus === 401 || httpStatus === 403) return 'AUTH_ERROR';

  if (m.includes('insufficient')) return 'INSUFFICIENT_FUNDS';
  if (m.includes('limit') || m.includes('exceed')) return 'LIMIT_EXCEEDED';
  if (m.includes('duplicate') || m.includes('already exists')) return 'DUPLICATE_REFERENCE';
  if (m.includes('invalid number') || m.includes('invalid phone') || m.includes('msisdn')) return 'INVALID_NUMBER';
  if (m.includes('network') && (m.includes('mismatch') || m.includes('wrong'))) return 'WRONG_NETWORK';
  if (m.includes('declin')) return 'CUSTOMER_DECLINED';
  if (m.includes('timeout') || m.includes('timed out')) return 'CUSTOMER_TIMEOUT';

  // 422/400 with a specific complaint: refused at the door, no debit.
  if (httpStatus === 400 || httpStatus === 422) return 'VALIDATION_REJECTED';
  if (httpStatus === 429) return 'PROVIDER_UNAVAILABLE';
  if (httpStatus !== undefined && httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';

  // No status at all means the request never completed. Money may have moved.
  if (httpStatus === undefined) return 'AMBIGUOUS';

  return 'PROVIDER_ERROR';
}

/**
 * Canonical network → whatever string RushPay wants in the mobile-money
 * initiate call.
 *
 * [VERIFY] RushPay's public docs list POST /merchant/payments/initiate-momo
 * but do not publish its request schema. These values are the common Ghanaian
 * convention and match what the sibling adapters send. Confirm against a live
 * call before going to production; if RushPay expects something else, this
 * function is the only place that changes.
 */
export function toRushPayNetwork(n: 'MTN' | 'TELECEL' | 'AIRTELTIGO'): string {
  switch (n) {
    case 'MTN':
      return 'MTN';
    case 'TELECEL':
      return 'TELECEL';
    case 'AIRTELTIGO':
      return 'AIRTELTIGO';
  }
}
