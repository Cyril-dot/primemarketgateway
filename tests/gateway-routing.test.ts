/**
 * Active-gateway routing + the MojoPay move-fee pass-through
 * (owner orders, 2026-10-19; migration 027).
 *
 * Contracts pinned here:
 *   - The routing rule everywhere: pin > active-gateway toggle >
 *     default. The toggle only wins when the provider is actually
 *     registered; in-flight work keeps its recorded provider.
 *   - The send-fee schedule: MOJOPAY_MOVE_FEE_BPS (default 100 =
 *     1%) on the MojoPay rail, hard-coded 100 (1%) on BluPay,
 *     applied to the SENT amount, floored.
 *   - The fee is DEDUCTED FROM the amount (owner correction,
 *     2026-10-20 — the 2026-10-19 build charged it ON TOP and the
 *     owner reversed the model): a ₵100.00 MojoPay disbursement
 *     debits the merchant's payout account exactly ₵100.00, the
 *     provider is instructed to send ₵99.00, and the ₵1.00 fee is
 *     retained in fee_revenue, itemised in the entry metadata and
 *     on the payout row. A failed one refunds the ₵100.00 in full.
 *     A BluPay disbursement debits exactly ₵100.00 and sends
 *     ₵100.00, as before.
 *   - Refund sends are selected by the same rule at send time via
 *     makeGatewayRefundSender.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCOUNT_CODES,
  payoutInitiated,
  payoutFailed,
  payoutAccountDisbursed,
  payoutAccountDisbursementFailed,
  validateEntry,
  balanceEffects,
  accountKey,
  type EventContext,
} from '@primemarketpay/ledger';
import {
  resolveGatewayKey,
  providerSendFeeMinor,
  sendFeeBpsForProvider,
  mojopayMoveFeeBps,
  type DispatchablePayout,
} from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';
import { makeGatewayRefundSender, type RefundSender } from '@primemarketpay/api';

const CTX: EventContext = {
  merchantId: 'mrc_1',
  currency: 'GHS',
  mode: 'live',
  occurredAt: new Date('2026-10-19T12:00:00Z'),
};

const key = (code: string, merchantId?: string, scope?: string) =>
  accountKey({ code: code as never, ...(merchantId ? { merchantId } : {}), ...(scope ? { scope } : {}), currency: 'GHS', mode: 'live' } as never);

/* ------------------------------------------------------------------ *
 * The routing rule — pin > toggle > default
 * ------------------------------------------------------------------ */

const registered = (...keys: string[]) => (k: string) => keys.includes(k);

test('routing: a pin always wins — over the toggle and the default', () => {
  assert.equal(
    resolveGatewayKey({ pin: 'blupay', activeGateway: 'mojopay', isRegistered: registered('blupay', 'mojopay'), defaultKey: 'blupay' }),
    'blupay',
  );
  assert.equal(
    resolveGatewayKey({ pin: 'moolre', activeGateway: 'mojopay', isRegistered: registered('mojopay'), defaultKey: 'blupay' }),
    'moolre',
    'even an unregistered pin is returned as-is — the dispatcher surfaces it as not-registered, never silently reroutes',
  );
});

test('routing: the toggle wins when its provider is registered', () => {
  assert.equal(
    resolveGatewayKey({ activeGateway: 'mojopay', isRegistered: registered('blupay', 'mojopay'), defaultKey: 'blupay' }),
    'mojopay',
  );
  assert.equal(
    resolveGatewayKey({ activeGateway: 'blupay', isRegistered: registered('blupay', 'mojopay'), defaultKey: 'mojopay' }),
    'blupay',
  );
});

test('routing: an unregistered toggle target, or no toggle, falls back to the default', () => {
  assert.equal(
    resolveGatewayKey({ activeGateway: 'mojopay', isRegistered: registered('blupay'), defaultKey: 'blupay' }),
    'blupay',
    'flipping to a gateway whose credentials are not set must not strand traffic',
  );
  assert.equal(
    resolveGatewayKey({ activeGateway: null, isRegistered: registered('blupay', 'mojopay'), defaultKey: 'blupay' }),
    'blupay',
  );
  assert.equal(
    resolveGatewayKey({ isRegistered: registered('blupay', 'mojopay'), defaultKey: 'blupay' }),
    'blupay',
    'pre-migration (no toggle value at all) is exactly the old behaviour',
  );
});

