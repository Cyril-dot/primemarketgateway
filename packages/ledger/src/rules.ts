/**
 * Posting rules: the one place a business event becomes a journal entry.
 *
 * Nothing outside this file constructs a JournalEntryInput for a real event. If
 * a new event needs different accounts, it gets a function here with a name a
 * finance person would recognise — not an inline entry built at the call site,
 * where nobody will ever find it again.
 *
 * Every rule returns a complete, balanced entry. None of them touches a
 * database. That means the entire accounting model is testable as pure
 * functions, which is what makes the property tests possible.
 */

import type { JournalEntryInput, PostingInput } from './entries.js';
import { ACCOUNT_CODES, type AccountRef, type Currency, type Mode } from './accounts.js';

export interface EventContext {
  readonly merchantId: string;
  readonly currency: Currency;
  readonly mode: Mode;
  readonly occurredAt: Date;
}

const platform = (code: AccountRef['code'], ctx: EventContext, scope?: string): AccountRef => ({
  code,
  scope,
  currency: ctx.currency,
  mode: ctx.mode,
});

const merchant = (code: AccountRef['code'], ctx: EventContext): AccountRef => ({
  code,
  merchantId: ctx.merchantId,
  currency: ctx.currency,
  mode: ctx.mode,
});

/* ------------------------------------------------------------------ *
 * Collections
 * ------------------------------------------------------------------ */

export interface CollectionSucceededInput extends EventContext {
  readonly chargeId: string;
  /** What the customer paid. */
  readonly grossMinor: bigint;
  /** What we charge the merchant. */
  readonly primemarketpayFeeMinor: bigint;
  /**
   * The per-deposit fee (3% — every per-transaction fee together),
   * deducted FROM THE MERCHANT in this entry: it funds what the
   * gateway charges us, and the merchant's available balance is
   * the net from the moment the payment settles (owner's rule,
   * 2026-10-08).
   */
  readonly gatewayFeeMinor: bigint;
  /** Portion held back per the merchant's risk tier. */
  readonly reserveMinor: bigint;
  readonly providerKey: string;
}

/**
 * A successful collection.
 *
 *   DR gateway_float          gross            money arrived at the gateway
 *     CR merchant_payable     gross            all of it is owed to the merchant…
 *   DR merchant_payable       fee              …less our fee
 *     CR fee_revenue          fee
 *   DR merchant_payable       reserve          …less the held-back reserve
 *     CR merchant_reserve     reserve
 *   DR merchant_payable       gatewayFee       …less the per-deposit fee (3%)
 *     CR fee_revenue          gatewayFee       taken the instant it settles
 *   DR gateway_fee_expense    gatewayFee       what the gateway takes from us
 *     CR gateway_float        gatewayFee       — paid out of that deduction
 *
 * Note the merchant is credited the GROSS first and then debited the
 * deductions, rather than credited net. It is a few more postings, and
 * it means every deduction is a visible line on the merchant's
 * statement instead of an unexplained gap between what their customer
 * paid and what appeared in their balance. The EFFECT is still the
 * owner's rule: one entry, written at settlement, leaves the payable
 * at the net amount — the available balance is never gross, not even
 * for a second.
 */
