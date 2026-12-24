/**
 * Payout rate-limit permanent fix (owner order, 2026-10-26).
 *
 * The 22afro payout po_507b14c11b184d1a stuck at `approved` on 2026-10-26
 * with `BluPay payout rejected: HTTP 429`: the sweep used to fire every
 * due payout back-to-back, and a burst of BluPay cashouts inside seconds
 * trips the provider's rate limit. Worse, the failed payout stayed due,
 * so the next sweep fired it straight back into the same throttle.
 *
 * Contracts pinned here:
 *   - A 429 rejection (message `HTTP 429`, or code PROVIDER_UNAVAILABLE)
 *     defers the payout: scheduled_for is pushed out by an exponential
 *     backoff (1, 2, 4, 8, then 15 minutes by attempt count). The payout
 *     stays `approved` — deferral is a delay, not a status change — and
 *     the failure is still recorded first.
 *   - A non-rate-limited rejection does NOT defer (unchanged behaviour).
 *   - The sweep paces dispatches (dispatchIntervalMs between sends) and
 *     stops at once on a rate limit: payouts not yet attempted stay due
 *     for the next sweep instead of each collecting their own 429.
 *   - Timeouts are untouched by this fix: a thrown AMBIGUOUS error never
 *     reaches the deferral branch (it propagates to the sweep's catch).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { type DispatchablePayout } from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';

type ProviderResult =
  | { ok: true; value: { providerRef: string; status: 'processing' } }
  | { ok: false; error: { code: string; message: string } };

function payoutHarness(opts: {
  script: ProviderResult[];
  due: Array<Partial<DispatchablePayout>>;
  dispatchIntervalMs?: number;
}) {
  const attempted: string[] = [];
  const sleeps: number[] = [];
  const failedAttempts: string[] = [];
  const failedBeforeDispatch: Array<{ id: string; reason: string }> = [];
  const markedUnknown: Array<{ id: string; reason: string }> = [];
  const strikes: Array<{ id: string; reason: string; code: string }> = [];
  const deferred: Array<{ id: string; until: Date }> = [];
  let call = 0;
  const provider = {
    key: 'blupay',
    capabilities: { collections: true, payouts: true },
    async initiatePayout(req: { payoutId: string }) {
      attempted.push(req.payoutId);
      const result = opts.script[Math.min(call, opts.script.length - 1)] as ProviderResult;
      call++;
      return result;
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: 'succeeded', providerRef: 'BLUPAY_REF' } };
    },
  };
  const base = {
    merchantId: 'mrc_1',
    mode: 'live' as const,
    amountMinor: 10_000n,
    netMinor: 10_000n,
    currency: 'GHS',
    source: 'payout_account' as const,
    destination: { kind: 'mobile_money' as const, accountNumber: '0244000000', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: 'blupay',
    providerFeeMinor: null,
  };
  const due = opts.due.map((p, i) => ({
    ...base,
    id: `33333333-3333-4333-8333-33333333333${i}`,
    publicId: `po_rate${i}`,
    dispatchAttempts: 0,
    ...p,
  })) as DispatchablePayout[];
  const payouts = {
    async findDueForDispatch() { return due; },
    async findProcessing() { return []; },
    async markProcessing() { return true; },
    async markPaid() { return true; },
    async markFailed() { return true; },
    async markFailedBeforeDispatch(id: string, reason: string) { failedBeforeDispatch.push({ id, reason }); return true; },
    async markUnknown(id: string, reason: string) { markedUnknown.push({ id, reason }); return true; },
    async recordTerminalDispatchFailure(id: string, reason: string, code: string) { strikes.push({ id, reason, code }); return 1; },
    async recordDispatchAttemptFailed(id: string) { failedAttempts.push(id); },
    async recordProviderFee() {},
    async deferDispatch(id: string, until: Date) { deferred.push({ id, until }); },
  };
  const ledger = { async writeEntry() { return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['blupay', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'blupay',
    dispatchIntervalMs: opts.dispatchIntervalMs ?? 10,
    sleep: async (ms: number) => { sleeps.push(ms); },
    log: () => {},
  });
  return { dispatcher, attempted, sleeps, failedAttempts, failedBeforeDispatch, markedUnknown, strikes, deferred, due };
}

const rateLimitError = { code: 'PROVIDER_ERROR', message: 'BluPay payout rejected: HTTP 429' };

test('dispatcher: a 429 rejection defers the payout by 1 minute on the first failure', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: rateLimitError }],
    due: [{ dispatchAttempts: 0 }],
  });
  const t0 = Date.now();
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.equal((outcome as { rateLimited?: boolean }).rateLimited, true);
  assert.deepEqual(h.failedAttempts, [h.due[0].id], 'the failure is recorded first');
  assert.equal(h.deferred.length, 1, 'the payout is deferred, not parked');
  assert.equal(h.deferred[0].id, h.due[0].id);
  const waitMs = h.deferred[0].until.getTime() - t0;
  assert.ok(waitMs >= 59_000 && waitMs <= 65_000, `first 429 waits ~1 minute, got ${waitMs}ms`);
});

test('dispatcher: backoff grows with attempts — third failure waits ~4 minutes', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: rateLimitError }],
    due: [{ dispatchAttempts: 2 }],
  });
  const t0 = Date.now();
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.deferred.length, 1);
  const waitMs = h.deferred[0].until.getTime() - t0;
  assert.ok(waitMs >= 239_000 && waitMs <= 245_000, `third 429 waits ~4 minutes, got ${waitMs}ms`);
});

test('dispatcher: a 429 via PROVIDER_UNAVAILABLE code also defers', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', message: 'blupay unreachable on initiatePayout: socket hangup' } }],
    due: [{}],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.equal((outcome as { rateLimited?: boolean }).rateLimited, true);
  assert.equal(h.deferred.length, 1);
});

test('dispatcher: a non-rate-limited rejection does NOT defer — it is strike 1 of the two-strike rule, not an instant fail (owner order, 2026-11-27, refined)', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'VALIDATION_REJECTED', message: 'bad account number' } }],
    due: [{}],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.equal((outcome as { rateLimited?: boolean }).rateLimited, undefined);
  assert.equal(h.deferred.length, 0, 'validation failures keep the old behaviour');
  assert.deepEqual(
    h.strikes.map((s) => ({ id: s.id, code: s.code })),
    [{ id: h.due[0].id, code: 'VALIDATION_REJECTED' }],
    'the terminal refusal is recorded as strike 1 with its error code',
  );
  assert.match(h.strikes[0].reason, /VALIDATION_REJECTED/, 'the reason is stamped on the row for the admin');
  assert.deepEqual(h.failedBeforeDispatch, [], 'a single failed sweep never marks the payout failed — the next sweep checks it again');
  assert.deepEqual(h.failedAttempts, [], 'no separate attempt record — the strike stamps the attempt itself');
  assert.deepEqual(h.markedUnknown, [], 'a definitive refusal is a strike, never unknown');
});

test('sweep: pacing between dispatches, and a 429 stops the sweep at once', async () => {
  const h = payoutHarness({
    script: [
      { ok: true, value: { providerRef: 'BLUPAY_REF', status: 'processing' } },
      { ok: false, error: rateLimitError },
      { ok: true, value: { providerRef: 'BLUPAY_REF', status: 'processing' } },
    ],
    due: [{}, {}, {}],
  });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(h.attempted, ['po_rate0', 'po_rate1'], 'the third payout is never attempted after the 429');
  assert.deepEqual(h.sleeps, [10], 'one pace delay ran between dispatch 1 and 2, none after the break');
  assert.equal(h.deferred.length, 1, 'the 429 payout is deferred');
  assert.equal(h.deferred[0].id, h.due[1].id);
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 1);
});

test('sweep: pacing runs between every dispatch when all succeed', async () => {
  const h = payoutHarness({
    script: [{ ok: true, value: { providerRef: 'BLUPAY_REF', status: 'processing' } }],
    due: [{}, {}, {}],
  });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(h.attempted, ['po_rate0', 'po_rate1', 'po_rate2']);
  assert.deepEqual(h.sleeps, [10, 10], 'a pace delay runs between each pair, never after the last');
  assert.equal(result.sent, 3);
  assert.equal(result.failed, 0);
});
