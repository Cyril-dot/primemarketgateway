/**
 * NALOPAY ⇄ PrimeMarket Pay canonical mapping.
 *
 * Network values confirmed from official Nalo docs:
 *   network field: "MTN", "AT", "TELECEL"
 */

import type { CanonicalStatus, Network, ErrorCode } from '@primemarketpay/providers-contract';

export function toNaloNetwork(n: Network): 'MTN' | 'AT' | 'TELECEL' {
  switch (n) {
    case 'MTN':        return 'MTN';
    case 'TELECEL':    return 'TELECEL';
    case 'AIRTELTIGO': return 'AT';
  }
}

const INBOUND_NETWORK: Record<string, Network> = {
  MTN:        'MTN',
  TELECEL:    'TELECEL',
  VODAFONE:   'TELECEL',
  VOD:        'TELECEL',
  AT:         'AIRTELTIGO',
  AIRTELTIGO: 'AIRTELTIGO',
  ATL:        'AIRTELTIGO',
  AIRTEL:     'AIRTELTIGO',
  TIGO:       'AIRTELTIGO',
};

export function fromNaloNetwork(raw: string): Network | null {
  return INBOUND_NETWORK[raw.trim().toUpperCase()] ?? null;
}

export function toCanonicalStatus(raw: string | undefined | null): CanonicalStatus {
  switch ((raw ?? '').trim().toUpperCase()) {
    case 'COMPLETED':
    case 'SUCCESS':
    case 'SUCCESSFUL':
    case 'PAID':
      return 'succeeded';
    case 'FAILED':
    case 'DECLINED':
    case 'REJECTED':
    case 'CANCELLED':
    case 'CANCELED':
      return 'failed';
    case 'EXPIRED':
    case 'TIMEOUT':
      return 'expired';
    case 'PENDING':
    case 'PROCESSING':
    case 'INITIATED':
      return 'processing';
    default:
      return 'unknown';
  }
}

export const SUCCESS_CODES = {
  TOKEN_CREATED:      'TOKEN-CRTD-0050',
  COLLECTION_CREATED: 'PAY-CRTD-0055',
  STATUS_RETURNED:    'PAY-STAT-0080',
  CHECKOUT_CREATED:   'CHECKOUT-CRTD-0071',
} as const;

export function toErrorCode(
  naloCode:    string | undefined,
  description: string | undefined,
  httpStatus:  number,
): ErrorCode {
  const desc = (description ?? '').toLowerCase();
  if (naloCode === 'TOKEN-INVAL-0052' || httpStatus === 401) return 'AUTH_ERROR';
  if (desc.includes('insufficient'))                          return 'INSUFFICIENT_FUNDS';
  if (desc.includes('invalid') && (desc.includes('number') || desc.includes('msisdn') || desc.includes('account')))
                                                              return 'INVALID_NUMBER';
  if (desc.includes('wrong network') || desc.includes('network') || desc.includes('service'))
                                                              return 'VALIDATION_REJECTED';
  if (desc.includes('limit'))                                 return 'LIMIT_EXCEEDED';
  if (desc.includes('duplicate'))                             return 'DUPLICATE_REFERENCE';
  if (desc.includes('hash') || desc.includes('signature'))    return 'AUTH_ERROR';
  if (httpStatus === 400 || httpStatus === 422)               return 'VALIDATION_REJECTED';
  if (httpStatus >= 500  || httpStatus === 429)               return 'PROVIDER_UNAVAILABLE';
  return 'PROVIDER_ERROR';
}
