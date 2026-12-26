/**
 * Reconciliation sweep (owner order, 2026-10-21).
 *
 * The poller chases what is DUE on a backoff clock; the sweep is the
 * strict net under it. These tests pin the guarantees the owner asked
 * for:
 *   - every charge created today is re-checked at the provider, even
 *     one deep in backoff that the normal poll queue would not touch;
 *   - a paid charge is marked succeeded and the merchant credited
 *     EXACTLY ONCE — a second sweep run writes nothing more;
 *   - a charge already terminal (failed/expired) that the provider
 *     says was paid is NEVER flipped or auto-credited — it is parked
 *     as a paid_after_terminal review item, once;
 *   - a succeeded charge whose settlement entry is missing (a crash
 *     between the two writes) is repaired, once;
 *   - one exploding charge never stops the sweep;
 *   - yesterday's charges are outside the sweep entirely.
 *
 * The real StatusPoller does the settling — the sweep adds coverage,
 * never a second money path — so these run the real poller over fake
 * repos whose updateChargeStatus enforces the REAL legal-transition
 * table from @primemarketpay/db.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { StatusPoller, ReconciliationSweep, type PollableCharge } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { LEGAL_STATUS_TRANSITIONS, type PaymentStatus } from '@primemarketpay/db';
import { Ok, type PaymentProvider } from '@primemarketpay/providers-contract';

const MERCHANT = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-10-21T15:00:00Z');
const TODAY = new Date('2026-10-21T10:00:00Z');
const YESTERDAY = new Date('2026-10-20T23:30:00Z');

function charge(over: Partial<PollableCharge> = {}): PollableCharge {
  return {
    id: 'chg-uuid-1',
    publicId: 'chg_sweep1',
    intentId: 'int-uuid',
    intentPublicId: 'pi_sweep1',
    reference: 'order-1',
    merchantId: MERCHANT,
    mode: 'test',
    amountMinor: 100_000n,
    currency: 'GHS',
    status: 'requires_action',
    settledProviderKey: null,
    nextAction: null,
    primemarketpayFeeMinorPinned: null,
    collectionFeeBpsPinned: null,
    providerKey: 'mock',
    providerRef: 'REF-paid-1',
    // Deep in backoff: the normal poller would not touch this charge
    // for hours. The sweep must not care.
    pollAttempts: 9,
    createdAt: TODAY,
    ...over,
  };
}

function mockProvider() {
  return new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
}

function harness(charges: PollableCharge[], provider: PaymentProvider = mockProvider() as unknown as PaymentProvider, opts: { windowDays?: number; mode?: 'test' | 'live' | 'all' } = {}) {
  const store = new Map(charges.map((c) => [c.id, { ...c }]));
  const ledgerKeys: string[] = [];
  const reviews: Array<{ chargeId: string; reason: string }> = [];
  const queriedRefs: string[] = [];

  const payments = {
    async findChargesForSweep(mode: string, since: Date, status: PaymentStatus, after: { createdAt: Date; id: string } | null, limit: number) {
      // Mode-aware like the real repo: a single-mode sweep only
      // ever sees its own mode's charges; 'all' sees both.
      return [...store.values()]
        .filter((c) => (mode === 'all' || c.mode === mode) && c.status === status && c.createdAt >= since)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        .filter((c) => !after || c.createdAt > after.createdAt || (c.createdAt.getTime() === after.createdAt.getTime() && c.id > after.id))
        .slice(0, limit)
        .map((c) => ({ ...c }));
    },
    async findManualReviewMismatchCharges(mode: string, since: Date, after: { createdAt: Date; id: string } | null, limit: number) {
      // Mirrors the real repo: manual_review charges with a still-open
      // amount_mismatch review item (the reviews array is the fake's
      // review_items table).
      return [...store.values()]
        .filter((c) => (mode === 'all' || c.mode === mode) && c.status === 'manual_review' && c.createdAt >= since
          && reviews.some((r) => r.chargeId === c.id && r.reason === 'amount_mismatch'))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        .filter((c) => !after || c.createdAt > after.createdAt || (c.createdAt.getTime() === after.createdAt.getTime() && c.id > after.id))
        .slice(0, limit)
        .map((c) => ({ ...c }));
    },
    async updateChargeStatus(chargeId: string, status: PaymentStatus) {
      const row = store.get(chargeId)!;
      const previous = row.status;
      if (previous === status) return { changed: false, previous };
      if (!LEGAL_STATUS_TRANSITIONS[previous].includes(status)) {
        throw new Error(`Illegal status transition: ${previous} -> ${status}`);
      }
      row.status = status;
      return { changed: true, previous };
    },
    async schedulePoll() {},
    async openReviewItem(input: { chargeId: string; reason: string }) {
      if (!reviews.some((r) => r.chargeId === input.chargeId && r.reason === input.reason)) {
        reviews.push({ chargeId: input.chargeId, reason: input.reason });
      }
    },
    async getFeeOverride() { return null; },
  };

  const ledger = {
    async entryExists(key: string) { return ledgerKeys.includes(key); },
    async writeEntry(entry: { idempotencyKey: string }) {
      if (ledgerKeys.includes(entry.idempotencyKey)) return { entryId: 'e0', written: false, postingCount: 0 };
      ledgerKeys.push(entry.idempotencyKey);
      return { entryId: 'e1', written: true, postingCount: 6 };
    },
  };

  const recordingProvider = {
    key: 'mock',
    version: 'v1',
    async queryCollectionStatus(ref: string, ctx: unknown) {
      queriedRefs.push(ref);
      return (provider as unknown as { queryCollectionStatus: (r: string, c: unknown) => Promise<unknown> }).queryCollectionStatus(ref, ctx);
    },
  } as unknown as PaymentProvider;

  const providers = new Map<string, PaymentProvider>([['mock', recordingProvider]]);
  const poller = new StatusPoller({
    payments: payments as never,
    ledger: ledger as never,
    providers,
    mode: opts.mode ?? 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    log: () => {},
  });
  const sweep = new ReconciliationSweep({
    payments: payments as never,
    ledger: ledger as never,
    providers,
    poller,
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    mode: opts.mode ?? 'test',
    windowDays: opts.windowDays,
    log: () => {},
    now: () => new Date(NOW),
  });

  return { sweep, store, ledgerKeys, reviews, queriedRefs };
}

/* ------------------------------------------------------------------ */