/* ------------------------------------------------------------------ *
 * The send-fee schedule
 * ------------------------------------------------------------------ */

test('send fee: MOJOPAY_MOVE_FEE_BPS defaults to 100 (1%) and applies to the sent amount', () => {
  assert.equal(mojopayMoveFeeBps({}), 100);
  assert.equal(mojopayMoveFeeBps({ MOJOPAY_MOVE_FEE_BPS: '250' }), 250);
  assert.equal(mojopayMoveFeeBps({ MOJOPAY_MOVE_FEE_BPS: 'nonsense' }), 100, 'a bad value falls back to the default, never to a surprise rate');
  assert.equal(mojopayMoveFeeBps({ MOJOPAY_MOVE_FEE_BPS: '0' }), 0);

  assert.equal(sendFeeBpsForProvider('mojopay', {}), 100);
  assert.equal(sendFeeBpsForProvider('blupay', {}), 100, 'the BluPay rail carries the hard-coded 1% send fee');
  assert.equal(sendFeeBpsForProvider('yebeck', {}), 0, 'Yebeck carries no pre-set send fee — the fee it reports is recorded at settlement');
  assert.equal(sendFeeBpsForProvider('manual', {}), 0, 'the manual stamp is not a gateway — no send fee either');
  assert.equal(providerSendFeeMinor(10_000n, 'yebeck', {}), 0n, '₵100.00 on Yebeck → ₵0.00 pre-set fee; the provider-reported fee is stamped only once paid');
  assert.equal(providerSendFeeMinor(10_000n, 'mojopay', {}), 100n, '₵100.00 sent → ₵1.00 fee');
  assert.equal(providerSendFeeMinor(10_000n, 'mojopay', { MOJOPAY_MOVE_FEE_BPS: '250' }), 250n);
  assert.equal(providerSendFeeMinor(10_000n, 'blupay', {}), 100n, '₵100.00 sent on BluPay → ₵1.00 fee, same as MojoPay');
  assert.equal(providerSendFeeMinor(999n, 'mojopay', {}), 9n, 'floored to the pesewa, like every fee here');
});

/* ------------------------------------------------------------------ *
 * Ledger shape — the fee folded into the entry, itemised in metadata
 * ------------------------------------------------------------------ */

test('ledger: a MojoPay disbursement debits exactly the amount; the fee comes out of what is sent', () => {
  const entry = payoutAccountDisbursed({
    ...CTX,
    payoutId: 'po_fee1',
    amountMinor: 10_000n,
    providerKey: 'mojopay',
    providerSendFeeMinor: 100n,
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), -10_000n, 'the payout account is debited exactly ₵100.00 — the fee never rides on top');
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'mojopay')), -9_900n, 'the gateway float is drawn down by ₵99.00 — what the recipient receives');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 100n, 'the ₵1.00 fee is retained as fee revenue');
  assert.equal(entry.metadata?.providerSendFeeMinor, '100');
  assert.equal(entry.metadata?.sentMinor, '9900');
  assert.equal(entry.metadata?.totalDebitMinor, '10000', 'the total debit is the entered amount, nothing more');

  const noFee = payoutAccountDisbursed({ ...CTX, payoutId: 'po_fee2', amountMinor: 10_000n, providerKey: 'blupay' });
  validateEntry(noFee);
  const fx2 = balanceEffects(noFee);
  assert.equal(fx2.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), -10_000n, 'a BluPay disbursement is byte-identical to before: exactly the amount');
  assert.equal(fx2.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'blupay')), -10_000n, 'and the full ₵100.00 is sent');
  assert.equal(noFee.postings.length, 2);
});

