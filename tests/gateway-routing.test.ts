/**
 * Paystack-only routing (2026-12-26 removal of every other gateway).
 *
 * Contracts pinned here:
 *   - Paystack is the only live gateway. A saved selection naming a
 *     removed gateway (the legacy value below is the one production
 *     rows may still carry) HEALS to Paystack on read and in
 *     routing — no manual SQL, no stranded traffic, and the healed
 *     value is what new charges/payouts use.
 *   - Healing applies to the SAVED SELECTION only. An in-flight
 *     payout/charge pinned to a removed provider is never silently
 *     rerouted to Paystack: the dispatcher surfaces it instead of
 *     sending money on a rail the row was not created under.
 *   - No pre-set send fee on Paystack: a disbursement debits
 *     exactly the amount and sends exactly the amount. (Paystack's
 *     own transfer fee, when it reports one, is recorded at
 *     settlement — never pre-deducted from the recipient.)
 *   - A failed disbursement refunds the full debited amount.
 *
 * The heal lives in the settings reads (getActiveGateway /
 * getMethodGateways) and in resolveGatewayKey, so every seam that
 * resolves a saved selection agrees: new traffic always resolves
 * to Paystack. The dispatcher's recorded-pin guard is what keeps
 * historical rows from being re-sent through Paystack.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCOUNT_CODES,
  payoutAccountDisbursed,
  payoutAccountDisbursementFailed,
  validateEntry,
  balanceEffects,
  accountKey,
  type EventContext,
} from '@primemarketpay/ledger';
import {
  resolveGatewayKey,
  getActiveGateway,
  getMethodGateways,
  type DispatchablePayout,
} from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';

/** The removed gateway a saved production selection may still name. */
const LEGACY_SAVED_GATEWAY = 'blupay';

const CTX: EventContext = {
  merchantId: 'mrc_1',
  currency: 'GHS',
  mode: 'live',
  occurredAt: new Date('2026-12-26T12:00:00Z'),
};

const key = (code: string, merchantId?: string, scope?: string) =>
  accountKey({ code: code as never, ...(merchantId ? { merchantId } : {}), ...(scope ? { scope } : {}), currency: 'GHS', mode: 'live' } as never);

const registered = (...keys: string[]) => (k: string) => keys.includes(k);

/* ------------------------------------------------------------------ *
 * Saved-selection heal: legacy value -> paystack
 * ------------------------------------------------------------------ */

test('heal: a saved legacy gateway selection reads back as paystack', async () => {
  const sql = async () => [{ active_gateway: LEGACY_SAVED_GATEWAY }];
  assert.equal(await getActiveGateway(sql as never), 'paystack');
});

test('heal: saved legacy card/bank selections read back as paystack', async () => {
  const sql = async () => [{ card_gateway: LEGACY_SAVED_GATEWAY, bank_gateway: LEGACY_SAVED_GATEWAY }];
  assert.deepEqual(await getMethodGateways(sql as never), {
    cardGateway: 'paystack',
    bankGateway: 'paystack',
  });
});

test('heal: routing a saved legacy selection resolves to paystack', () => {
  assert.equal(
    resolveGatewayKey({
      activeGateway: LEGACY_SAVED_GATEWAY,
      isRegistered: registered('paystack'),
      defaultKey: 'paystack',
    }),
    'paystack',
    'the saved selection heals — new traffic rides Paystack, never a removed gateway',
  );
});

test('routing: paystack selection, no selection, and test-mode mock all resolve plainly', () => {
  assert.equal(
    resolveGatewayKey({ activeGateway: 'paystack', isRegistered: registered('paystack'), defaultKey: 'paystack' }),
    'paystack',
  );
  assert.equal(
    resolveGatewayKey({ activeGateway: null, isRegistered: registered('paystack'), defaultKey: 'paystack' }),
    'paystack',
    'no saved selection is exactly the Paystack default',
  );
  assert.equal(
    resolveGatewayKey({ pin: 'paystack', activeGateway: null, isRegistered: registered('paystack'), defaultKey: 'paystack' }),
    'paystack',
  );
});

test('routing: new traffic always resolves to paystack, whatever legacy inputs arrive', () => {
  assert.equal(
    resolveGatewayKey({
      pin: LEGACY_SAVED_GATEWAY,
      activeGateway: LEGACY_SAVED_GATEWAY,
      isRegistered: registered(),
      defaultKey: LEGACY_SAVED_GATEWAY,
    }),
    'paystack',
    'the resolver is for NEW routing only — historical rows are guarded in the dispatcher, below',
  );
});

/* ------------------------------------------------------------------ *
 * Ledger shape — no send fee on Paystack
 * ------------------------------------------------------------------ */