export function collectionSucceeded(input: CollectionSucceededInput): JournalEntryInput {
  const float = platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey);
  const postings: PostingInput[] = [
    { account: float, direction: 'debit', amount: input.grossMinor },
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'credit', amount: input.grossMinor },
  ];

  if (input.primemarketpayFeeMinor > 0n) {
    postings.push(
      { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit', amount: input.primemarketpayFeeMinor },
      { account: platform(ACCOUNT_CODES.FEE_REVENUE, input), direction: 'credit', amount: input.primemarketpayFeeMinor },
    );
  }

  if (input.reserveMinor > 0n) {
    postings.push(
      { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit', amount: input.reserveMinor },
      { account: merchant(ACCOUNT_CODES.MERCHANT_RESERVE, input), direction: 'credit', amount: input.reserveMinor },
    );
  }

  if (input.gatewayFeeMinor > 0n) {
    // The merchant's deduction, in this same entry — then the
    // platform paying the gateway out of it. Fee revenue and the
    // gateway expense cancel: the platform's net on a collection
    // is zero, its commission is charged on withdrawals.
    postings.push(
      { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit', amount: input.gatewayFeeMinor },
      { account: platform(ACCOUNT_CODES.FEE_REVENUE, input), direction: 'credit', amount: input.gatewayFeeMinor },
    );
    postings.push(
      { account: platform(ACCOUNT_CODES.GATEWAY_FEE_EXPENSE, input), direction: 'debit', amount: input.gatewayFeeMinor },
      { account: float, direction: 'credit', amount: input.gatewayFeeMinor },
    );
  }

  return {
    idempotencyKey: `collection_succeeded:${input.chargeId}`,
    description: `Collection ${input.chargeId} via ${input.providerKey}`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings: coalesce(postings),
    metadata: { chargeId: input.chargeId, provider: input.providerKey },
  };
}

/**
 * A failed collection posts NOTHING.
 *
 * There is no entry to make: no money moved. This function exists so that the
 * absence is explicit and documented, because the instinct to "record the
 * failure in the ledger" is common and wrong — the ledger records movements of
 * money, and the charge table records attempts. Conflating them gives you a
 * ledger full of zero-value noise.
 */
export function collectionFailed(): null {
  return null;
}

/* ------------------------------------------------------------------ *
 * Settlement
 * ------------------------------------------------------------------ */

export interface SettlementInput extends EventContext {
  /**
   * Withdrawal commission, in pesewas, already computed.
   *
   * Passed in rather than derived here: the ledger records what
   * happened, it does not decide pricing. Deriving a fee inside a
   * posting rule would mean a pricing change silently rewrote the
   * meaning of historical entries.
   */
  readonly commissionMinor?: bigint;
  /**
   * The provider send fee DEDUCTED FROM the amount, in pesewas,
   * already computed by the caller (the ledger records, it does not
   * price). On the MojoPay rail this is the move-fee pass-through
   * (MOJOPAY_MOVE_FEE_BPS of the sent amount — the cost of moving
   * funds from MojoPay's collection wallet into the payout pot,
   * passed through rather than absorbed by the platform, owner
   * correction 2026-10-20). The funding account is debited exactly
   * the entered amount; the provider sends net − this fee and the
   * recipient receives net − this fee; the fee itself is retained
   * in fee_revenue alongside any commission. Defaults to 0 — every
   * BluPay entry ever written is byte-identical with it absent
   * (and before 2026-10-20 the fee rode ON TOP: debit amount + fee,
   * recipient made whole — the owner rejected that model after a
   * merchant holding exactly the amount could not send it).
   */
  readonly providerSendFeeMinor?: bigint;
  readonly payoutId: string;
  readonly amountMinor: bigint;
  readonly providerKey: string;
}

/**
 * Paying a merchant out.
 *
 *   DR merchant_payable   amount     we owe them less
 *     CR gateway_float    amount     the money leaves our float
 *
 * `merchant_payable` has allow_negative = false, so an attempt to pay out more
 * than a merchant has earned is rejected by the database. That check is the
 * reason the constraint exists.
 */
export function payoutInitiated(input: SettlementInput): JournalEntryInput {
  // The merchant is debited the FULL amount they asked to withdraw.
  // The commission is split off here rather than quietly reducing the
  // debit, so the books show what was requested, what we kept, and what
  // actually left. Netting it into one posting would make the fee
  // invisible in the ledger, which is precisely where it must be visible.
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  // What the provider actually sends and the recipient receives:
  // the send fee comes OUT of the net (owner correction,
  // 2026-10-20), never on top of the debit.
  const sent = net - sendFee;

  if (commission < 0n) {
    throw new Error('Payout commission cannot be negative.');
  }
  if (sendFee < 0n) {
    throw new Error('Payout provider send fee cannot be negative.');
  }
  if (net <= 0n) {
    throw new Error(
      `Payout commission of ${commission} leaves nothing to send from ${input.amountMinor}.`,
    );
  }
  if (sent <= 0n) {
    throw new Error(
      `Payout provider send fee of ${sendFee} leaves nothing to send from ${net}.`,
    );
  }

  // The funding debit is EXACTLY the entered amount. The split:
  // gateway_float is credited what actually leaves to the recipient
  // (net − send fee); the retained amounts — commission and send
  // fee — fold into ONE fee_revenue line (the validator forbids
  // duplicate account+direction lines in one entry). The fee stays
  // individually visible in the metadata below and on the payout
  // row (payouts.provider_fee_minor).
  const retained = commission + sendFee;
  const postings = [
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit' as const, amount: input.amountMinor },
    { account: platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey), direction: 'credit' as const, amount: sent },
  ];

  if (retained > 0n) {
    postings.push({
      account: platform(ACCOUNT_CODES.FEE_REVENUE, input),
      direction: 'credit' as const,
      amount: retained,
    });
  }

  return {
    idempotencyKey: `payout_initiated:${input.payoutId}`,
    description: `Payout ${input.payoutId} to merchant ${input.merchantId}`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      provider: input.providerKey,
      grossMinor: input.amountMinor.toString(),
      commissionMinor: commission.toString(),
      netMinor: net.toString(),
      providerSendFeeMinor: sendFee.toString(),
      sentMinor: sent.toString(),
      totalDebitMinor: input.amountMinor.toString(),
    },
  };
}

