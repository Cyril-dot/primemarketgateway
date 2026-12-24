/**
 * Auto-withdrawal scheduling after the T+1 maturity removal
 * (owner decision, 2026-10-14).
 *
 * Payouts are instant now, so a queued auto-withdrawal joins the
 * NEXT nightly cutoff — tonight's, if it is still ahead — instead of
 * always waiting for tomorrow's. (The maturity maths and its tests
 * were deleted with the gate they described; this file keeps the
 * scheduling half of what tests/maturity.test.ts used to cover.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { nextPayoutCutoff } from '@primemarketpay/worker';

test('nextPayoutCutoff: a morning collection joins TONIGHT\u2019s batch', () => {
  const now = new Date('2026-10-09T09:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-10-09T22:00:00.000Z');
});

test('nextPayoutCutoff: a late-night collection lands tomorrow', () => {
  const now = new Date('2026-10-09T23:30:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-10-10T22:00:00.000Z');
});

test('nextPayoutCutoff: just after midnight waits only for tonight', () => {
  const now = new Date('2026-10-09T00:05:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-10-09T22:00:00.000Z');
});

test('nextPayoutCutoff: month boundary — a morning collection stays in the month', () => {
  const now = new Date('2026-10-31T10:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-10-31T22:00:00.000Z');
});

test('nextPayoutCutoff: exactly at the cutoff rolls to tomorrow', () => {
  const now = new Date('2026-10-09T22:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-10-10T22:00:00.000Z');
});
