/**
 * Yebeck payout status resolution — how a sent payout becomes paid
 * (2026-11-27).
 *
 * The only paths to 'paid' run through the dispatcher: a synchronous
 * 'succeeded' at initiation, or pollProcessing re-querying the
 * provider. Both go through YebeckProviderV1.queryPayoutStatus, so
 * if that read can never confirm success, a payout whose money has
 * already landed sits at 'processing' forever. Two defects lived
 * here:
 *
 *   1. queryPayoutStatus returned 'unknown' on a 404 from
 *      GET /disbursements/{reference} with NO fallback — while
 *      queryCollectionStatus falls back to GET /status/{reference}
 *      on exactly that 404. The disbursement read was never
 *      exercised live (no disbursement had ever been sent end to
 *      end), so the asymmetry was invisible until payouts started
 *      flowing.
 *   2. toStatusResult read only data.status after one unwrap — a
 *      disbursement read nesting the record one level deeper
 *      (data.disbursement.status) or naming the field `state`
 *      read as 'unknown' too.
 *
 * Provider truth only throughout: nothing here invents a success —
 * a 404 on both reads is 'unknown' (never paid, never failed), and
 * a 'failed' read stays failed. markPaid itself is a plain UPDATE
 * and pollProcessing writes no ledger entry, so a repeated poll
 * cannot double-mark or double-credit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { YebeckProviderV1 } from '@primemarketpay/provider-yebeck';
import { PayoutDispatcher } from '@primemarketpay/worker';

type StubRoute = { status: number; json: unknown };

function stubFetchByUrl(routes: Array<{ match: string; res: StubRoute }>, seen: string[]) {
  return (async (url: string | URL, init?: { body?: string }) => {
    const u = String(url);
    seen.push(u);
    const route = routes.find((r) => u.includes(r.match));
    const res = route?.res ?? { status: 404, json: { message: 'not found' } };
    // HttpClient reads res.ok, res.status, res.text() and
    // res.headers.entries() — the stub must carry all four.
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

function providerWithFetch(routes: Array<{ match: string; res: StubRoute }>, seen: string[]) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stubFetchByUrl(routes, seen);
  const provider = new YebeckProviderV1(CFG);
  return { provider, restore: () => { globalThis.fetch = originalFetch; } };
}

test('queryPayoutStatus: 404 on the disbursement read falls back to /status/ and resolves succeeded', async () => {
  const seen: string[] = [];
  const { provider, restore } = providerWithFetch([
    { match: '/disbursements/MVN-FALLBACK', res: { status: 404, json: { message: 'not found' } } },
    {
      match: '/status/MVN-FALLBACK',
      res: { status: 200, json: { success: true, data: { reference: 'MVN-FALLBACK', status: 'successful', amount: 1, fee: 0 } } },
    },
  ], seen);
  try {
    const r = await provider.queryPayoutStatus('MVN-FALLBACK', CTX);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.status, 'succeeded');
    assert.ok(seen.some((u) => u.includes('/disbursements/MVN-FALLBACK')), 'tried the disbursement read first');
    assert.ok(seen.some((u) => u.includes('/status/MVN-FALLBACK')), 'fell back to the status endpoint');
  } finally {
    restore();
  }
});

test('queryPayoutStatus: a nested disbursement record still resolves', async () => {
  const seen: string[] = [];
  const { provider, restore } = providerWithFetch([
    {
      match: '/disbursements/MVN-NESTED',
      res: { status: 200, json: { success: true, data: { disbursement: { reference: 'MVN-NESTED', status: 'successful', amount: 1, fee: 0 } } } },
    },
  ], seen);
  try {
    const r = await provider.queryPayoutStatus('MVN-NESTED', CTX);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.status, 'succeeded');
  } finally {
    restore();
  }
});

test('queryPayoutStatus: failed stays failed, never paid', async () => {
  const seen: string[] = [];
  const { provider, restore } = providerWithFetch([
    {
      match: '/disbursements/MVN-FAILED',
      res: { status: 200, json: { success: true, data: { reference: 'MVN-FAILED', status: 'failed', amount: 1, fee: 0 } } },
    },
  ], seen);
  try {
    const r = await provider.queryPayoutStatus('MVN-FAILED', CTX);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.status, 'failed');
  } finally {
    restore();
  }
});

test('queryPayoutStatus: 404 on both reads is unknown — never paid, never failed', async () => {
  const seen: string[] = [];
  const { provider, restore } = providerWithFetch([
    { match: '/disbursements/MVN-GONE', res: { status: 404, json: { message: 'not found' } } },
    { match: '/status/MVN-GONE', res: { status: 404, json: { message: 'not found' } } },
  ], seen);
  try {
    const r = await provider.queryPayoutStatus('MVN-GONE', CTX);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.status, 'unknown');
  } finally {
    restore();
  }
});

test('initiatePayout: a 201 reporting successful is succeeded at initiation (sync-paid path)', async () => {
  const seen: string[] = [];
  const { provider, restore } = providerWithFetch([
    {
      match: '/disbursements',
      res: { status: 201, json: { success: true, data: { reference: 'MVN-SYNC', status: 'successful', amount: 1, fee: 0 } } },
    },
  ], seen);
  try {
    const r = await provider.initiatePayout(
      {
        payoutId: 'po_sync',
        reference: 'po_sync',
        amount: { amount: 100n, currency: 'GHS' },
        destination: { kind: 'mobile_money', msisdn: '233248774213', network: 'MTN', accountName: 'Test' },
        narration: 'test',
        idempotencyKey: 'payout:sync',
      } as never,
      CTX,
    );
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.status, 'succeeded');
    assert.equal(r.value.providerRef, 'MVN-SYNC');
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ *
 * Dispatcher idempotency + the approval path
 * ------------------------------------------------------------------ */