/**
 * A payout that the gateway ultimately rejected. Reverses the initiation.
 *
 * Separate from `reverseEntry` because the idempotency key must be derived from
 * the FAILURE event: the same payout can be attempted, fail, and be retried,
 * and each needs its own distinguishable reversal.
 */
export function payoutFailed(input: SettlementInput & { attempt: number }): JournalEntryInput {
  // An exact mirror of the initiation, commission AND provider send
  // fee included.
  //
  // Keeping the commission on a payout that never arrived would mean
  // charging a merchant for a service not rendered, and it would leave
  // fee_revenue holding money against a transfer that does not exist.
  // The send fee is refunded for the same reason: it was deducted
  // from a send that never landed, so it returns with the rest —
  // the funding account is made whole by exactly the entered amount.
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  const sent = net - sendFee;
  const retained = commission + sendFee;

  const postings = [
    { account: platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey), direction: 'debit' as const, amount: sent },
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'credit' as const, amount: input.amountMinor },
  ];

  if (retained > 0n) {
    postings.unshift({
      account: platform(ACCOUNT_CODES.FEE_REVENUE, input),
      direction: 'debit' as const,
      amount: retained,
    });
  }

  return {
    idempotencyKey: `payout_failed:${input.payoutId}:${input.attempt}`,
    description: `Payout ${input.payoutId} failed at ${input.providerKey}; returning funds to merchant balance`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      attempt: String(input.attempt),
      commissionRefundedMinor: commission.toString(),
      providerSendFeeRefundedMinor: sendFee.toString(),
    },
  };
}

/* ------------------------------------------------------------------ *
 * The payout account (owner decisions, 2026-10-14 + 2026-10-15)
 *
 * Withdrawals were replaced by a flow the merchant drives: MOVE
 * money from merchant_payable into merchant_payout, then request a
 * PAYOUT from merchant_payout to a MoMo number. Since 2026-10-15
 * the commission is taken at the PAYOUT, never at the move: the
 * merchant requests an amount, the withdrawal commission (7%
 * default, per-merchant override) comes off it, and the remainder
 * is what is sent. Payout requests wait in `awaiting_code` until
 * the owner confirms the transfer with the gateway's one-time
 * code (relayed over WhatsApp); the ledger entry is written when
 * the transfer completes, so a payout that never completes never
 * touches the books at all.
 * ------------------------------------------------------------------ */

export interface PayoutAccountMoveInput extends EventContext {
  readonly moveId: string;
  readonly amountMinor: bigint;
  /** The withdrawal commission, resolved by the caller (per-merchant rate). */
  readonly commissionMinor: bigint;
  /**
   * The flat platform fee, collected ON TOP of the move from the
   * merchant's main balance (owner decision, 2026-10-15 late
   * evening: the 7% shows on the merchant's screen; the 2% is
   * collected from the user side, in the background). Defaults to
   * 0 for callers that predate it.
   */
  readonly platformFeeMinor?: bigint;
}