test('a paid charge stuck deep in backoff is settled and credited by the sweep', async () => {
  const h = harness([charge()]);
  const report = await h.sweep.run();
  assert.equal(report.resolve.examined, 1);
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'succeeded');
  assert.deepEqual(h.ledgerKeys, ['collection_succeeded:chg_sweep1']);
});

test('a manual_review charge parked by an amount_mismatch escalation is re-driven and settled by the sweep', async () => {
  // Owner's 2% rule (2026-11-27): the poller used to escalate every
  // paid charge to manual_review, and manual_review is NOT in
  // NON_TERMINAL — so a fixed comparison would never re-check them
  // and the 2 charges escalated in the 14:34:41 log would sit parked
  // forever. The sweep re-drives them: pollOne re-queries Paystack and
  // settles the ones that were paid (manual_review → succeeded is
  // legal). The mock provider reports no amount, so the amount check
  // is skipped — the 2% math itself is pinned by the real-adapter
  // payment-link tests; this pins the re-drive mechanism.
  const h = harness([charge({ status: 'manual_review', providerRef: 'REF-paid-1' })]);
  h.reviews.push({ chargeId: 'chg-uuid-1', reason: 'amount_mismatch' });
  const report = await h.sweep.run();
  assert.equal(report.resolve.manualReviewRedriven, 1);
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'succeeded');
  assert.deepEqual(h.ledgerKeys, ['collection_succeeded:chg_sweep1']);

  // A second sweep re-drives nothing and credits nothing twice.
  const again = await h.sweep.run();
  assert.equal(again.resolve.manualReviewRedriven, 0);
  assert.deepEqual(h.ledgerKeys, ['collection_succeeded:chg_sweep1']);
});

test('a manual_review charge with NO open amount_mismatch item is left alone by the re-drive', async () => {
  // A charge a human parked for another reason (or already resolved)
  // must not be re-polled by the sweep.
  const h = harness([charge({ status: 'manual_review', providerRef: 'REF-paid-1' })]);
  const report = await h.sweep.run();
  assert.equal(report.resolve.manualReviewRedriven, 0);
  assert.equal(report.resolve.resolved, 0);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'manual_review');
  assert.equal(h.ledgerKeys.length, 0);
});

