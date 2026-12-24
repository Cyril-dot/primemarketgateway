/**
 * Daily dispatch cap (owner order, 2026-10-30).
 *
 * BluPay rate-limited the platform merchant at 1000 transactions a
 * day; on 2026-10-30 over 700 transactions failed against fewer than
 * 300 successes — the day's quota was fully consumed, and every
 * retry of a failed transaction burns budget a fresh transaction
 * could have used. The dispatcher therefore holds payouts once the
 * day's distinct-payout dispatch count reaches dailyDispatchCap
 * (default 800, leaving headroom for collections, which share the
 * quota but are customer-initiated and cannot be queued here).
 *
 * Contracts pinned here:
 *   - At or above the cap, dispatchOne SKIPS (daily_cap_reached):
 *     no provider call, no failure recorded, payout stays approved
 *     and due — a hold, never a failure. The count resets at UTC
 *     midnight (Ghana is UTC+0 year-round), so the next day's sweep
 *     sends it normally.
 *   - Below the cap, dispatchOne sends normally.
 *   - The sweep breaks on the first cap skip, like it breaks on a
 *     429: payouts not yet attempted stay due instead of each
 *     doing a count query and a skip.
 *   - A repo without countDispatchedSince (older fakes) fails open:
 *     the cap simply does not apply.
 *   - The count is distinct payouts attempted today, not raw
 *     provider requests (see countDispatchedSince) — a soft guard,
 *     not an exact meter. The BluPay limit raise is still the real
 *     fix for volume above the quota.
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
  dispatchedStart?: number;
  dailyDispatchCap?: number;
  omitCount?: boolean;
  dispatchIntervalMs?: number;
  /** Sweep scope for the dispatcher under test (default 'live', as before). */
  mode?: 'test' | 'live' | 'all';
}) {
  const attempted: string[] = [];
  const failedAttempts: string[] = [];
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
    id: `44444444-4444-4444-8444-44444444444${i}`,
    publicId: `po_cap${i}`,
    dispatchAttempts: 0,
    ...p,
  })) as DispatchablePayout[];
  // Mimics last_dispatched_at stamping: every fresh attempt raises
  // today's distinct-payout count by one.
  const start = opts.dispatchedStart ?? 0;
  const payouts: Record<string, unknown> = {
    // Mode-aware like the real repo: a single-mode sweep only ever
    // sees its own mode's payouts; 'all' sees both.
    async findDueForDispatch(mode: string) { return due.filter((p) => mode === 'all' || p.mode === mode); },
    async findProcessing() { return []; },
    async markProcessing() { return true; },
    async markPaid() { return true; },
    async markFailed() { return true; },
    async recordDispatchAttemptFailed(id: string) { failedAttempts.push(id); },
    async recordProviderFee() {},
    async deferDispatch() {},
  };
  if (!opts.omitCount) {
    payouts.countDispatchedSince = async () => start + attempted.length;
  }
  const ledger = { async writeEntry() { return { written: true }; } };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([['blupay', provider as never]]),
    mode: opts.mode ?? 'live',
    defaultProviderKey: 'blupay',
    ...(opts.dailyDispatchCap !== undefined ? { dailyDispatchCap: opts.dailyDispatchCap } : {}),
    dispatchIntervalMs: opts.dispatchIntervalMs ?? 10,
    sleep: async () => {},
    log: () => {},
  });
  return { dispatcher, attempted, failedAttempts, due };
}

const okResult: ProviderResult = { ok: true, value: { providerRef: 'BLUPAY_REF', status: 'processing' } };

test('dispatcher: at the cap, dispatchOne skips without calling the provider', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{}],
    dispatchedStart: 800,
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'skipped');
  assert.equal((outcome as { reason?: string }).reason, 'daily_cap_reached');
  assert.deepEqual(h.attempted, [], 'no provider call is made at the cap');
  assert.deepEqual(h.failedAttempts, [], 'a cap hold records no failure');
});

test('dispatcher: below the cap, dispatchOne sends normally', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{}],
    dispatchedStart: 799,
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.attempted, ['po_cap0']);
});

test('dispatcher: a custom cap is respected', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{}],
    dispatchedStart: 2,
    dailyDispatchCap: 2,
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'skipped');
  assert.equal((outcome as { reason?: string }).reason, 'daily_cap_reached');
  assert.deepEqual(h.attempted, []);
});

test('sweep: breaks on the first cap skip, later payouts never attempted', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{}, {}, {}],
    dispatchedStart: 799,
  });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(h.attempted, ['po_cap0'], 'only the payout under the cap is sent');
  assert.equal(result.sent, 1);
  assert.equal(result.skipped, 1);
});

test('dispatcher: a repo without countDispatchedSince fails open', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{}],
    omitCount: true,
  });
  const outcome = await h.dispatcher.dispatchOne(h.due[0]);
  assert.equal(outcome.kind, 'sent');
  assert.deepEqual(h.attempted, ['po_cap0']);
});

/* ------------------------------------------------------------------ *
 * Mode-blind sweeps (2026-11-27)
 * ------------------------------------------------------------------ */

test('sweep with mode all sends a live payout the host did not boot in', async () => {
  // Same silent stall as the charge poller: the host boots in
  // 'test' unless PRIMEMARKETPAY_MODE=live, while real payouts are
  // 'live'. A dispatcher sweeping 'all' sends the live payout;
  // one scoped to 'test' never sees it.
  const h = payoutHarness({
    script: [okResult],
    due: [{ mode: 'live' }],
    mode: 'all',
  });
  const result = await h.dispatcher.sweep();
  assert.equal(result.sent, 1);
  assert.deepEqual(h.attempted, ['po_cap0']);
});

test('sweep scoped to test mode never sees a live payout', async () => {
  const h = payoutHarness({
    script: [okResult],
    due: [{ mode: 'live' }],
    mode: 'test',
  });
  const result = await h.dispatcher.sweep();
  assert.deepEqual(result, { examined: 0, sent: 0, failed: 0, skipped: 0 });
  assert.deepEqual(h.attempted, []);
});
