/**
 * Owner's 2% rule (2026-11-27): WHEN CONFIRMING, ADD THE 2%.
 * A provider may report the requested amount (gross minus the pin), not
 * the gross the charge stores — so the confirmation must reconcile
 * the reported figure against the gross under any of the exact
 * readings below, and must still escalate a figure that
 * reconciles to nothing. No DB needed: reportedAmountReconciles is
 * a pure function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { reportedAmountReconciles } from '@primemarketpay/db';

// GH₵510 requested, 2% pin GH₵10.20, gross GH₵520.20 — a
// hypothetical charge used by the tests below.
const GROSS = 52_020n;
const PIN = 1_020n;
const REQUESTED = 51_000n;

test('reported == gross reconciles', () => {
  assert.equal(reportedAmountReconciles(GROSS, GROSS, PIN, null), 'gross');
});

test('reported == requested reconciles — the owner rule: reported + 2% == gross', () => {
  assert.equal(reportedAmountReconciles(REQUESTED, GROSS, PIN, null), 'requested');
});

test('reported + provider fee == gross reconciles (provider reports net of its own fee)', () => {
  assert.equal(reportedAmountReconciles(50_000n, GROSS, PIN, 2_020n), 'net-plus-fee');
});

test('a figure that reconciles to nothing does NOT reconcile', () => {
  assert.equal(reportedAmountReconciles(50_000n, GROSS, PIN, null), null);
  assert.equal(reportedAmountReconciles(51_999n, GROSS, PIN, null), null);
  assert.equal(reportedAmountReconciles(52_021n, GROSS, PIN, null), null);
});

test('reported - provider fee == gross reconciles (provider reports gross + its fee)', () => {
  // Requested GH₵500, pin GH₵10, gross GH₵510;
  // reported GH₵511.53 with fee GH₵1.53.
  assert.equal(reportedAmountReconciles(51_153n, 51_000n, 1_000n, 153n), 'gross-plus-fee');
  assert.equal(reportedAmountReconciles(81_845n, 81_600n, 1_600n, 245n), 'gross-plus-fee');
  assert.equal(reportedAmountReconciles(205n, 204n, 4n, 1n), 'gross-plus-fee');
  assert.equal(reportedAmountReconciles(30_692n, 30_600n, 600n, 92n), 'gross-plus-fee');
});

test('gross-plus-fee needs the fee stated — without it, the same figure does NOT reconcile', () => {
  assert.equal(reportedAmountReconciles(51_153n, 51_000n, 1_000n, null), null);
  // Off by one pesewa either way: not an exact identity, still escalates.
  assert.equal(reportedAmountReconciles(51_154n, 51_000n, 1_000n, 153n), null);
  assert.equal(reportedAmountReconciles(51_152n, 51_000n, 1_000n, 153n), null);
});

test('unpinned charge: only the gross reconciles', () => {
  assert.equal(reportedAmountReconciles(GROSS, GROSS, null, null), 'gross');
  assert.equal(reportedAmountReconciles(REQUESTED, GROSS, null, null), null);
  assert.equal(reportedAmountReconciles(50_000n, GROSS, null, 2_020n), 'net-plus-fee');
});
