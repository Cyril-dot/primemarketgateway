/**
 * Yebeck initiation failures must surface Yebeck's real reason (2026-11-27).
 *
 * A GH₵10 ZentraPay deposit failed at initiation with "Yebeck reported
 * the collection as failed at initiation: no reason given" — and the
 * failure left no trace anywhere (no log line, no attempt row). Two
 * defects compounded:
 *
 *   1. The adapter's 'failed' branches read only data.message, so a
 *      reason carried in data.reason / data.error / data.detail /
 *      data.errors, or in the top-level envelope, collapsed to
 *      "no reason given".
 *   2. The /momo handler returned the 402 silently and its context
 *      carried recordAttempt: () => {} — the Yebeck request/response
 *      was discarded, never logged, never persisted.
 *
 * These tests pin the first defect at the adapter boundary: every
 * shape Yebeck might carry a reason in must reach the error message.
 * The handler-side logging + attempt recording is pinned in
 * tests/checkout-momo.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { YebeckProviderV1 } from '@primemarketpay/provider-yebeck';
import { extractFailureReason } from '@primemarketpay/provider-yebeck/mapper.js';

type StubRoute = { status: number; json: unknown };

function stubFetchByUrl(routes: Array<{ match: string; res: StubRoute }>) {
  return (async (url: string | URL, init?: { body?: string }) => {
    const u = String(url);
    const route = routes.find((r) => u.includes(r.match));
    const res = route?.res ?? { status: 404, json: { message: 'not found' } };
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: new Map<string, string>(),
      text: async () => JSON.stringify(res.json),
    };
  }) as unknown as typeof fetch;
}

const CFG = {
  providerKey: 'yebeck',
  adapterVersion: 'v1',
  mode: 'live' as const,
  enabled: true,
  priority: 0,
  weight: 1,
  baseUrl: 'https://api.yebeck.com/api/v1',
  credentials: { apiKey: 'ybk_live_test' },
};

const CTX = { correlationId: 'test', recordAttempt: () => {}, log: () => {} } as never;

function providerWithFetch(routes: Array<{ match: string; res: StubRoute }>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stubFetchByUrl(routes);
  const provider = new YebeckProviderV1(CFG);
  return { provider, restore: () => { globalThis.fetch = originalFetch; } };
}

const COLLECT_REQ = {
  chargeId: 'chg_test1',
  reference: 'order-1',
  amount: { amount: 1020n, currency: 'GHS' as const },
  method: 'mobile_money' as const,
  network: 'MTN' as const,
  description: 'Test payment',
  customer: { msisdn: '0248774213' },
  callbackUrl: 'https://hooks.test/provider/yebeck/callback',
  idempotencyKey: 'idem-1',
};

test('collection failed with data.message surfaces the message, not "no reason given"', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 201, json: { success: true, data: { reference: 'MVN-1', status: 'failed', message: 'Insufficient balance' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Insufficient balance/);
    assert.doesNotMatch(r.error.message, /no reason given/);
  } finally { restore(); }
});

test('collection failed with data.reason surfaces the reason', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 201, json: { success: true, data: { reference: 'MVN-1', status: 'failed', reason: 'Duplicate pending collection for this number' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Duplicate pending collection for this number/);
  } finally { restore(); }
});

test('collection failed with the reason only on the top-level envelope surfaces it', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 200, json: { success: false, message: 'Top level reason', data: { reference: 'MVN-1', status: 'failed' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Top level reason/);
  } finally { restore(); }
});

test('collection failed with data.error string surfaces it', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 201, json: { success: true, data: { reference: 'MVN-1', status: 'failed', error: 'Account blocked' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Account blocked/);
  } finally { restore(); }
});

test('collection failed with no reason anywhere still says "no reason given"', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 201, json: { success: true, data: { reference: 'MVN-1', status: 'failed' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /no reason given/);
  } finally { restore(); }
});

test('non-2xx with the reason nested in data surfaces it instead of the generic text', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/collections', res: { status: 400, json: { success: false, data: { message: 'Nested reason' } } } },
  ]);
  try {
    const r = await provider.initiateCollection(COLLECT_REQ, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Nested reason/);
    assert.match(r.error.message, /HTTP 400/);
  } finally { restore(); }
});

test('payout failed with data.error surfaces it', async () => {
  const { provider, restore } = providerWithFetch([
    { match: '/disbursements', res: { status: 201, json: { success: true, data: { reference: 'MVN-P1', status: 'failed', error: 'Payout blocked by risk' } } } },
  ]);
  try {
    const r = await provider.initiatePayout({
      payoutId: 'po_test1',
      reference: 'payout-1',
      amount: { amount: 1000n, currency: 'GHS' as const },
      destination: { kind: 'mobile_money', msisdn: '0248774213', network: 'MTN' as const, accountName: 'Test' },
      narration: 'Test payout',
      idempotencyKey: 'idem-p1',
    }, CTX);
    assert.equal(r.ok, false);
    assert.match(r.error.message, /Payout blocked by risk/);
  } finally { restore(); }
});

test('extractFailureReason: message, reason, detail, error object, errors array, top level', () => {
  assert.equal(extractFailureReason({ message: 'm' }), 'm');
  assert.equal(extractFailureReason({ reason: 'r' }), 'r');
  assert.equal(extractFailureReason({ detail: 'd' }), 'd');
  assert.equal(extractFailureReason({ error: { message: 'em' } }), 'em');
  assert.equal(extractFailureReason({ errors: [{ message: 'first' }, { message: 'second' }] }), 'first');
  assert.equal(extractFailureReason({ errors: ['plain'] }), 'plain');
  assert.equal(extractFailureReason({}, { message: 'top' }), 'top');
  assert.equal(extractFailureReason({ status: 'failed' }, { success: false }), undefined);
  assert.equal(extractFailureReason(null, undefined, { reason: 'late' }), 'late');
});
