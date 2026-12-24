/**
 * MSISDN handling. One canonical internal form, per-provider rendering at the edge.
 *
 * Canonical = E.164 without '+': 233244123456.
 *
 * NALOPAY_API.md §4 warns that the *formatted* MSISDN is part of the HMAC, so
 * the string that gets hashed and the string that gets transmitted must be
 * byte-identical. That is why rendering is one function and not an inline
 * template literal in three places.
 */

import type { Network } from '@primemarketpay/providers-contract';

export type MsisdnFormat = 'LOCAL' | 'INTERNATIONAL';

/**
 * 2026 Nigeria expansion: this module used to be Ghana-only (GH_CC hardcoded
 * to '233', local length hardcoded to 9). Every existing call site — RushPay,
 * NALOPAY, expressPay, Moolre, and Flutterwave's own mobile_money/payout
 * branches — is still Ghana-only mobile money, so `country` defaults to 'GH'
 * everywhere and none of those call sites need to change.
 *
 * Only Flutterwave v4's card/bank_transfer/ussd/customer-creation paths carry
 * NGN traffic, and NGN numbers are 0XXXXXXXXXX (11 digits, 10-digit local
 * part) under country code 234 — a different shape from Ghana's, not just a
 * different prefix. Before this, any NGN charge that included a customer
 * phone number threw "Not a valid Ghanaian MSISDN" out of ensureCustomer(),
 * regardless of payment method, because that function always normalised
 * against Ghana's 9-digit rule.
 */
export type MsisdnCountry = 'GH' | 'NG';

const COUNTRY_CC: Record<MsisdnCountry, string> = { GH: '233', NG: '234' };
const LOCAL_LENGTH: Record<MsisdnCountry, number> = { GH: 9, NG: 10 };
const COUNTRY_NAME: Record<MsisdnCountry, string> = { GH: 'Ghanaian', NG: 'Nigerian' };

/**
 * MNO prefix table (post-Telecel rebrand, post AirtelTigo→AT). Ghana only —
 * there is no Nigerian mobile_money capability wired up anywhere yet, so
 * there is nothing to infer a network against for NG numbers.
 * Used for a client-side sanity check only — never as the final word. Ghana has
 * had full MNP since 2011, so a 024 number can legitimately live on Telecel.
 * We warn on mismatch; we do not block. Blocking on prefix rejects real customers.
 */
const PREFIXES: Record<Network, readonly string[]> = {
  MTN: ['24', '54', '55', '59', '25', '53'],
  TELECEL: ['20', '50'],
  AIRTELTIGO: ['26', '56', '27', '57'],
};

export class MsisdnError extends Error {}

/**
 * Accepts 0XXXXXXXXX(X), 233/234XXXXXXXXX(X), +233/+234..., spaces/dashes.
 * Returns the canonical E.164-without-'+' form for the given country.
 * `country` defaults to 'GH' so every pre-existing call site is unaffected.
 */
export function normalise(input: string, country: MsisdnCountry = 'GH'): string {
  const cc = COUNTRY_CC[country];
  const localLen = LOCAL_LENGTH[country];
  const d = input.replace(/[^\d+]/g, '').replace(/^\+/, '');
  let local: string;
  if (d.startsWith(cc) && d.length === cc.length + localLen) local = d.slice(cc.length);
  else if (d.startsWith('0') && d.length === localLen + 1) local = d.slice(1);
  else if (d.length === localLen) local = d;
  else throw new MsisdnError(`Not a valid ${COUNTRY_NAME[country]} MSISDN: ${maskForError(input)}`);

  if (!new RegExp(`^\\d{${localLen}}$`).test(local)) {
    throw new MsisdnError(`Not a valid ${COUNTRY_NAME[country]} MSISDN: ${maskForError(input)}`);
  }
  return cc + local;
}

/** 233244123456 -> '0244123456' (LOCAL) or '233244123456' (INTERNATIONAL). Country-code length is derived from the string itself, so no country param needed here. */
export function render(canonical: string, format: MsisdnFormat): string {
  const cc = canonical.startsWith(COUNTRY_CC.NG) ? COUNTRY_CC.NG : COUNTRY_CC.GH;
  const local = canonical.slice(cc.length);
  return format === 'LOCAL' ? `0${local}` : canonical;
}

/** Convenience: normalise then render in one step, so no caller can skip step one. */
export function toProviderFormat(input: string, format: MsisdnFormat, country: MsisdnCountry = 'GH'): string {
  return render(normalise(input, country), format);
}

/**
 * Flutterwave v4 splits the number: { country_code: '233', phone_number: '244123456' }
 * for Ghana, or { country_code: '234', phone_number: '8012345678' } for Nigeria.
 * Both halves come from here so they can never disagree.
 */
export function split(canonical: string, country: MsisdnCountry = 'GH'): { countryCode: string; subscriber: string } {
  const cc = COUNTRY_CC[country];
  return { countryCode: cc, subscriber: canonical.slice(cc.length) };
}

/** Non-blocking: returns the network the prefix suggests, or null. MNP means this can be wrong. */
export function inferNetwork(canonical: string): Network | null {
  const p = canonical.slice(3, 5);
  for (const [net, prefixes] of Object.entries(PREFIXES) as [Network, readonly string[]][]) {
    if (prefixes.includes(p)) return net;
  }
  return null;
}

/** True when the declared network disagrees with the prefix. Log it; don't reject on it. */
export function networkLooksMismatched(canonical: string, declared: Network): boolean {
  const inferred = inferNetwork(canonical);
  return inferred !== null && inferred !== declared;
}

function maskForError(v: string): string {
  const d = v.replace(/\D/g, '');
  return d.length < 6 ? '***' : `${d.slice(0, 3)}***${d.slice(-2)}`;
}