/**
 * Moving money into the payout account.
 *
 *   DR merchant_payable   amount + platform fee   the main balance owes them less
 *   CR merchant_payout     amount − commission     the payout account owes them the rest
 *   CR fee_revenue         commission + platform fee   our cut, taken at the move
 *
 * merchant_payable has allow_negative = false, so a move larger than
 * the balance is refused by the database — the same protection
 * payouts rely on.
 */
export function payoutAccountMove(input: PayoutAccountMoveInput): JournalEntryInput {
  const commission = input.commissionMinor;
  const platformFee = input.platformFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  const totalDebit = input.amountMinor + platformFee;
  const totalFee = commission + platformFee;
  if (commission < 0n) throw new Error('Move commission cannot be negative.');
  if (platformFee < 0n) throw new Error('Move platform fee cannot be negative.');
  if (net <= 0n) {
    throw new Error(`Move commission of ${commission} leaves nothing to move from ${input.amountMinor}.`);
  }

  const postings = [
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit' as const, amount: totalDebit },
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYOUT, input), direction: 'credit' as const, amount: net },
  ];
  if (totalFee > 0n) {
    postings.push({
      account: platform(ACCOUNT_CODES.FEE_REVENUE, input),
      direction: 'credit' as const,
      amount: totalFee,
    });
  }

  return {
    idempotencyKey: `payout_account_move:${input.moveId}`,
    description: `Merchant moved ${input.amountMinor} to their payout account (commission ${commission}, platform fee ${platformFee} collected on top)`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      moveId: input.moveId,
      grossMinor: input.amountMinor.toString(),
      commissionMinor: commission.toString(),
      platformFeeMinor: platformFee.toString(),
      totalDebitMinor: totalDebit.toString(),
      netMinor: net.toString(),
    },
  };
}

/**
 * Disbursing from the payout account to a MoMo number.
 *
 *   DR merchant_payout   gross              the payout account owes them less
 *     CR gateway_float   net − send fee     what actually leaves our float
 *     CR fee_revenue     commission + fee   our cut, taken at the payout
 *
 * The debit is always exactly the gross: a rail's provider send fee
 * (MojoPay only, today) comes out of what is sent, never on top
 * (owner correction, 2026-10-20).
 *
 * The commission split mirrors payoutInitiated — the books show
 * what was requested, what we kept, and what left. Rows dispatched
 * by the worker from the short-lived 2026-10-14 flow (commission
 * taken at the move) pass commissionMinor 0 and produce exactly
 * the old two-posting shape. The idempotency key deliberately
 * matches payoutInitiated's (`payout_initiated:<id>`): one payout,
 * one initiation entry, whichever account funded it.
 */
export function payoutAccountDisbursed(input: SettlementInput): JournalEntryInput {
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  // What the provider actually sends and the recipient receives:
  // the send fee comes OUT of the net (owner correction,
  // 2026-10-20), never on top of the debit.
  const sent = net - sendFee;
  if (commission < 0n) {
    throw new Error('Payout commission cannot be negative.');
  }
  if (sendFee < 0n) {
    throw new Error('Payout provider send fee cannot be negative.');
  }
  if (net <= 0n) {
    throw new Error(
      `Payout commission of ${commission} leaves nothing to send from ${input.amountMinor}.`,
    );
  }
  if (sent <= 0n) {
    throw new Error(
      `Payout provider send fee of ${sendFee} leaves nothing to send from ${net}.`,
    );
  }

  // The payout account is debited EXACTLY the disbursed amount.
  // The provider send fee (MojoPay move-fee pass-through) is
  // deducted from what leaves: gateway_float is credited net − fee
  // (what the recipient receives), and the retained amounts —
  // commission and send fee — fold into ONE fee_revenue line
  // because the validator forbids duplicate account+direction lines
  // in one entry. The fee is itemised in the metadata below and on
  // the payout row.
  const retained = commission + sendFee;
  const postings = [
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYOUT, input), direction: 'debit' as const, amount: input.amountMinor },
    { account: platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey), direction: 'credit' as const, amount: sent },
  ];
  if (retained > 0n) {
    postings.push({
      account: platform(ACCOUNT_CODES.FEE_REVENUE, input),
      direction: 'credit' as const,
      amount: retained,
    });
  }

  return {
    idempotencyKey: `payout_initiated:${input.payoutId}`,
    description: `Payout ${input.payoutId} disbursed from the merchant's payout account`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      provider: input.providerKey,
      grossMinor: input.amountMinor.toString(),
      commissionMinor: commission.toString(),
      netMinor: net.toString(),
      providerSendFeeMinor: sendFee.toString(),
      sentMinor: sent.toString(),
      totalDebitMinor: input.amountMinor.toString(),
      source: 'payout_account',
    },
  };
}

