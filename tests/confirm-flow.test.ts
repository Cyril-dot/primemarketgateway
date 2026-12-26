/**
 * Payment-confirmation regression tests (2026-12-26 live stuck
 * confirmation): every path that can leave a paid charge spinning
 * on "Confirming your payment" — created-status settlement,
 * abandoned grace measured from prompt time, wrong whsec_
 * blocking the legacy webhook signature, duplicate settlement.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { StatusPoller, type PollableCharge } from '@primemarketpay/worker';
import { PaystackProviderV1 } from '@primemarketpay/provider-paystack';
import type { PaymentsRepo, LedgerRepo } from '@primemarketpay/db';
import type { PaymentProvider } from '@primemarketpay/providers-contract';

const MERCHANT = '11111111-1111-4111-8111-111111111111';
const SECRET = 'sk_test_mocksecretkey1234';

function harness(reported: string, amount = 103n) {
  const state = {
    updates: [] as string[],
    schedules: [] as { wait: number | null; attempts: number }[],
    ledger: [] as string[],
    logs: [] as string[],
  };
  const payments = {
    async updateChargeStatus(_id: string, status: string) {
      state.updates.push(status);
      return { changed: true, previous: 'processing' };
    },
    async schedulePoll(_id: string, wait: number | null, attempts: number) {
      state.schedules.push({ wait, attempts });
    },
    async openReviewItem() {},
    async getFeeOverride() { return null; },
  } as unknown as PaymentsRepo;
  const ledger = {
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = state.ledger.includes(entry.idempotencyKey);
      if (!replay) state.ledger.push(entry.idempotencyKey);
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  } as unknown as LedgerRepo;
  const provider = {
    key: 'paystack',
    version: 'v1',
    async queryCollectionStatus() {
      return { ok: true, value: { status: reported, amount: { amount, currency: 'GHS' }, providerRef: 'plink-test-momo-1' } };
    },
  } as unknown as PaymentProvider;
  const poller = new StatusPoller({
    payments, ledger,
    providers: new Map([['paystack', provider]]),
    mode: 'live',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 100, reserveBps: 0 },
    log: (_l, msg) => { state.logs.push(msg); },
  });
  return { poller, state };
}

function charge(over: Partial<PollableCharge> = {}): PollableCharge {
  return {
    id: 'chg-uuid', publicId: 'chg_confirm1', intentId: 'int-uuid',
    intentPublicId: 'pi_confirm1', reference: 'plink_test_1',
    merchantId: MERCHANT, mode: 'live', amountMinor: 103n, currency: 'GHS',
    status: 'processing', settledProviderKey: null, providerKey: 'paystack',
    nextAction: null, providerRef: 'plink-test-momo-1', pollAttempts: 0,
    createdAt: new Date(), primemarketpayFeeMinorPinned: 3n,
    collectionFeeBpsPinned: 100, ...over,
  } as PollableCharge;
}

test('verify success settles + credits once; repeat poll writes no second credit', async () => {
  const { poller, state } = harness('succeeded');
  const first = await poller.pollOne(charge());
  assert.equal(first.kind, 'resolved');
  assert.deepEqual(state.updates, ['succeeded']);
  assert.equal(state.ledger.length, 1);
  assert.ok(state.logs.some((l) => l.includes('[PM-CONFIRM] resolved')));
  const second = await poller.pollOne(charge({ status: 'succeeded' }));
  assert.equal(second.kind, 'resolved');
  assert.equal(state.ledger.length, 1, 'duplicate settlement must not double-credit');
});

test('paid charge left in created bridges via processing and settles', async () => {
  const { poller, state } = harness('succeeded');
  const out = await poller.pollOne(charge({ status: 'created' }));
  assert.equal(out.kind, 'resolved');
  assert.deepEqual(state.updates, ['processing', 'succeeded']);
  assert.equal(state.ledger.length, 1);
});

test('abandoned grace runs from prompt time, not old charge creation', async () => {
  const { poller, state } = harness('expired');
  const out = await poller.pollOne(charge({
    status: 'requires_action',
    createdAt: new Date(Date.now() - 60 * 60_000),
    actionStartedAt: new Date(Date.now() - 60_000),
    pollAttempts: 40,
  }));
  assert.equal(out.kind, 'still_pending', 'fresh OTP/prompt must not be failed by old intent age');
  assert.deepEqual(state.updates, []);
  assert.ok((state.schedules[0]?.wait ?? 999) <= 15, 'in-window wait capped so sweep stays close');
});

test('abandoned after the action window resolves failed, no credit', async () => {
  const { poller, state } = harness('expired');
  const out = await poller.pollOne(charge({
    createdAt: new Date(Date.now() - 60 * 60_000),
    actionStartedAt: new Date(Date.now() - 20 * 60_000),
  }));
  assert.equal(out.kind, 'resolved');
  assert.deepEqual(state.updates, ['failed']);
  assert.equal(state.ledger.length, 0);
});

test('pending then success across polls flips confirmation', async () => {
  const pending = harness('processing');
  assert.equal((await pending.poller.pollOne(charge())).kind, 'still_pending');
  const done = harness('succeeded');
  assert.equal((await done.poller.pollOne(charge())).kind, 'resolved');
});

function paystack(extra: Record<string, unknown> = {}) {
  return new PaystackProviderV1({
    providerKey: 'paystack', adapterVersion: 'v1', mode: 'test',
    enabled: true, priority: 0, weight: 1, baseUrl: 'https://api.paystack.co',
    credentials: { secretKey: SECRET, ...extra } as never,
  });
}

test('wrong whsec_ (WHK code) does not block valid legacy webhook signature', () => {
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'plink-test-momo-1', amount: 103, status: 'success' } });
  const legacy = createHmac('sha512', SECRET).update(body).digest('hex');
  const t = Math.floor(Date.now() / 1000);
  const p = paystack({ webhookSecret: 'WHK_58d7402c' });
  const res = p.verifyCallback({
    body,
    headers: { 'paystack-signature': `t=${t},v1=whk_x:deadbeef`, 'x-paystack-signature': legacy },
    receivedAt: new Date().toISOString(),
  });
  assert.equal(res.ok, true);
});

test('both signatures wrong still rejects webhook', () => {
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'x', amount: 103 } });
  const t = Math.floor(Date.now() / 1000);
  const p = paystack({ webhookSecret: 'whsec_wrong' });
  const res = p.verifyCallback({
    body,
    headers: { 'paystack-signature': `t=${t},v1=whk_x:deadbeef`, 'x-paystack-signature': 'deadbeef' },
    receivedAt: new Date().toISOString(),
  });
  assert.equal(res.ok, false);
});
