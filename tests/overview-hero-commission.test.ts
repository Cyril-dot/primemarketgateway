/**
 * Overview hero commission figure (owner order, 2026-11-27).
 *
 * The hero pairs "Made today" with "5% commission earned", which
 * reads as 5% of today's takings — it is not. The commission is 5%
 * of WITHDRAWALS, all time. These tests pin:
 *
 *   1. the owner's live move: GH₵1.50 moved → 7 pesewas commission
 *      (5% of 150 = 7.5, truncated — the platform floors, it never
 *      rounds a pesewa up that the merchant never agreed to) and
 *      GH₵1.43 landed, and commission + landed = moved;
 *   2. the overview stats carry the withdrawn base next to the
 *      commission total, so the hero can show what the 5% was
 *      taken from — and the two figures can never be read as
 *      5% of "Made today" again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AdminRepo, calculateWithdrawalCommission } from '@primemarketpay/db';

test('owner live move: GH₵1.50 moved → 7 pesewas commission, GH₵1.43 landed', () => {
  const { commissionMinor, netMinor } = calculateWithdrawalCommission(150n, { bps: 500 });
  assert.equal(commissionMinor, 7n); // 5% of 150 = 7.5, truncated to 7
  assert.equal(netMinor, 143n);
  assert.equal(commissionMinor + netMinor, 150n); // commission + landed = moved
});

test('platformStats returns the withdrawn base next to the commission total', async () => {
  const row = {
    merchants_total: '1',
    merchants_active: '1',
    merchants_pending: '0',
    merchants_suspended: '0',
    charges_unresolved: '0',
    review_open: '0',
    complaints_open: '0',
    payouts_waiting: '0',
    webhooks_dead: '0',
    today_volume_minor: '200', // two GH₵1.00 payments, requested basis
    commission_total_minor: '7', // 5% of the GH₵1.50 move, floored
    withdrawn_total_minor: '150', // the base the 5% was taken from
  };
  const sql = async () => [row];
  const repo = new AdminRepo(sql as never);
  const stats = await repo.platformStats('live');
  assert.equal(stats.todayVolumeMinor, 200);
  assert.equal(stats.commissionTotalMinor, 7);
  assert.equal(stats.withdrawnTotalMinor, 150);
});