/**
 * A disbursement the gateway ultimately rejected. Exact mirror of
 * payoutAccountDisbursed: the money returns to the PAYOUT account
 * (not merchant_payable), ready for the merchant to retry.
 */
export function payoutAccountDisbursementFailed(input: SettlementInput & { attempt: number }): JournalEntryInput {
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  const sent = net - sendFee;
  const retained = commission + sendFee;
  // The amount returns to the payout account IN FULL (as at
  // initiation the debit was exactly the amount): the send never
  // landed, so the fee deducted from it was never the merchant's
  // to bear — it unwinds out of fee_revenue with the commission.
  const postings = [
    { account: platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey), direction: 'debit' as const, amount: sent },
    ...(retained > 0n
      ? [{ account: platform(ACCOUNT_CODES.FEE_REVENUE, input), direction: 'debit' as const, amount: retained }]
      : []),
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYOUT, input), direction: 'credit' as const, amount: input.amountMinor },
  ];
  return {
    idempotencyKey: `payout_failed:${input.payoutId}:${input.attempt}`,
    description: `Payout ${input.payoutId} failed at ${input.providerKey}; returning funds to the payout account`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      attempt: String(input.attempt),
      providerSendFeeRefundedMinor: sendFee.toString(),
      source: 'payout_account',
    },
  };
}

/* ------------------------------------------------------------------ *
 * Admin direct withdrawal (owner order, 2026-11-28)
 *
 * The admin withdraws straight from the gateway float to a MoMo
 * number — no merchant is involved, so there is no merchant
 * payable or payout account to debit. The funding account is the
 * platform's own equity in the float: the gross comes out of
 * platform_equity and the cash that actually leaves credits
 * gateway_float. NO commission is taken (owner order, 2026-11-28:
 * the 5% is the merchant withdrawal commission; an admin taking
 * their own money from the float pays none), so nothing is ever
 * retained into fee_revenue on this path unless a provider send
 * fee is deducted — on Yebeck that fee is 0 in code. The rule
 * still takes the commission/send-fee inputs so the shape stays
 * generic, but the admin endpoint always passes 0 for both.
 *
 * The input carries no merchantId on purpose: EventContext
 * requires one, and an admin withdrawal has none. The dispatcher
 * calls these rules for source = 'admin_withdrawal' rows only.
 * ------------------------------------------------------------------ */

export interface AdminWithdrawalInput {
  readonly payoutId: string;
  readonly amountMinor: bigint;
  /** Withdrawal commission, in pesewas, already computed — always 0 for admin withdrawals (no commission on this path). */
  readonly commissionMinor?: bigint;
  /** The provider send fee deducted from the amount, already computed — 0 on Yebeck. */
  readonly providerSendFeeMinor?: bigint;
  readonly providerKey: string;
  readonly currency: Currency;
  readonly mode: Mode;
  readonly occurredAt: Date;
}

/**
 * An admin withdrawal the gateway accepted.
 *
 *   DR platform_equity  gross    the platform's own money leaves
 *     CR gateway_float  sent     what actually left to the recipient
 *     CR fee_revenue    retained only if a send fee was retained (never on Yebeck)
 *
 * The debit is exactly the gross the admin asked to withdraw; the
 * float decreases by the sent amount (net − send fee), which with
 * no commission is the full amount. No commission is ever retained
 * into fee_revenue on this path. The idempotency key deliberately
 * matches the other initiation rules (`payout_initiated:<id>`):
 * one payout, one initiation entry, whichever account funded it.
 */
