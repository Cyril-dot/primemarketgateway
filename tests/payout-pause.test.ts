/**
 * Payouts pause also pauses the instant payout (owner order, 2026-10-27;
 * split into its own switch by migration 028 the same day).
 *
 * The dispatcher gate reads platform_settings.payouts_enabled, NOT
 * withdrawals_enabled: withdrawals gates NEW requests (move / disburse /
 * auto-withdrawal queueing) while payouts gates SENDING, so the two can
 * be opened and closed independently — payouts open while withdrawals
 * are paused drains the approved queue with no new requests coming in.
 *
 * Before the pause gate existed, the dispatcher kept sending while
 * withdrawals were paused: the worker sweep dispatched already-approved
 * payouts every 60 seconds, and the in-request instant dispatch fired
 * through dispatchOne with no pause check at all.
 *
 * ADMIN BYPASS (owner order, 2026-11-28): rows with source
 * 'admin_withdrawal' send straight through the pause, on the instant
 * path and on the sweep. The pause gates merchant payouts only, never
 * the admin taking their own money from the float.
 *
 * Contracts pinned here:
 *   - While paused, dispatchOne on a MERCHANT row returns
 *     { kind: 'skipped', reason: 'payouts_paused' } and touches
 *     NOTHING: the provider is never called, no dispatch failure is
 *     recorded, no deferral is scheduled — the payout stays approved
 *     and due, and the first sweep after the pause lifts sends it
 *     normally. A pause is a hold, never a failure.
 *   - While paused, dispatchOne on an ADMIN row sends exactly as
 *     when open.
 *   - While paused, the sweep still fetches due payouts, sends the
 *     admin rows and counts every merchant row skipped — the provider
 *     is never called for a merchant row.
 *   - While unpaused, dispatchOne sends exactly as before.
 *   - With no payoutsPaused dep wired (pre-change construction),
 *     dispatchOne sends exactly as before.
 *   - The daily dispatch cap still holds an admin row: the bypass
 *     is for the pause only, never the cap.
 *   - NOT gated here (separate, deliberate): polling already-processing
 *     payouts (that money is already in flight) and an admin's approve /
 *     reject / mark-paid (human decisions, not automatic sends).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { type DispatchablePayout } from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';

function payoutHarness(opts: {
  /** true = paused, false = open, null = dep absent (pre-change construction). */
  paused: boolean | null;
  /** Due rows for the sweep, in order. Default: one merchant payout. */
  due?: Array<{ source: DispatchablePayout['source']; publicId: string }>;
  /** Distinct payouts already dispatched today (daily-cap meter). */
  dispatchedStart?: number;
  dailyDispatchCap?: number;
}) {
  const attempted: string[] = [];
  const failedAttempts: string[] = [];
  const deferred: string[] = [];
  let dueFetched = 0;
  const provider = {
    key: 'paystack',
    capabilities: { collections: true, payouts: true },
    async initiatePayout(req: { payoutId: string }) {
      attempted.push(req.payoutId);
      return { ok: true, value: { providerRef: 'PAYSTACK_REF', status: 'processing' as const } };
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: 'succeeded', providerRef: 'PAYSTACK_REF' } };
    },
  };
  const mkPayout = (source: DispatchablePayout['source'], publicId: string): DispatchablePayout => ({
    id: '44444444-4444-4444-8444-444444444444',
    publicId,
    // Admin rows carry no merchant: the float funds them.
    merchantId: source === 'admin_withdrawal' ? null : 'mrc_1',
    mode: 'live',
    amountMinor: 10_000n,
    netMinor: 10_000n,
    currency: 'GHS',
    source,
    destination: { kind: 'mobile_money', accountNumber: '0244000000', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: 'paystack',
    providerFeeMinor: null,
    dispatchAttempts: 0,
  } as DispatchablePayout);
  const due = (opts.due ?? [{ source: 'payout_account' as const, publicId: 'po_pause0' }])
    .map((d) => mkPayout(d.source, d.publicId));
  const payouts = {
    async findDueForDispatch() { dueFetched++; return due; },
    async findProcessing() { return []; },
    async markProcessing() { return true; },
    async markPaid() { return true; },
    async markFailed() { return true; },
    async recordDispatchAttemptFailed(id: string) { failedAttempts.push(id); },
    async recordProviderFee() {},
    async deferDispatch(id: string) { deferred.push(id); },
    async countDispatchedSince() { return (opts.dispatchedStart ?? 0) + attempted.length; },
  };
  const ledger = { async writeEntry() { return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['paystack', provider as never]]),
    mode: 'live',
    defaultProviderKey: 'paystack',
    ...(opts.dailyDispatchCap !== undefined ? { dailyDispatchCap: opts.dailyDispatchCap } : {}),
    dispatchIntervalMs: 1,
    sleep: async () => {},
    ...(opts.paused === null ? {} : { payoutsPaused: async () => opts.paused as boolean }),
    log: () => {},
  });
  return { dispatcher, payout: due[0], due, attempted, failedAttempts, deferred, dueFetched: () => dueFetched };
}

