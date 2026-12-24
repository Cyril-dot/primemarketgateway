/**
 * Money — minor units only, always bigint.
 *
 * Architecture §2: "Money is BIGINT in pesewas. Never floats. Never DECIMAL in
 * application code." GHS 12.50 is 1250n.
 *
 * Providers speak decimal strings on the wire. That conversion happens HERE and
 * nowhere else, because the moment two code paths format an amount differently
 * you get a signature rejection (NALOPAY hashes the formatted amount) or a
 * one-pesewa ledger drift that takes a day to find.
 */

/**
 * Nigeria's Naira also uses 2 decimal places (kobo, same structure as
 * pesewas), so every function below works unchanged for NGN — this type
 * widening is the only change needed here for the 2026 Nigeria expansion.
 */
export type Currency = 'GHS' | 'NGN';

export interface Money {
  readonly amount: bigint; // minor units (pesewas)
  readonly currency: Currency;
}

export function money(minor: bigint | number, currency: Currency = 'GHS'): Money {
  const amount = typeof minor === 'number' ? BigInt(Math.round(minor)) : minor;
  if (amount < 0n) throw new RangeError('Money cannot be negative');
  return { amount, currency };
}

/** Parse a decimal major-unit string ("50.00") into Money. Rejects >2dp. */
export function fromDecimalString(s: string, currency: Currency = 'GHS'): Money {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s.trim());
  if (!m) throw new RangeError(`Not a valid ${currency} amount: ${JSON.stringify(s)}`);
  const major = BigInt(m[1]);
  const frac = BigInt((m[2] ?? '').padEnd(2, '0'));
  return { amount: major * 100n + frac, currency };
}

/**
 * Render as a 2dp decimal string: 5000n -> "50.00", 10n -> "0.10".
 *
 * NALOPAY_API.md §4: this is the `fmt()` equivalent. The hashed string and the
 * transmitted value must be byte-identical, so signing and serialisation both
 * call this one function. If NALOPAY ever starts rejecting signatures, change
 * this and both sides move together.
 */
export function toDecimalString(m: Money): string {
  const neg = m.amount < 0n;
  const abs = neg ? -m.amount : m.amount;
  const major = abs / 100n;
  const minor = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${major}.${minor}`;
}

/** Some providers want a bare number in major units. Lossy by definition — use sparingly. */
export function toMajorNumber(m: Money): number {
  return Number(toDecimalString(m));
}

export function equalAmount(a: Money, b: Money): boolean {
  return a.amount === b.amount && a.currency === b.currency;
}

export function isAtLeast(m: Money, floor: bigint): boolean {
  return m.amount >= floor;
}