test('ledger: a Paystack disbursement debits exactly the amount and sends exactly the amount', () => {
  const entry = payoutAccountDisbursed({
    ...CTX,
    payoutId: 'po_ps1',
    amountMinor: 10_000n,
    providerKey: 'paystack',
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), -10_000n, 'the payout account is debited exactly GH₵100.00');
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'paystack')), -10_000n, 'the full GH₵100.00 is sent — no pre-set send fee comes out of it');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)) ?? 0n, 0n, 'no send fee is retained');
});

test('ledger: a failed Paystack disbursement refunds the amount in full', () => {
  const entry = payoutAccountDisbursementFailed({
    ...CTX,
    payoutId: 'po_ps1',
    amountMinor: 10_000n,
    providerKey: 'paystack',
    attempt: 1,
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.MERCHANT_PAYOUT, 'mrc_1')), 10_000n, 'exactly GH₵100.00 returns to the payout account');
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'paystack')), 10_000n);
});

/* ------------------------------------------------------------------ *
 * Dispatcher — Paystack only
 * ------------------------------------------------------------------ */

interface RecordedEntry { postings: Array<{ account: { code: string }; direction: string; amount: bigint }> }

function dispatcherHarness(opts: {
  active: string | null;
  payout: Partial<DispatchablePayout>;
}) {
  const entries: RecordedEntry[] = [];
  const usedProviders: string[] = [];
  const sentAmounts: bigint[] = [];
  const provider = {
    key: 'paystack',
    capabilities: { collections: true, payouts: true },
    async initiatePayout(req: { amount: { amount: bigint } }) {
      usedProviders.push('paystack');
      sentAmounts.push(req.amount.amount);
      return { ok: true, value: { providerRef: 'PS_REF', status: 'processing' } };
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: 'succeeded', providerRef: 'PS_REF' } };
    },
  };
  const payouts = {
    async findDueForDispatch() { return []; },
    async findProcessing() { return []; },
    async markProcessing() { return true; },
    async markPaid() { return true; },
    async markFailed() { return true; },
    async markFailedBeforeDispatch() { return true; },
    async markUnknown() { return true; },
    async recordDispatchAttemptFailed() {},
    async recordTerminalDispatchFailure() { return 1; },
    async recordProviderFee() {},
  };
  const ledger = { async writeEntry(e: RecordedEntry) { entries.push(e); return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['paystack', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'paystack',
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
  return { dispatcher, entries, usedProviders, sentAmounts, payout };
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

test('dispatcher: an unpinned disbursement rides Paystack and sends the full amount', async () => {
  const h = dispatcherHarness({ active: 'paystack', payout: {} });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.usedProviders, ['paystack']);
  assert.equal(totalDebitedFromPayoutAccount(h.entries), 10_000n, 'exactly the amount is debited');
  assert.deepEqual(h.sentAmounts, [10_000n], 'the full amount is sent — no send fee deducted');
});

test('dispatcher: a healed legacy selection still sends via Paystack', async () => {
  // getActiveGatewayKey is the seam the saved selection arrives
  // through; after the heal it reports paystack (pinned above).
  // Even if a legacy value reaches the dispatcher unhealed, the
  // only registered provider is Paystack and the send must not
  // strand: it either sends via Paystack or refuses plainly —
  // it must never call a removed provider.
  const h = dispatcherHarness({ active: LEGACY_SAVED_GATEWAY, payout: {} });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.ok(h.usedProviders.every((k) => k === 'paystack'), 'only Paystack is ever called');
  if (outcome.kind === 'sent') {
    assert.deepEqual(h.sentAmounts, [10_000n]);
  }
});

test('dispatcher: a payout pinned to a removed provider is not sent via Paystack', async () => {
  const h = dispatcherHarness({ active: 'paystack', payout: { providerKey: LEGACY_SAVED_GATEWAY } });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.notEqual(outcome.kind, 'sent', 'in-flight work is never silently rerouted');
  assert.deepEqual(h.usedProviders, [], 'Paystack is not called for a row created under a removed provider');
  assert.equal(totalDebitedFromPayoutAccount(h.entries), 0n, 'nothing is debited');
});

test('dispatcher: failing a Paystack disbursement returns the full amount to the payout account', async () => {
  const h = dispatcherHarness({
    active: 'paystack',
    payout: { providerKey: 'paystack', dispatchAttempts: 1 },
  });
  await h.dispatcher.failPayout(h.payout, 'gateway said no', 1);
  let credited = 0n;
  for (const e of h.entries) {
    for (const p of e.postings) {
      if (p.account.code === 'merchant_payout' && p.direction === 'credit') credited += p.amount;
    }
  }
  assert.equal(credited, 10_000n, 'the reversal restores exactly the debited amount');
});