test('dispatcher: while payouts paused, dispatchOne skips a merchant payout without touching it or the provider', async () => {
  const h = payoutHarness({ paused: true });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'payouts_paused' });
  assert.deepEqual(h.attempted, [], 'the provider is never called while paused');
  assert.deepEqual(h.failedAttempts, [], 'a pause records no dispatch failure');
  assert.deepEqual(h.deferred, [], 'a pause schedules no deferral');
});

test('dispatcher: while payouts paused, dispatchOne sends an admin withdrawal straight through', async () => {
  const h = payoutHarness({
    paused: true,
    due: [{ source: 'admin_withdrawal', publicId: 'po_admin0' }],
  });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.attempted, ['po_admin0'], 'the admin row is dispatched during the pause');
});

test('dispatcher: while payouts paused, the sweep sends admin rows and skips merchant rows', async () => {
  const h = payoutHarness({
    paused: true,
    due: [
      { source: 'payout_account', publicId: 'po_pause0' },
      { source: 'admin_withdrawal', publicId: 'po_admin0' },
    ],
  });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(result, { examined: 2, sent: 1, failed: 0, skipped: 1 });
  assert.equal(h.dueFetched(), 1, 'a paused sweep fetches due payouts to find the admin rows');
  assert.deepEqual(h.attempted, ['po_admin0'], 'only the admin row reaches the provider');
  assert.deepEqual(h.failedAttempts, [], 'a pause records no dispatch failure');
});

test('dispatcher: while payouts paused, a merchant-only sweep sends nothing', async () => {
  const h = payoutHarness({ paused: true });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(result, { examined: 1, sent: 0, failed: 0, skipped: 1 });
  assert.deepEqual(h.attempted, [], 'the provider is never called for a merchant row while paused');
});

test('dispatcher: while payouts open, dispatchOne sends exactly as before', async () => {
  const h = payoutHarness({ paused: false });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.attempted, [h.payout.publicId]);
});

test('dispatcher: with no pause dep wired, dispatchOne sends (pre-change behaviour)', async () => {
  const h = payoutHarness({ paused: null });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.attempted, [h.payout.publicId]);
});

test('dispatcher: the daily cap still holds an admin withdrawal — the bypass is for the pause only', async () => {
  const h = payoutHarness({
    paused: true,
    due: [{ source: 'admin_withdrawal', publicId: 'po_admin0' }],
    dispatchedStart: 800,
  });
  const outcome = await h.dispatcher.dispatchOne(h.payout);
  assert.equal(outcome.kind, 'skipped');
  assert.equal((outcome as { reason?: string }).reason, 'daily_cap_reached');
  assert.deepEqual(h.attempted, [], 'no provider call is made at the cap, even for an admin row');
  assert.deepEqual(h.failedAttempts, [], 'a cap hold records no failure');
});
