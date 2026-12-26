/**
 * Fee-model tests (owner decisions, 2026-10-07 → 2026-11-23).
 *
 * The current stack: the CUSTOMER pays 3% on top of a deposit; the
 * MERCHANT pays 1% of the requested amount when the money comes in
 * (deducted at settlement); the platform commission (5% by default)
 * is charged on PAYOUTS. These tests pin the properties that make
 * the model real rather than aspirational:
 *
 *   1. the seeded defaults are the owner's rates (300 / 100 / 500) —
 *      since 2026-12-26 the live rates are admin-set on
 *      platform_settings (migration 044, tests/commission-rates.test.ts)
 *      and these constants are only their defaults;
 *   2. a pinned charge settles as pin + 1% of the requested amount —
 *      the merchant is credited exactly 99% of the request;
 *   3. settlement cannot be made to take a platform fee by ANY config
 *      or override reaching resolveSettlementFeeConfig;
 *   4. the payout rate resolves in exactly one order — admin
 *      override (final) > merchant's requested rate > 500 default.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GATEWAY_FEE_BPS,
  CUSTOMER_FEE_BPS,
  DEFAULT_WITHDRAWAL_COMMISSION_BPS,
  calculateFees,
  calculatePayoutSplit,
  calculateWithdrawalCommission,
  customerFeeMinor,
  PAYOUT_PLATFORM_FEE_BPS,
  pinnedSettlementFees,
  resolveFeeConfig,
  resolveSettlementFeeConfig,
  resolveWithdrawalCommissionBps,
} from '@primemarketpay/db';

test('the fee defaults are the seeded rates: 1% per deposit, 5% default withdrawal commission', () => {
  assert.equal(GATEWAY_FEE_BPS, 100);
  assert.equal(DEFAULT_WITHDRAWAL_COMMISSION_BPS, 500);
});

test('the customer fee default is 3% (owner order 2026-11-27)', () => {
  assert.equal(CUSTOMER_FEE_BPS, 300);
});

test('customerFeeMinor: 3% of the requested amount, floored like every fee here', () => {
  assert.equal(customerFeeMinor(10_000n), 300n); // ₵100 → fee ₵3.00, customer pays ₵103.00
  assert.equal(customerFeeMinor(100n), 3n);       // ₵1 → 3 pesewas, floored to 3
  assert.equal(customerFeeMinor(1n), 0n);         // sub-pesewa fee floors to nothing
});

test('pinnedSettlementFees: the pin plus 1% of the requested amount — merchant credited 99%', () => {
  // ₵100 requested: customer paid ₵103.00, pin ₵3.00, settlement
  // deduction ₵1.00, credited ₵99.00.
  assert.deepEqual(pinnedSettlementFees(10_300n, 300n), {
    primemarketpayMinor: 300n, gatewayMinor: 100n, reserveMinor: 0n,
  });
  // ₵1,000 requested: the figures the poller test settles with.
  assert.deepEqual(pinnedSettlementFees(103_000n, 3_000n), {
    primemarketpayMinor: 3_000n, gatewayMinor: 1_000n, reserveMinor: 0n,
  });
  // The merchant-credit invariant of the stack, for any amount:
  // grossed − pin − settlement deduction === requested − 1% of requested.
  for (const amt of [100n, 5000n, 123_456n]) {
    const fee = customerFeeMinor(amt);
    const f = pinnedSettlementFees(amt + fee, fee);
    assert.equal(amt + fee - f.primemarketpayMinor - f.gatewayMinor - f.reserveMinor, amt - (amt * 100n) / 10_000n);
  }
});

test('resolveWithdrawalCommissionBps: the admin override beats the requested rate', () => {
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: 300, requestedBps: 150 }), 300);
});

test('resolveWithdrawalCommissionBps: an admin override of 0 is final, not a fall-through', () => {
  // `??`, not `||`: 0 is a decision an admin made, not an absence.
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: 0, requestedBps: 150 }), 0);
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: 0 }), 0);
});

test('resolveWithdrawalCommissionBps: the requested rate applies when there is no override', () => {
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: null, requestedBps: 150 }), 150);
  assert.equal(resolveWithdrawalCommissionBps({ requestedBps: 275 }), 275);
});

test('resolveWithdrawalCommissionBps: a requested rate of 0 is honoured', () => {
  assert.equal(resolveWithdrawalCommissionBps({ requestedBps: 0 }), 0);
});

test('resolveWithdrawalCommissionBps: neither override nor request falls back to the 500 default', () => {
  assert.equal(resolveWithdrawalCommissionBps({}), 500);
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: null, requestedBps: null }), 500);
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: undefined, requestedBps: undefined }), 500);
});

test('a move of GH₵100 with no override and no request charges exactly 5% — GH₵5.00 commission, GH₵95.00 net', () => {
  // The move handler's own arithmetic (me.ts payout-account/move):
  // bps = resolveWithdrawalCommissionBps({override, requested}) with
  // both absent, commission = calculatePayoutSplit's commission leg,
  // net = amount − commission. The split's platform-fee leg is NOT
  // part of the move — the handler takes only commissionMinor.
  const bps = resolveWithdrawalCommissionBps({});
  assert.equal(bps, 500, 'the 5% default, not the retired 7%');
  const split = calculatePayoutSplit(10_000n, { bps });
  assert.equal(split.commissionMinor, 500n, 'GH₵5.00 commission on a GH₵100 move');
  assert.equal(10_000n - split.commissionMinor, 9_500n, 'GH₵95.00 lands in the payout account');
});

test('settlement takes NO platform fee, whatever the base config or override says', () => {
  // A hostile base (the retired env default of 700) and a merchant
  // override both try to put a platform fee into settlement. Neither
  // may reach the ledger: the commission lives at withdrawal now.
  const cfg = resolveSettlementFeeConfig(
    { primemarketpayBps: 700, gatewayBps: 999, reserveBps: 500 },
    { primemarketpayBps: 300, reserveBps: null },
  );
  assert.equal(cfg.primemarketpayBps, 0);
  assert.equal(cfg.gatewayBps, GATEWAY_FEE_BPS);

  const fees = calculateFees(100_000n, cfg);
  assert.equal(fees.primemarketpayMinor, 0n);
  assert.equal(fees.gatewayMinor, 1_000n); // 1% of GHS 1,000.00 — all per-deposit fees together
});

test('settlement withholds NO reserve, whatever the base config or override says', () => {
  // The 5% reserve was removed by the owner (2026-10-07): the 1% is the
  // whole settlement deduction. A base config still carrying the old
  // 500, and a merchant override of 250, must both reach the ledger as 0.
  const withOverride = calculateFees(
    100_000n,
    resolveSettlementFeeConfig(
      { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
      { primemarketpayBps: null, reserveBps: 250 },
    ),
  );
  assert.equal(withOverride.reserveMinor, 0n);
  assert.equal(withOverride.primemarketpayMinor, 0n);

  const noOverride = calculateFees(
    100_000n,
    resolveSettlementFeeConfig({ primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 }, null),
  );
  assert.equal(noOverride.reserveMinor, 0n);
  assert.equal(noOverride.primemarketpayMinor, 0n);
});

test('resolveFeeConfig itself is unchanged: it still merges both override fields', () => {
  // The merge function was not the model; the settlement wrapper is.
  // Keeping this pinned means a future reader can see the difference.
  const merged = resolveFeeConfig(
    { primemarketpayBps: 700, gatewayBps: 150, reserveBps: 500 },
    { primemarketpayBps: 300, reserveBps: null },
  );
  assert.equal(merged.primemarketpayBps, 300);
  assert.equal(merged.reserveBps, 500);
});

test('withdrawal commission at the default rate: 5% off the way out, nothing at settlement', () => {
  const bps = resolveWithdrawalCommissionBps({});
  const { commissionMinor, netMinor } = calculateWithdrawalCommission(100_000n, { bps });
  assert.equal(commissionMinor, 5_000n); // GHS 50.00 on GHS 1,000.00
  assert.equal(netMinor, 95_000n);
});

test('payout split: the default flat 2% platform fee stacks on the withdrawal commission (owner decision, 2026-10-15)', () => {
  assert.equal(PAYOUT_PLATFORM_FEE_BPS, 200);
  // The owner's worked example: GHS 880.00 out at the default 5%.
  const split = calculatePayoutSplit(88_000n, { bps: 500 });
  assert.equal(split.commissionMinor, 4_400n); // 5% = GHS 44.00
  assert.equal(split.platformFeeMinor, 1_760n); // 2% = GHS 17.60
  assert.equal(split.totalFeeMinor, 6_160n);
  assert.equal(split.netMinor, 81_840n); // GHS 818.40 is what gets sent
});

test('payout split: the 2% is forced — it applies even at a 0% commission rate', () => {
  const split = calculatePayoutSplit(100_000n, { bps: 0 });
  assert.equal(split.commissionMinor, 0n);
  assert.equal(split.platformFeeMinor, 2_000n);
  assert.equal(split.netMinor, 98_000n);
});

test('payout split: the withdrawal cap caps the commission only, never the platform fee', () => {
  const split = calculatePayoutSplit(100_000n, { bps: 700, capMinor: 5_000n });
  assert.equal(split.commissionMinor, 5_000n); // capped from 7,000
  assert.equal(split.platformFeeMinor, 2_000n); // uncapped
  assert.equal(split.netMinor, 93_000n);
});

test('payout split: a non-positive amount, or fees that would consume it entirely, are refused', () => {
  assert.throws(() => calculatePayoutSplit(0n, { bps: 700 }));
  assert.throws(() => calculatePayoutSplit(100_000n, { bps: 10_000 }));
  // A single pesewa floors both fees to zero and still pays out —
  // the same truncating arithmetic as every other fee on the platform.
  const tiny = calculatePayoutSplit(1n, { bps: 700 });
  assert.equal(tiny.totalFeeMinor, 0n);
  assert.equal(tiny.netMinor, 1n);
});