export function adminWithdrawalDisbursed(input: AdminWithdrawalInput): JournalEntryInput {
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  // What the provider actually sends and the recipient receives:
  // the send fee comes OUT of the net, never on top of the debit.
  const sent = net - sendFee;
  if (commission < 0n) {
    throw new Error('Payout commission cannot be negative.');
  }
  if (sendFee < 0n) {
    throw new Error('Payout provider send fee cannot be negative.');
  }
  if (net <= 0n) {
    throw new Error(
      `Payout commission of ${commission} leaves nothing to send from ${input.amountMinor}.`,
    );
  }
  if (sent <= 0n) {
    throw new Error(
      `Payout provider send fee of ${sendFee} leaves nothing to send from ${net}.`,
    );
  }

  const retained = commission + sendFee;
  const postings: PostingInput[] = [
    { account: { code: ACCOUNT_CODES.PLATFORM_EQUITY, currency: input.currency, mode: input.mode }, direction: 'debit' as const, amount: input.amountMinor },
    { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: input.providerKey, currency: input.currency, mode: input.mode }, direction: 'credit' as const, amount: sent },
  ];
  if (retained > 0n) {
    postings.push({
      account: { code: ACCOUNT_CODES.FEE_REVENUE, currency: input.currency, mode: input.mode },
      direction: 'credit' as const,
      amount: retained,
    });
  }

  return {
    idempotencyKey: `payout_initiated:${input.payoutId}`,
    description: `Admin withdrawal ${input.payoutId} from the gateway float`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      provider: input.providerKey,
      grossMinor: input.amountMinor.toString(),
      commissionMinor: commission.toString(),
      netMinor: net.toString(),
      providerSendFeeMinor: sendFee.toString(),
      sentMinor: sent.toString(),
      totalDebitMinor: input.amountMinor.toString(),
      source: 'admin_withdrawal',
    },
  };
}

/**
 * An admin withdrawal the gateway ultimately rejected. Exact mirror
 * of adminWithdrawalDisbursed: the sent amount returns to the
 * float, any retained send fee unwinds out of fee_revenue, and the
 * platform equity is restored in full — the withdrawal never
 * happened, so nothing was ever earned on it.
 */
export function adminWithdrawalFailed(input: AdminWithdrawalInput & { attempt: number }): JournalEntryInput {
  const commission = input.commissionMinor ?? 0n;
  const sendFee = input.providerSendFeeMinor ?? 0n;
  const net = input.amountMinor - commission;
  const sent = net - sendFee;
  const retained = commission + sendFee;
  const postings: PostingInput[] = [
    { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: input.providerKey, currency: input.currency, mode: input.mode }, direction: 'debit' as const, amount: sent },
    ...(retained > 0n
      ? [{ account: { code: ACCOUNT_CODES.FEE_REVENUE, currency: input.currency, mode: input.mode }, direction: 'debit' as const, amount: retained }]
      : []),
    { account: { code: ACCOUNT_CODES.PLATFORM_EQUITY, currency: input.currency, mode: input.mode }, direction: 'credit' as const, amount: input.amountMinor },
  ];
  return {
    idempotencyKey: `payout_failed:${input.payoutId}:${input.attempt}`,
    description: `Admin withdrawal ${input.payoutId} failed at ${input.providerKey}; returning funds to the gateway float`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: {
      payoutId: input.payoutId,
      attempt: String(input.attempt),
      commissionRefundedMinor: commission.toString(),
      providerSendFeeRefundedMinor: sendFee.toString(),
      source: 'admin_withdrawal',
    },
  };
}

/* ------------------------------------------------------------------ *
 * Refunds and reserve
 * ------------------------------------------------------------------ */

export interface RefundInput extends EventContext {
  readonly refundId: string;
  readonly chargeId: string;
  readonly amountMinor: bigint;
  /** Whether we return our fee too. A commercial decision, so it's a parameter. */
  readonly refundFeeMinor: bigint;
  readonly providerKey: string;
}

export function refundIssued(input: RefundInput): JournalEntryInput {
  const float = platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey);
  const postings: PostingInput[] = [
    { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'debit', amount: input.amountMinor },
    { account: float, direction: 'credit', amount: input.amountMinor },
  ];

  if (input.refundFeeMinor > 0n) {
    postings.push(
      { account: platform(ACCOUNT_CODES.FEE_REVENUE, input), direction: 'debit', amount: input.refundFeeMinor },
      { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'credit', amount: input.refundFeeMinor },
    );
  }

  return {
    idempotencyKey: `refund_issued:${input.refundId}`,
    description: `Refund ${input.refundId} for charge ${input.chargeId}`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings: coalesce(postings),
    metadata: { refundId: input.refundId, chargeId: input.chargeId },
  };
}

