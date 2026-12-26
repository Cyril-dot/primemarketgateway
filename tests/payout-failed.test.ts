/**
 * Payout failure — two-strike rule (owner order, 2026-11-27, refined
 * the same evening).
 *
 * "When the sweep runs and a payout fails, check it AGAIN on the
 * next sweep (second check). If the error is still there on that
 * second check, THEN reject it and mark the payout as failed — and
 * tell the merchant, not just the admin. A single failed sweep on
 * its own must not mark it failed."
 *
 * Contracts pinned here:
 *   - A terminal refusal (definitive provider rejection before any
 *     money moves) is strike 1: the payout stays `approved`, no
 *     ledger entry is written, and the next sweep checks it again.
 *   - The SAME error code on the next sweep is strike 2: the payout
 *     is marked `failed` with the reason (merchant notified by the
 *     repo, admin sees it on the payouts page + Overview) and the
 *     sweep never picks it up again. Still no ledger entry — nothing
 *     was ever debited, so there is nothing to reverse.
 *   - A DIFFERENT error code on the second sweep resets the count
 *     to 1: a new error gets its own first strike.
 *   - Timeout / unknown / duplicate-reference is NOT an error for
 *     this rule: no strike, never marked failed — the payout moves
 *     to `unknown`, where pollProcessing keeps re-querying it while
 *     it carries a provider reference.
 *   - Transient (429 / 5xx / unreachable) accrues no strike either:
 *     it defers and retries (see payout-ratelimit.test.ts).
 *   - Deterministic pre-dispatch failures (adapter with no payout
 *     capability, send fee consuming the amount) go through the
 *     same two strikes — a single failed sweep never fails them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { type DispatchablePayout } from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';

type ProviderResult =
  | { ok: true; value: { providerRef: string; status: 'processing' | 'succeeded'; providerFeeMinor?: bigint } }
  | { ok: false; error: { code: string; message: string; httpStatus?: number } };

function payoutHarness(opts: {
  script: ProviderResult[];
  due?: Array<Partial<DispatchablePayout>>;
  processing?: Array<Partial<DispatchablePayout> & { providerRef?: string }>;
  providerCapabilities?: { collections: boolean; payouts: boolean };
  queryStatus?: 'succeeded' | 'failed' | 'processing' | 'unknown';
}) {
  const attempted: string[] = [];
  const ledgerWrites: unknown[] = [];
  const failedAttempts: string[] = [];
  const failedBeforeDispatch: Array<{ id: string; reason: string }> = [];
  const markedUnknown: Array<{ id: string; reason: string }> = [];
  const markedPaid: string[] = [];
  const markedFailed: string[] = [];
  const strikes: Array<{ id: string; reason: string; code: string }> = [];
  const deferred: Array<{ id: string; until: Date }> = [];
  // In-memory mirror of the migration-037 strike columns: same code
  // twice running counts up, a different code resets to 1.
  const strikeState = new Map<string, { code: string | null; count: number }>();
  let call = 0;
  const provider = {
    key: 'paystack',
    capabilities: opts.providerCapabilities ?? { collections: true, payouts: true },
    async initiatePayout(req: { payoutId: string }) {
      attempted.push(req.payoutId);
      const result = opts.script[Math.min(call, opts.script.length - 1)] as ProviderResult;
      call++;
      return result;
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: opts.queryStatus ?? 'succeeded', providerRef: 'YB_REF' } };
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
    providerKey: 'paystack',
    providerFeeMinor: null,
    dispatchAttempts: 0,
  };
  const due = (opts.due ?? [{}]).map((p, i) => ({
    ...base,
    id: `44444444-4444-4444-8444-44444444444${i}`,
    publicId: `po_fail${i}`,
    ...p,
  })) as DispatchablePayout[];
  const processing = (opts.processing ?? []).map((p, i) => ({
    ...base,
    id: `55555555-5555-4555-8555-55555555555${i}`,
    publicId: `po_proc${i}`,
    ...p,
    providerRef: p.providerRef ?? 'YB_REF',
  })) as Array<DispatchablePayout & { providerRef: string }>;
  const payouts = {
    async findDueForDispatch() { return due; },
    async findProcessing() { return processing; },
    async markProcessing() { return true; },
    async markPaid(id: string) { markedPaid.push(id); return true; },
    async markFailed(id: string) { markedFailed.push(id); return true; },
    async markFailedBeforeDispatch(id: string, reason: string) { failedBeforeDispatch.push({ id, reason }); return true; },
    async markUnknown(id: string, reason: string) { markedUnknown.push({ id, reason }); return true; },
    async recordTerminalDispatchFailure(id: string, reason: string, code: string) {
      strikes.push({ id, reason, code });
      const prev = strikeState.get(id) ?? { code: null, count: 0 };
      const count = prev.code === code ? prev.count + 1 : 1;
      strikeState.set(id, { code, count });
      return count;
    },
    async recordDispatchAttemptFailed(id: string) { failedAttempts.push(id); },
    async recordProviderFee() {},
    async deferDispatch(id: string, until: Date) { deferred.push({ id, until }); },
  };
  const ledger = { async writeEntry(e: unknown) { ledgerWrites.push(e); return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['paystack', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'paystack',
    dispatchIntervalMs: 10,
    sleep: async () => {},
    log: () => {},
  });
  return { dispatcher, attempted, ledgerWrites, failedAttempts, failedBeforeDispatch, markedUnknown, markedPaid, markedFailed, strikes, deferred, due, processing };
}

test('dispatcher: a terminal refusal is strike 1 — payout stays approved, nothing is failed, no ledger entry', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'VALIDATION_REJECTED', message: 'Paystack payout rejected (HTTP 422): no such account' } }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.deepEqual(h.strikes.map((s) => s.code), ['VALIDATION_REJECTED']);
  assert.deepEqual(h.failedBeforeDispatch, [], 'strike 1 never marks failed');
  assert.deepEqual(h.markedUnknown, []);
  assert.deepEqual(h.ledgerWrites, [], 'nothing was debited, so no ledger entry — failed or otherwise');
});

test('dispatcher: the same error on the next sweep is strike 2 — payout marked failed with the reason', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'VALIDATION_REJECTED', message: 'Paystack payout rejected (HTTP 422): no such account' } }],
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.equal(h.strikes.length, 2, 'both sweeps recorded the strike');
  assert.deepEqual(h.failedBeforeDispatch.map((f) => f.id), [h.due[0].id], 'strike 2 marks the payout failed');
  assert.match(h.failedBeforeDispatch[0].reason, /VALIDATION_REJECTED/, 'the admin sees the error that refused it');
  assert.match(h.failedBeforeDispatch[0].reason, /no such account/);
  assert.deepEqual(h.ledgerWrites, [], 'still no ledger entry — nothing was ever debited, so nothing to reverse');
});

test('dispatcher: a different error on the second sweep resets the count — no fail until the new error repeats', async () => {
  const h = payoutHarness({
    script: [
      { ok: false, error: { code: 'VALIDATION_REJECTED', message: 'no such account' } },
      { ok: false, error: { code: 'INSUFFICIENT_FUNDS', message: 'insufficient float' } },
    ],
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, [], 'a new error is its own strike 1');
  assert.deepEqual(h.strikes.map((s) => s.code), ['VALIDATION_REJECTED', 'INSUFFICIENT_FUNDS']);
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.failedBeforeDispatch.length, 1, 'the repeated insufficient-funds error is strike 2');
});

test('dispatcher: insufficient float is a terminal strike — it fails on the second sweep, not the first', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'INSUFFICIENT_FUNDS', message: 'Paystack payout rejected: insufficient funds' } }],
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, []);
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.failedBeforeDispatch.length, 1);
});

test('dispatcher: a 2xx that reports the disbursement itself failed is terminal — two strikes, then failed', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'PROVIDER_ERROR', message: 'Paystack reported the payout as failed at initiation: recipient blocked', httpStatus: 200 } }],
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, [], 'strike 1');
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.failedBeforeDispatch.length, 1, 'strike 2 — Paystack said the disbursement failed, so it is failed');
});

test('dispatcher: a timeout (AMBIGUOUS) is not an error for this rule — unknown, never failed, no strike', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'AMBIGUOUS', message: 'paystack timed out after 10000ms on paystack.payout. Money may have moved — query status, never re-issue.' } }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'unknown');
  assert.deepEqual(h.markedUnknown.map((m) => m.id), [h.due[0].id], 'a timeout moves the payout to unknown, never failed');
  assert.deepEqual(h.strikes, [], 'a timeout accrues no strike');
  assert.deepEqual(h.failedBeforeDispatch, []);
  assert.deepEqual(h.ledgerWrites, []);
  // A second timeout still never fails it.
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, [], 'repeated timeouts never mark failed');
  assert.equal(h.markedUnknown.length, 2, 'each timeout is recorded as unknown');
});

test('dispatcher: a duplicate reference is ambiguous, not a failure — unknown, never failed', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'DUPLICATE_REFERENCE', message: 'duplicate disbursement reference' } }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'unknown');
  assert.deepEqual(h.strikes, []);
  assert.deepEqual(h.failedBeforeDispatch, []);
});

test('dispatcher: an unmapped provider error is ambiguous — unknown, never failed, no strike', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'PROVIDER_ERROR', message: 'Paystack payout rejected (HTTP 402): unexpected', httpStatus: 402 } }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'unknown');
  assert.deepEqual(h.strikes, []);
  assert.deepEqual(h.failedBeforeDispatch, []);
});

test('dispatcher: a 5xx accrues no strike — it defers and retries', async () => {
  const h = payoutHarness({
    script: [{ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', message: 'paystack unreachable on paystack.payout: socket hangup' } }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'failed');
  assert.equal((outcome as { rateLimited?: boolean }).rateLimited, true);
  assert.equal(h.deferred.length, 1, 'transient failures back off, they do not strike');
  assert.deepEqual(h.strikes, []);
  assert.deepEqual(h.failedBeforeDispatch, []);
});

test('dispatcher: an adapter with no payout capability goes through the same two strikes', async () => {
  const h = payoutHarness({
    script: [{ ok: true, value: { providerRef: 'YB_REF', status: 'processing' } }],
    providerCapabilities: { collections: true, payouts: false },
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, [], 'strike 1');
  assert.deepEqual(h.strikes.map((s) => s.code), ['NO_PAYOUT_CAPABILITY']);
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.failedBeforeDispatch.length, 1, 'strike 2 — the adapter will never send a payout');
  assert.deepEqual(h.ledgerWrites, []);
});

test('dispatcher: a send fee that consumes the amount goes through the same two strikes', async () => {
  const h = payoutHarness({
    script: [{ ok: true, value: { providerRef: 'YB_REF', status: 'processing' } }],
    due: [{ netMinor: 100n, providerFeeMinor: 100n }],
  });
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.deepEqual(h.failedBeforeDispatch, [], 'strike 1');
  await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(h.failedBeforeDispatch.length, 1, 'strike 2 — the arithmetic never changes');
  assert.deepEqual(h.ledgerWrites, []);
});

test('dispatcher: pollProcessing keeps re-querying an unknown payout that carries a reference', async () => {
  const h = payoutHarness({
    script: [],
    processing: [{ publicId: 'po_unknown1' }],
    queryStatus: 'succeeded',
  });
  const r = await h.dispatcher.pollProcessing();
  assert.equal(r.examined, 1, 'the unknown row is examined, not skipped');
  assert.equal(r.resolved, 1, 'its succeeded status resolves it');
  assert.deepEqual(h.markedPaid, [h.processing[0].id], 're-querying resolves it paid — the unknown was never a failure');
  assert.deepEqual(h.markedFailed, []);
});