test('ledger: a withdrawal on MojoPay deducts the fee the same way (payable-funded path)', () => {
  const entry = payoutInitiated({
    ...CTX,
    payoutId: 'po_fee3',
    amountMinor: 10_000n,
    commissionMinor: 0n,
    providerKey: 'mojopay',
    providerSendFeeMinor: 100n,
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYABLE, 'mrc_1')), -10_000n, 'merchant_payable is debited exactly ₵100.00');
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'mojopay')), -9_900n, '₵99.00 leaves to the recipient');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 100n);
  assert.equal(entry.metadata?.providerSendFeeMinor, '100');

  const back = payoutFailed({
    ...CTX,
    payoutId: 'po_fee3',
    amountMinor: 10_000n,
    commissionMinor: 0n,
    providerKey: 'mojopay',
    providerSendFeeMinor: 100n,
    attempt: 1,
  });
  validateEntry(back);
  const fxBack = balanceEffects(back);
  assert.equal(fxBack.get(key(ACCOUNT_CODES.MERCHANT_PAYABLE, 'mrc_1')), 10_000n, 'a failed withdrawal refunds exactly the amount debited');
  assert.equal(fxBack.get(key(ACCOUNT_CODES.FEE_REVENUE)), -100n, 'the retained fee unwinds');
});

test('ledger: a failed MojoPay disbursement refunds the amount in full', () => {
  const entry = payoutAccountDisbursementFailed({
    ...CTX,
    payoutId: 'po_fee1',
    amountMinor: 10_000n,
    providerKey: 'mojopay',
    providerSendFeeMinor: 100n,
    attempt: 1,
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 10_000n, 'exactly ₵100.00 returns to the payout account — the debit was the amount, so the refund is the amount');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), -100n, 'the retained fee unwinds out of fee revenue');
  assert.equal(entry.metadata?.providerSendFeeRefundedMinor, '100');
});

/* ------------------------------------------------------------------ *
 * Dispatcher — routing + fee end to end
 * ------------------------------------------------------------------ */

interface RecordedEntry { postings: Array<{ account: { code: string }; direction: string; amount: bigint }> }

function dispatcherHarness(opts: {
  active: string | null;
  providers: string[];
  payout: Partial<DispatchablePayout>;
}) {
  const entries: RecordedEntry[] = [];
  const usedProviders: string[] = [];
  const sentAmounts: bigint[] = [];
  const stampedFees: Array<{ id: string; fee: bigint }> = [];
  const makeProvider = (providerKey: string) => ({
    key: providerKey,
    capabilities: { collections: true, payouts: true },
    async initiatePayout(req: { amount: { amount: bigint } }) {
      usedProviders.push(providerKey);
      sentAmounts.push(req.amount.amount);
      return { ok: true, value: { providerRef: `${providerKey.toUpperCase()}_REF`, status: 'processing' } };
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: 'succeeded', providerRef: `${providerKey.toUpperCase()}_REF` } };
    },
  });
  const payouts = {
    async findDueForDispatch() { return []; },
    async findProcessing() { return []; },
    async markProcessing() { return true; },
    async markPaid() { return true; },
    async markFailed() { return true; },
    async markFailedBeforeDispatch() { return true; },
    async markUnknown() { return true; },
    async recordDispatchAttemptFailed() {},
    async recordProviderFee(id: string, fee: bigint) { stampedFees.push({ id, fee }); },
  };
  const ledger = { async writeEntry(e: RecordedEntry) { entries.push(e); return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map(opts.providers.map((k) => [k, makeProvider(k) as never])),
    mode: 'live',
    defaultProviderKey: 'blupay',
    getActiveGatewayKey: async () => opts.active,
    log: () => {},
  });
  const payout = {
    id: '33333333-3333-4333-8333-333333333333',
    publicId: 'po_route1',
    merchantId: 'mrc_1',
    mode: 'live' as const,
    amountMinor: 10_000n,
    netMinor: 10_000n,
    currency: 'GHS',
    source: 'payout_account' as const,
    destination: { kind: 'mobile_money' as const, accountNumber: '0244000000', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: null,
    providerFeeMinor: null,
    dispatchAttempts: 0,
    ...opts.payout,
  } as DispatchablePayout;
  return { dispatcher, entries, usedProviders, sentAmounts, stampedFees, payout };
}

function totalDebitedFromPayoutAccount(entries: RecordedEntry[]): bigint {
  let total = 0n;
  for (const e of entries) {
    for (const p of e.postings) {
      if (p.account.code === 'merchant_payout' && p.direction === 'debit') total += p.amount;
    }
  }
  return total;
}