export function reserveReleased(input: EventContext & { releaseId: string; amountMinor: bigint }): JournalEntryInput {
  return {
    idempotencyKey: `reserve_released:${input.releaseId}`,
    description: `Rolling reserve released to merchant ${input.merchantId}`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings: [
      { account: merchant(ACCOUNT_CODES.MERCHANT_RESERVE, input), direction: 'debit', amount: input.amountMinor },
      { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'credit', amount: input.amountMinor },
    ],
    metadata: { releaseId: input.releaseId },
  };
}

/* ------------------------------------------------------------------ *
 * Reconciliation
 * ------------------------------------------------------------------ */

/**
 * Money at the gateway that we cannot attribute to any charge.
 *
 * Goes to suspense, NOT to a merchant. Guessing which merchant an unmatched
 * credit belongs to is how you pay the wrong person, and unwinding that is far
 * harder than leaving it parked for a day while someone investigates.
 */
export function unattributedCredit(input: EventContext & { discrepancyId: string; amountMinor: bigint; providerKey: string }): JournalEntryInput {
  return {
    idempotencyKey: `unattributed_credit:${input.discrepancyId}`,
    description: `Unattributed credit at ${input.providerKey} pending investigation`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings: [
      { account: platform(ACCOUNT_CODES.GATEWAY_FLOAT, input, input.providerKey), direction: 'debit', amount: input.amountMinor },
      { account: platform(ACCOUNT_CODES.SUSPENSE, input), direction: 'credit', amount: input.amountMinor },
    ],
    metadata: { discrepancyId: input.discrepancyId, provider: input.providerKey },
  };
}

/**
 * Settling money out of suspense once it has been identified.
 *
 * The two branches are NOT mirror images, because they resolve opposite
 * problems:
 *
 *   toMerchant  suspense holds a credit balance — money arrived that we can now
 *               attribute.  DR suspense, CR merchant_payable.
 *
 *   toLoss      suspense holds a debit balance — we credited someone before the
 *               money landed and it never will.  DR loss, CR suspense.
 *
 * Writing this as "one side is always suspense-debit and the other flips" gives
 * an unbalanced entry, which is exactly the mistake the validator caught.
 */
export function suspenseResolved(input: EventContext & { discrepancyId: string; amountMinor: bigint; toMerchant: boolean }): JournalEntryInput {
  const suspense = platform(ACCOUNT_CODES.SUSPENSE, input);
  const postings: PostingInput[] = input.toMerchant
    ? [
        { account: suspense, direction: 'debit', amount: input.amountMinor },
        { account: merchant(ACCOUNT_CODES.MERCHANT_PAYABLE, input), direction: 'credit', amount: input.amountMinor },
      ]
    : [
        { account: platform(ACCOUNT_CODES.LOSS, input), direction: 'debit', amount: input.amountMinor },
        { account: suspense, direction: 'credit', amount: input.amountMinor },
      ];

  return {
    idempotencyKey: `suspense_resolved:${input.discrepancyId}`,
    description: `Suspense ${input.discrepancyId} resolved to ${input.toMerchant ? 'merchant balance' : 'loss'}`,
    occurredAt: input.occurredAt,
    mode: input.mode,
    postings,
    metadata: { discrepancyId: input.discrepancyId },
  };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

/**
 * Merge same-account same-direction postings.
 *
 * `collectionSucceeded` debits merchant_payable twice — once for the fee, once
 * for the reserve — and an entry with two identical-direction postings to one
 * account is legal accounting but illegible on a statement. Merging keeps the
 * entry to one line per account per direction.
 */
function coalesce(postings: readonly PostingInput[]): PostingInput[] {
  const byKey = new Map<string, PostingInput>();
  for (const p of postings) {
    const k = `${p.account.code}:${p.account.scope ?? ''}:${p.account.merchantId ?? ''}:${p.direction}`;
    const existing = byKey.get(k);
    byKey.set(k, existing ? { ...existing, amount: existing.amount + p.amount } : p);
  }
  return [...byKey.values()];
}