function yebeckDispatcherHarness(queryStatus: 'succeeded' | 'failed' | 'processing', initiateStatus: 'succeeded' | 'processing' = 'processing') {
  const entries: Array<{ idempotencyKey: string }> = [];
  const calls = { markPaid: [] as string[], markFailed: [] as string[], markProcessing: [] as string[] };
  const paidIds = new Set<string>();
  const row = {
    id: '44444444-4444-4444-8444-444444444444',
    publicId: 'po_yebeck1',
    merchantId: 'mrc_1',
    mode: 'live' as const,
    amountMinor: 100n,
    netMinor: 100n,
    currency: 'GHS',
    source: 'payout_account' as const,
    destination: { kind: 'mobile_money' as const, accountNumber: '0248774213', accountName: 'Test', bankCode: null, network: 'MTN' },
    providerKey: 'yebeck',
    providerRef: 'MVN-YEBECK1',
    dispatchAttempts: 1,
  };
  const payouts = {
    async findDueForDispatch() { return []; },
    // Models the real repo: once markPaid lands, the row is 'paid'
    // and findProcessing no longer returns it.
    async findProcessing() { return paidIds.has(row.id) ? [] : [{ ...row }]; },
    async markProcessing(id: string) { calls.markProcessing.push(id); return true; },
    async markPaid(id: string) { calls.markPaid.push(id); paidIds.add(id); return true; },
    async markFailed(id: string) { calls.markFailed.push(id); return true; },
    async recordDispatchAttemptFailed() {},
  };
  const ledger = { async writeEntry(e: { idempotencyKey: string }) { entries.push(e); return { written: true }; } };
  const provider = {
    key: 'yebeck',
    capabilities: { collections: true, payouts: true },
    async lookupAccountName() { return 'Test'; },
    async initiatePayout() { return { ok: true, value: { providerRef: 'MVN-YEBECK1', status: initiateStatus } }; },
    async queryPayoutStatus() { return { ok: true, value: { status: queryStatus, providerRef: 'MVN-YEBECK1' } }; },
  };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['yebeck', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'yebeck',
    log: () => {},
  });
  return { dispatcher, entries, calls, row };
}

test('pollProcessing twice does not double-mark: the second poll finds nothing left to resolve', async () => {
  const h = yebeckDispatcherHarness('succeeded');
  const first = await h.dispatcher.pollProcessing();
  assert.equal(first.resolved, 1);
  assert.equal(h.calls.markPaid.length, 1);
  assert.equal(h.entries.length, 0, 'resolving a payout writes no ledger entry');
  const second = await h.dispatcher.pollProcessing();
  assert.equal(second.resolved, 0);
  assert.equal(second.examined, 0, 'the paid row is no longer processing');
  assert.equal(h.calls.markPaid.length, 1, 'markPaid ran exactly once');
  assert.equal(h.entries.length, 0, 'no second ledger entry');
});

test('an approved payout (post-approval) that Yebeck confirms at initiation lands paid in one dispatch', async () => {
  const h = yebeckDispatcherHarness('succeeded', 'succeeded');
  // A fresh dispatchable row: no provider reference yet (the harness
  // row carries one because pollProcessing reads it back that way).
  const outcome = await h.dispatcher.dispatchOne({ ...h.row, providerRef: null, status: 'approved' } as never);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(outcome, { kind: 'sent', status: 'succeeded' });
  assert.equal(h.calls.markPaid.length, 1);
  assert.equal(h.entries.length, 1, 'one ledger debit, at dispatch');
});

test('an approved payout whose initiation stays processing is not paid until the re-query confirms it', async () => {
  const h = yebeckDispatcherHarness('succeeded', 'processing');
  const outcome = await h.dispatcher.dispatchOne({ ...h.row, providerRef: null, status: 'approved' } as never);
  assert.deepEqual(outcome, { kind: 'sent', status: 'processing' });
  assert.equal(h.calls.markPaid.length, 0, 'accepted is not landed');
  const resolved = await h.dispatcher.pollProcessing();
  assert.equal(resolved.resolved, 1);
  assert.equal(h.calls.markPaid.length, 1);
  assert.equal(h.entries.length, 1, 'still exactly one ledger debit');
});
