/**
 * Auto-withdrawal scheduling under the next-day rule
 * (owner order, 2026-12-26): money collected today (Accra
 * calendar) is payout-eligible tomorrow, and an admin must
 * authorize before anything sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { nextPayoutCutoff } from '@primemarketpay/worker';

test('nextPayoutCutoff: a morning collection opens tomorrow', () => {
  const now = new Date('2026-12-26T09:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-12-27T00:00:00.000Z');
});

test('nextPayoutCutoff: a late-night collection opens tomorrow', () => {
  const now = new Date('2026-12-26T23:30:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-12-27T00:00:00.000Z');
});

test('nextPayoutCutoff: just after midnight waits for tomorrow', () => {
  const now = new Date('2026-12-26T00:05:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-12-27T00:00:00.000Z');
});

test('nextPayoutCutoff: month boundary rolls into the next month', () => {
  const now = new Date('2026-10-31T10:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-11-01T00:00:00.000Z');
});

test('nextPayoutCutoff: exactly at Accra midnight opens the next day', () => {
  const now = new Date('2026-12-26T00:00:00.000Z');
  assert.equal(nextPayoutCutoff(now, 22).toISOString(), '2026-12-27T00:00:00.000Z');
});
