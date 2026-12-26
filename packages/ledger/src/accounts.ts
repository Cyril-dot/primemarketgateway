/**
 * Chart of accounts and the double-entry sign convention.
 *
 * All amounts are `bigint` pesewas. There are no floats anywhere in this
 * package, and no `number` in any position that holds money.
 *
 * This package deliberately does NOT depend on the providers
 * packages. The ledger records what happened to money; it has
 * no business knowing which gateway moved it. If you ever find
 * yourself importing a provider type here, something has gone
 * wrong upstream.
 */

/**
 * NGN added for the 2026 Nigeria expansion. This is intentionally a
 * separate type from packages/providers/contract's Currency — this
 * package must not depend on providers (see file header) — so both had
 * to be widened together. If a third currency is ever added, update both.
 */
export type Currency = 'GHS' | 'NGN';
export type AccountType = 'asset' | 'liability' | 'revenue' | 'expense' | 'equity';
export type Direction = 'debit' | 'credit';
export type Mode = 'test' | 'live';

/**
 * Assets and expenses increase on debit. Liabilities, revenue and equity
 * increase on credit. Everything else in this file follows from that one rule.
 */
export function normalBalance(type: AccountType): Direction {
  return type === 'asset' || type === 'expense' ? 'debit' : 'credit';
}

/** Signed effect of a posting on an account's balance. */
export function balanceDelta(type: AccountType, direction: Direction, amount: bigint): bigint {
  return direction === normalBalance(type) ? amount : -amount;
}

/* ------------------------------------------------------------------ *
 * Chart of accounts
 * ------------------------------------------------------------------ */

export const ACCOUNT_CODES = {
  /**
   * Money sitting at a gateway that hasn't reached our bank yet. An asset,
   * because it is ours and we expect to receive it. One per gateway, so
   * reconciliation can compare each balance against that gateway's statement
   * independently — a single pooled float account makes a discrepancy visible
   * but not attributable.
   */
  GATEWAY_FLOAT: 'gateway_float',

  /** Cleared funds in our own bank account. */
  BANK: 'bank',

  /**
   * What we owe a merchant. A liability, per merchant.
   *
   * `allow_negative: false`. A negative payable means we paid out money the
   * merchant never earned. That is a real loss, not a display bug, and the
   * database refuses the posting rather than recording it.
   */
  MERCHANT_PAYABLE: 'merchant_payable',

  /**
   * Held-back portion of a merchant's balance, per their risk tier. Still owed
   * to them, so still a liability — it is segregated, not confiscated.
   */
  MERCHANT_RESERVE: 'merchant_reserve',

  /**
   * The merchant's payout account (owner decision, 2026-10-14): money the
   * merchant has moved out of merchant_payable, commission already taken,
   * ready to disburse to their MoMo on demand. Still owed to them until
   * the moment a disbursement leaves, so still a liability.
   */
  MERCHANT_PAYOUT: 'merchant_payout',

  /** Our fee income. */
  FEE_REVENUE: 'fee_revenue',

  /**
   * Platform-owned funds (owner decision, 2026-11-28 — the admin
   * direct-withdrawal endpoint). The float holds platform money
   * (collections net of merchant payables, fees already recognised
   * as revenue at settlement); when the admin withdraws directly
   * from the float, the gross comes out of the platform's own
   * equity — there is no merchant payable to debit. An equity
   * account: a withdrawal debits it, the commission the withdrawal
   * earns credits fee_revenue, and the cash that actually leaves
   * credits gateway_float. allowNegative because the account
   * starts at zero and every withdrawal drives it further debit.
   */
  PLATFORM_EQUITY: 'platform_equity',

  /** What the gateways charge us. An expense, and the thing that tells you whether a merchant is actually profitable. */
  GATEWAY_FEE_EXPENSE: 'gateway_fee_expense',

  /** Losses we absorb: chargebacks, unrecoverable ambiguous charges, goodwill refunds. */
  LOSS: 'loss',

  /**
   * Suspense. Money we know moved but cannot yet attribute — an unmatched
   * gateway credit, a callback for an unknown reference.
   *
   * Every pesewa in here is an open question, so the reconciliation report
   * shows this balance at the top. A suspense account that grows week over week
   * means your reconciliation isn't actually working.
   */
  SUSPENSE: 'suspense',
} as const;

