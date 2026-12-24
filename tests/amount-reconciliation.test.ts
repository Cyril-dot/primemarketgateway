/**
 * Owner's 2% rule (2026-11-27): WHEN CONFIRMING, ADD THE 2%.
 * Yebeck reports the requested amount (gross minus the 2% pin), not
 * the gross the charge stores — so the confirmation must reconcile
 * Yebeck's reported figure against the gross under any of the
 * readings Yebeck uses, and must still escalate a figure that
 * reconciles to nothing. No DB needed: reportedAmountReconciles is
 * a pure function.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { reportedAmountReconciles } from '@primemarketpay/db';

// GH₵510 requested, 2% pin GH₵10.20, gross GH₵520.20 — a
// hypothetical charge used by the tests below (NOT the live
// chg_139fec90cbf0433a: that one is requested GH₵500, pin GH₵10,
// gross GH₵510 — see the gross-plus-fee tests).
const GROSS = 52_020n;
const PIN = 1_020n;
const REQUESTED = 51_000n;

test('reported == gross reconciles', () => {
  assert.equal(reportedAmountReconciles(GROSS, GROSS, PIN, null), 'gross');
});

test('reported == requested reconciles — the owner rule: reported + 2% == gross', () => {
  assert.equal(reportedAmountReconciles(REQUESTED, GROSS, PIN, null), 'requested');
});

test('reported + Yebeck fee == gross reconciles (Yebeck reports net of its own fee)', () => {
  assert.equal(reportedAmountReconciles(50_000n, GROSS, PIN, 2_020n), 'net-plus-fee');
});

test('a figure that reconciles to nothing does NOT reconcile', () => {
  assert.equal(reportedAmountReconciles(50_000n, GROSS, PIN, null), null);
  assert.equal(reportedAmountReconciles(51_999n, GROSS, PIN, null), null);
  assert.equal(reportedAmountReconciles(52_021n, GROSS, PIN, null), null);
});

test('reported - Yebeck fee == gross reconciles (Yebeck reports gross + its 0.3% fee) — live log 15:10:35', () => {
  // chg_139fec90cbf0433a: requested GH₵500, pin GH₵10, gross GH₵510;
  // Yebeck reported GH₵511.53 with fee GH₵1.53 (0.3% of gross).
  assert.equal(reportedAmountReconciles(51_153n, 51_000n, 1_000n, 153n), 'gross-plus-fee');
  // chg_b182806f3e504469: gross GH₵816, reported GH₵818.45, fee GH₵2.45.
  assert.equal(reportedAmountReconciles(81_845n, 81_600n, 1_600n, 245n), 'gross-plus-fee');
  // chg_5b1dfcd7753e4c6b: gross GH₵2.04, reported GH₵2.05, fee GH₵0.01.
  assert.equal(reportedAmountReconciles(205n, 204n, 4n, 1n), 'gross-plus-fee');
  // chg_909be84e23814e00: gross GH₵306, reported GH₵306.92, fee GH₵0.92.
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