/* ------------------------------------------------------------------ *
 * Mode-blind sweeps (2026-11-27)
 * ------------------------------------------------------------------ */

test('a live charge is settled by a sweep running in all mode', async () => {
  // The recovery path for the stuck live payments: the sweep runs
  // in 'all' mode, re-queries the provider, and settles + credits
  // the live charge exactly once — the same charge a test-mode
  // sweep would never even look at.
  const h = harness([charge({ mode: 'live' })], undefined, { mode: 'all' });
  const report = await h.sweep.run();
  assert.equal(report.resolve.examined, 1);
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'succeeded');
  assert.deepEqual(h.ledgerKeys, ['collection_succeeded:chg_sweep1']);
});

test('a sweep scoped to test mode never sees a live charge', async () => {
  const h = harness([charge({ mode: 'live' })]);
  const report = await h.sweep.run();
  assert.equal(report.resolve.examined, 0);
  assert.equal(report.resolve.resolved, 0);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'requires_action');
  assert.equal(h.ledgerKeys.length, 0);
});

test('a second sweep run never double-credits', async () => {
  const h = harness([charge()]);
  await h.sweep.run();
  const second = await h.sweep.run();
  assert.equal(h.ledgerKeys.length, 1, 'still exactly one settlement entry');
  assert.equal(second.settlementRepair.examined, 1);
  assert.equal(second.settlementRepair.alreadyCredited, 1, 'the repair pass sees the entry and stands down');
  assert.equal(second.settlementRepair.repaired, 0);
});

test('a provider-reported failure is marked failed with no credit', async () => {
  const h = harness([charge({ providerRef: 'REF-fail-1' })]);
  const report = await h.sweep.run();
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'failed');
  assert.equal(h.ledgerKeys.length, 0);
});

test('paid but terminal: parked as a review item once — never flipped, never credited', async () => {
  const h = harness([charge({ status: 'expired', providerRef: 'REF-paid-late' })]);
  const first = await h.sweep.run();
  assert.equal(first.terminalVerify.examined, 1);
  assert.equal(first.terminalVerify.paidButTerminal, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'expired', 'terminal states are never flipped by the sweep');
  assert.equal(h.ledgerKeys.length, 0, 'no auto-credit for a terminal charge');
  assert.deepEqual(h.reviews, [{ chargeId: 'chg-uuid-1', reason: 'paid_after_terminal' }]);

  await h.sweep.run();
  assert.equal(h.reviews.length, 1, 'the review item dedupes across runs — no queue flood');
  assert.equal(h.ledgerKeys.length, 0);
});

test('a terminal charge the provider still reports unpaid is left alone', async () => {
  const h = harness([charge({ status: 'failed', providerRef: 'REF-fail-2' })]);
  const report = await h.sweep.run();
  assert.equal(report.terminalVerify.stillTerminal, 1);
  assert.equal(h.reviews.length, 0);
  assert.equal(h.ledgerKeys.length, 0);
});

test('a succeeded charge missing its settlement entry is repaired exactly once', async () => {
  const h = harness([charge({ status: 'succeeded', settledProviderKey: 'mock' })]);
  const first = await h.sweep.run();
  assert.equal(first.settlementRepair.repaired, 1);
  assert.deepEqual(h.ledgerKeys, ['collection_succeeded:chg_sweep1']);

  const second = await h.sweep.run();
  assert.equal(second.settlementRepair.alreadyCredited, 1);
  assert.equal(second.settlementRepair.repaired, 0);
  assert.equal(h.ledgerKeys.length, 1);
});

test("a 'created' charge the provider reports paid is stepped through processing and settled", async () => {
  // created -> succeeded is not a legal transition; the sweep steps
  // the charge to processing first and the poller settles it.
  const h = harness([charge({ status: 'created', providerRef: 'REF-paid-created' })]);
  const report = await h.sweep.run();
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'succeeded');
  assert.equal(h.ledgerKeys.length, 1);
});