export type AccountCode = (typeof ACCOUNT_CODES)[keyof typeof ACCOUNT_CODES];

export interface AccountSpec {
  readonly code: AccountCode;
  readonly type: AccountType;
  /** true = one per merchant; false = platform-wide. */
  readonly perMerchant: boolean;
  readonly allowNegative: boolean;
  readonly description: string;
}

export const CHART_OF_ACCOUNTS: readonly AccountSpec[] = [
  { code: ACCOUNT_CODES.GATEWAY_FLOAT, type: 'asset', perMerchant: false, allowNegative: false, description: 'Funds held at a gateway, not yet settled to our bank' },
  { code: ACCOUNT_CODES.BANK, type: 'asset', perMerchant: false, allowNegative: false, description: 'Cleared funds in our bank account' },
  { code: ACCOUNT_CODES.MERCHANT_PAYABLE, type: 'liability', perMerchant: true, allowNegative: false, description: 'Owed to the merchant' },
  { code: ACCOUNT_CODES.MERCHANT_RESERVE, type: 'liability', perMerchant: true, allowNegative: false, description: 'Rolling reserve held from the merchant' },
  { code: ACCOUNT_CODES.MERCHANT_PAYOUT, type: 'liability', perMerchant: true, allowNegative: false, description: 'Moved by the merchant for disbursement to their MoMo; commission already taken at the move' },
  { code: ACCOUNT_CODES.FEE_REVENUE, type: 'revenue', perMerchant: false, allowNegative: true, description: 'PrimeMarket Pay fee income' },
  { code: ACCOUNT_CODES.PLATFORM_EQUITY, type: 'equity', perMerchant: false, allowNegative: true, description: 'Platform-owned funds in the float, drawn down by admin direct withdrawals' },
  { code: ACCOUNT_CODES.GATEWAY_FEE_EXPENSE, type: 'expense', perMerchant: false, allowNegative: true, description: 'Fees charged to us by gateways' },
  { code: ACCOUNT_CODES.LOSS, type: 'expense', perMerchant: false, allowNegative: true, description: 'Absorbed losses' },
  // A LIABILITY, not an asset: unattributed money is money owed to *somebody*,
  // we just don't know who yet. Typing it as an asset seems natural and is
  // wrong — it makes the "we must absorb this as a loss" resolution
  // unbalanceable, which is how this was caught.
  //
  // allowNegative because it can sit either way during an investigation: a
  // credit balance means money arrived that we can't attribute, a debit balance
  // means we credited someone before the money landed. Its sign tells you which
  // problem you have; its being non-zero at all is the signal.
  { code: ACCOUNT_CODES.SUSPENSE, type: 'liability', perMerchant: false, allowNegative: true, description: 'Unattributed money pending investigation' },
];

export function specFor(code: AccountCode): AccountSpec {
  const spec = CHART_OF_ACCOUNTS.find((s) => s.code === code);
  if (!spec) throw new Error(`Unknown account code: ${code}`);
  return spec;
}

/**
 * A resolved account reference. `merchantId` is required for per-merchant
 * accounts and forbidden for platform accounts — mixing them up would silently
 * create a second, parallel set of books.
 */
export interface AccountRef {
  readonly code: AccountCode;
  readonly merchantId?: string;
  /** Distinguishes gateway_float scopes (gateway_float:paystack; historical scopes keep their labels). */
  readonly scope?: string;
  readonly currency: Currency;
  readonly mode: Mode;
}

export function accountKey(ref: AccountRef): string {
  const spec = specFor(ref.code);
  if (spec.perMerchant && !ref.merchantId) {
    throw new Error(`${ref.code} is a per-merchant account but no merchantId was given`);
  }
  if (!spec.perMerchant && ref.merchantId) {
    throw new Error(`${ref.code} is a platform account but a merchantId was given`);
  }
  return [ref.code, ref.scope ?? '', ref.merchantId ?? '', ref.currency, ref.mode].join(':');
}
