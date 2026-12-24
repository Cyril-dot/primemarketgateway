/**
 * NALOPAY request signing.
 *
 * The official guide (§9) uses Bearer auth for all requests. Whether
 * trans_hash is still required alongside the Bearer key must be confirmed
 * with Nalo. This module is retained so signing can be re-enabled instantly
 * if needed; the adapter passes the apiKey as the HMAC secret so the signing
 * interface is unchanged from the caller's perspective.
 *
 * signatureVariants() is still useful for debugging: if Nalo ever reports
 * a signature mismatch you can generate all four hash candidates and ask
 * them which one they validated against.
 */

import { hmacSha256Hex } from '@primemarketpay/providers-shared';
import { toDecimalString, type Money } from '@primemarketpay/providers-contract';

export interface CollectionSigningFields {
  readonly merchantId:    string;
  readonly accountNumber: string; // already rendered in the target MSISDN format
  readonly amount:        Money;
  readonly reference:     string;
}

export interface CheckoutSigningFields {
  readonly merchantId: string;
  readonly orderId:    string;
  readonly totalPrice: Money;
  readonly reference:  string;
}

export interface SignedCollection {
  readonly transHash:     string;
  readonly accountNumber: string;
  readonly amount:        string;
  readonly reference:     string;
}

export interface SignedCheckout {
  readonly transHash:  string;
  readonly orderId:    string;
  readonly totalPrice: string;
  readonly reference:  string;
}

/**
 * Collection HMAC: merchant_id + account_number + amount + reference
 * Uses the API key as the HMAC secret (replaces the old secretKey credential).
 */
export function signCollection(apiKey: string, f: CollectionSigningFields): SignedCollection {
  const amount  = toDecimalString(f.amount);
  const message = `${f.merchantId}${f.accountNumber}${amount}${f.reference}`;
  return {
    transHash:     hmacSha256Hex(apiKey, message),
    accountNumber: f.accountNumber,
    amount,
    reference:     f.reference,
  };
}

/**
 * Checkout HMAC: merchant_id + order_id + total_price + reference
 */
export function signCheckout(apiKey: string, f: CheckoutSigningFields): SignedCheckout {
  const totalPrice = toDecimalString(f.totalPrice);
  const message    = `${f.merchantId}${f.orderId}${totalPrice}${f.reference}`;
  return {
    transHash: hmacSha256Hex(apiKey, message),
    orderId:   f.orderId,
    totalPrice,
    reference: f.reference,
  };
}

/**
 * Diagnostic: generate all MSISDN-format × amount-format hash combinations.
 * Share the output table with Nalo support to identify which hash they validated.
 */
export function signatureVariants(
  apiKey: string,
  f: {
    merchantId:           string;
    localMsisdn:          string;   // e.g. 0244123456
    internationalMsisdn:  string;   // e.g. 233244123456
    amount:               Money;
    reference:            string;
  },
): Array<{ msisdnFormat: string; amountFormat: string; accountNumber: string; amount: string; transHash: string }> {
  const amounts: Array<[string, string]> = [
    ['decimal-2dp',       toDecimalString(f.amount)],
    ['integer-if-whole',  f.amount.amount % 100n === 0n
                            ? String(f.amount.amount / 100n)
                            : toDecimalString(f.amount)],
  ];
  const msisdns: Array<[string, string]> = [
    ['LOCAL',         f.localMsisdn],
    ['INTERNATIONAL', f.internationalMsisdn],
  ];

  const out = [];
  for (const [mFmt, m] of msisdns) {
    for (const [aFmt, a] of amounts) {
      out.push({
        msisdnFormat:  mFmt,
        amountFormat:  aFmt,
        accountNumber: m,
        amount:        a,
        transHash:     hmacSha256Hex(apiKey, `${f.merchantId}${m}${a}${f.reference}`),
      });
    }
  }
  return out;
}