test('an amount mismatch is escalated to manual review, never credited', async () => {
  const wrongAmount = {
    key: 'mock',
    version: 'v1',
    async queryCollectionStatus() {
      return Ok({ status: 'succeeded', providerRef: 'REF-paid-1', amount: { amount: 55_000n, currency: 'GHS' }, raw: {} });
    },
  } as unknown as PaymentProvider;
  const h = harness([charge()], wrongAmount);
  const report = await h.sweep.run();
  assert.equal(report.resolve.escalated, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'manual_review');
  assert.equal(h.ledgerKeys.length, 0);
  assert.ok(h.reviews.some((r) => r.reason === 'amount_mismatch'));
});

test('one exploding charge never stops the sweep', async () => {
  const explosive = {
    key: 'mock',
    version: 'v1',
    async queryCollectionStatus(ref: string) {
      if (ref.includes('boom')) throw new Error('adapter exploded');
      return Ok({ status: 'succeeded', providerRef: ref, raw: {} });
    },
  } as unknown as PaymentProvider;
  const h = harness([
    charge({ id: 'chg-bad', publicId: 'chg_boom', providerRef: 'REF-boom' }),
    charge({ id: 'chg-good', publicId: 'chg_good', providerRef: 'REF-paid-2' }),
  ], explosive);
  const report = await h.sweep.run();
  assert.equal(report.resolve.examined, 2);
  assert.equal(report.resolve.resolved, 1, 'the good charge still settled');
  assert.ok(report.resolve.errors >= 1, 'the bad charge is counted, not fatal');
  assert.equal(h.store.get('chg-good')?.status, 'succeeded');
  assert.equal(h.ledgerKeys.length, 1);
});

test('the 7-day window catches up a stuck charge from 3 days ago', async () => {
  // The catch-up the owner ordered after the dead Paystack doorbell:
  // deposits from earlier in the week that never reflected.
  const THREE_DAYS_AGO = new Date('2026-10-18T10:00:00Z');
  const h = harness([charge({ createdAt: THREE_DAYS_AGO })], mockProvider() as unknown as PaymentProvider, { windowDays: 7 });
  const report = await h.sweep.run();
  assert.equal(report.resolve.resolved, 1);
  assert.equal(h.store.get('chg-uuid-1')?.status, 'succeeded');
  assert.equal(h.ledgerKeys.length, 1);
});

test('terminal catch-up reaches the full window once, then narrows to today', async () => {
  const THREE_DAYS_AGO = new Date('2026-10-18T10:00:00Z');
  const h = harness(
    [charge({ status: 'expired', providerRef: 'REF-paid-old', createdAt: THREE_DAYS_AGO })],
    mockProvider() as unknown as PaymentProvider,
    { windowDays: 7 },
  );
  const first = await h.sweep.run();
  assert.equal(first.terminalVerify.paidButTerminal, 1, 'the first run after boot catches the week up');
  assert.deepEqual(h.reviews, [{ chargeId: 'chg-uuid-1', reason: 'paid_after_terminal' }]);
  const queriesAfterFirst = h.queriedRefs.length;

  const second = await h.sweep.run();
  assert.equal(second.terminalVerify.examined, 0, 'later runs verify today only — no endless re-querying of dead charges');
  assert.equal(h.queriedRefs.length, queriesAfterFirst, 'the provider is not asked again');
  assert.equal(h.reviews.length, 1);
});

test('the 7-day window repairs a missing credit from 3 days ago', async () => {
  const THREE_DAYS_AGO = new Date('2026-10-18T10:00:00Z');
  const h = harness(
    [charge({ status: 'succeeded', settledProviderKey: 'mock', createdAt: THREE_DAYS_AGO })],
    mockProvider() as unknown as PaymentProvider,
    { windowDays: 7 },
  );
  const report = await h.sweep.run();
  assert.equal(report.settlementRepair.repaired, 1);
  assert.equal(h.ledgerKeys.length, 1);
});

test("yesterday's charges are outside the sweep", async () => {
  const h = harness([charge({ createdAt: YESTERDAY })]);
  const report = await h.sweep.run();
  assert.equal(report.examined, 0);
  assert.equal(h.queriedRefs.length, 0, 'the provider is never even asked');
  assert.equal(h.store.get('chg-uuid-1')?.status, 'requires_action');
  assert.equal(h.ledgerKeys.length, 0);
});