test('dispatcher: an unpinned disbursement rides the toggle — MojoPay debits ₵100 and sends ₵99.00', async () => {
  const h = dispatcherHarness({ active: 'mojopay', providers: ['blupay', 'mojopay'], payout: {} });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.usedProviders, ['mojopay'], 'the toggle picked the rail');
  assert.equal(totalDebitedFromPayoutAccount(h.entries), 10_000n, 'exactly the amount is debited — the 1% fee is deducted from the send, never added on top');
  assert.deepEqual(h.sentAmounts, [9_900n], 'the provider is instructed to send ₵99.00 — the recipient receives amount − fee');
  assert.deepEqual(h.stampedFees, [{ id: h.payout.id, fee: 100n }], 'the deducted fee is stamped on the payout row');
});

test('dispatcher: with the toggle on BluPay the same disbursement debits exactly ₵100 and sends ₵99.00', async () => {
  const h = dispatcherHarness({ active: 'blupay', providers: ['blupay', 'mojopay'], payout: {} });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.usedProviders, ['blupay']);
  assert.equal(totalDebitedFromPayoutAccount(h.entries), 10_000n, 'exactly the amount is debited — the 1% fee is deducted from the send, never added on top');
  assert.deepEqual(h.sentAmounts, [9_900n], 'the provider is instructed to send ₵99.00 — the recipient receives amount − fee');
  assert.deepEqual(h.stampedFees, [{ id: h.payout.id, fee: 100n }], 'the deducted fee is stamped on the payout row');
});

test('dispatcher: a recorded provider (pin) beats the toggle', async () => {
  const h = dispatcherHarness({ active: 'mojopay', providers: ['blupay', 'mojopay'], payout: { providerKey: 'blupay' } });
  await h.dispatcher.dispatchOne(h.payout);
  assert.deepEqual(h.usedProviders, ['blupay'], 'the row was created under BluPay — a flip does not reroute it');
  assert.equal(totalDebitedFromPayoutAccount(h.entries), 10_000n);
});

test('dispatcher: a toggle pointing at an unregistered provider falls back to the default', async () => {
  const h = dispatcherHarness({ active: 'mojopay', providers: ['blupay'], payout: {} });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.usedProviders, ['blupay']);
});

test('dispatcher: failing a MojoPay disbursement returns the full amount to the payout account', async () => {
  const h = dispatcherHarness({
    active: 'mojopay',
    providers: ['blupay', 'mojopay'],
    payout: { providerKey: 'mojopay', providerFeeMinor: 100n, dispatchAttempts: 1 },
  });
  await h.dispatcher.failPayout(h.payout, 'gateway said no', 1);
  let credited = 0n;
  for (const e of h.entries) {
    for (const p of e.postings) {
      if (p.account.code === 'merchant_payout' && p.direction === 'credit') credited += p.amount;
    }
  }
  assert.equal(credited, 10_000n, 'the reversal restores exactly the debited amount — the merchant never bears a send that never landed');
});

/* ------------------------------------------------------------------ *
 * Refund sender selection — the same rule, at send time
 * ------------------------------------------------------------------ */

function spySender(name: string, calls: string[]): RefundSender {
  return {
    async sendRefund() {
      calls.push(name);
      return { ok: true, providerRef: `${name.toUpperCase()}_REF` };
    },
  };
}

test('refunds: the sender follows the toggle at send time', async () => {
  const calls: string[] = [];
  let active: string | null = 'mojopay';
  const sender = makeGatewayRefundSender({
    senders: { blupay: spySender('blupay', calls), mojopay: spySender('mojopay', calls) },
    resolveActiveGatewayKey: async () => active,
    defaultProviderKey: 'blupay',
  });
  const input = { amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' };
  await sender.sendRefund(input);
  assert.deepEqual(calls, ['mojopay']);

  active = 'blupay';
  await sender.sendRefund(input);
  assert.deepEqual(calls, ['mojopay', 'blupay'], 'a flip between approvals moves the next send');

  active = null;
  await sender.sendRefund(input);
  assert.deepEqual(calls, ['mojopay', 'blupay', 'blupay'], 'no toggle → the default rail sends');
});

test('refunds: when the active rail has no sender, the default rail sends', async () => {
  const calls: string[] = [];
  const sender = makeGatewayRefundSender({
    senders: { blupay: spySender('blupay', calls) },
    resolveActiveGatewayKey: async () => 'mojopay',
    defaultProviderKey: 'blupay',
  });
  const r = await sender.sendRefund({ amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' });
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['blupay'], 'MojoPay toggled on but its sender unconfigured → BluPay sends rather than the refund parking');
});
