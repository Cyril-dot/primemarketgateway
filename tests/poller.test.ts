/**
 * Status poller tests.
 *
 * The poller is what makes "never re-issue an ambiguous charge" a safe rule
 * rather than a way of losing payments quietly. These check that it actually
 * resolves things, and — more importantly — that it knows when to stop and
 * hand a charge to a person.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { StatusPoller, nextBackoffSeconds, type PollableCharge } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { PaymentsRepo, LedgerRepo } from '@primemarketpay/db';
import type { PaymentProvider } from '@primemarketpay/providers-contract';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

function provider() {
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

function fakes(opts: { transitionThrows?: boolean; charges?: PollableCharge[] } = {}) {
  const state = {
    statusUpdates: [] as { chargeId: string; status: string }[],
    schedules: [] as { chargeId: string; waitSeconds: number | null; attempts: number }[],
    reviews: [] as { reason: string; detail: string }[],
    ledgerEntries: [] as string[],
    // The mode the sweep was asked to look at — the regression
    // test below asserts the 'all' sweep actually asks for 'all'.
    sweepModes: [] as Array<string>,
  };

  const payments = {
    async updateChargeStatus(chargeId: string, status: string, opts2?: { fees?: unknown }) {
      if (opts.transitionThrows) throw new Error('Illegal status transition');
      state.statusUpdates.push({ chargeId, status, fees: opts2?.fees } as never);
      return { changed: true, previous: 'unknown' };
    },
    async schedulePoll(chargeId: string, waitSeconds: number | null, attempts: number) {
      state.schedules.push({ chargeId, waitSeconds, attempts });
    },
    async openReviewItem(input: { reason: string; detail: string }) {
      state.reviews.push({ reason: input.reason, detail: input.detail });
    },
    // Mode-aware like the real repo: a single-mode sweep only ever
    // sees its own mode's charges; 'all' sees both.
    async findChargesToPoll(mode: string) {
      state.sweepModes.push(mode);
      return (opts.charges ?? []).filter((c) => mode === 'all' || c.mode === mode);
    },
    // The poller resolves settlement fees through the merchant's override
    // (added to the poll path after these fakes were written — its absence
    // is why the resolution tests below used to die with
    // "getFeeOverride is not a function"). No override: default rates.
    async getFeeOverride() {
      return null;
    },
  } as unknown as PaymentsRepo;

  const ledger = {
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = state.ledgerEntries.includes(entry.idempotencyKey);
      if (!replay) state.ledgerEntries.push(entry.idempotencyKey);
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  } as unknown as LedgerRepo;

  return { state, payments, ledger };
}

/** A provider stub for statuses the mock cannot report (it never says requires_action, and never fails a query). */
function stubProvider(result: unknown) {
  return {
    key: 'mock',
    version: 'v1',
    async queryCollectionStatus() {
      return result;
    },
  } as unknown as PaymentProvider;
}

function poller(opts: Parameters<typeof fakes>[0] & { provider?: PaymentProvider; mode?: 'test' | 'live' | 'all' } = {}) {
  const { state, payments, ledger } = fakes(opts);
  const p = new StatusPoller({
    payments,
    ledger,
    providers: new Map([['mock', opts.provider ?? provider()]]),
    mode: opts.mode ?? 'test',
    // Settlement fee config under the 2026-10-07 model: no platform
    // commission at settlement (moved to withdrawals), 1.5% gateway.
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    log: () => {},
  });
  return { p, state };
}

function charge(over: Partial<PollableCharge> = {}): PollableCharge {
  return {
    id: 'chg-uuid',
    publicId: 'chg_poll1',
    intentId: 'int-uuid',
    intentPublicId: 'pi_poll1',
    reference: 'order-poll-1',
    merchantId: MERCHANT,
    mode: 'test',
    amountMinor: 100_000n,
    currency: 'GHS',
    status: 'unknown',
    settledProviderKey: null,
    providerKey: 'mock',
    nextAction: null,
    providerRef: 'MOCK-order-success-1',
    pollAttempts: 0,
    createdAt: new Date(),
    ...over,
  } as PollableCharge;
}

/* ------------------------------------------------------------------ *
 * Backoff
 * ------------------------------------------------------------------ */

test('backoff is front-loaded then stretches', () => {
  // Restored 2026-11-27 (instant credit): the fast early steps are
  // what catch an approval seconds after it happens — see
  // status-poller.ts. The 2026-11-09 Paystack storm values (60/300/…)
  // are gone with the storm.
  assert.equal(nextBackoffSeconds(0), 10);
  assert.equal(nextBackoffSeconds(1), 30);
  assert.equal(nextBackoffSeconds(2), 60);
  assert.equal(nextBackoffSeconds(5), 3_600);
  assert.equal(nextBackoffSeconds(99), 3_600, 'past the table it settles at hourly');
});

test('backoff increases monotonically', () => {
  for (let i = 1; i < 9; i++) {
    assert.ok(nextBackoffSeconds(i) >= nextBackoffSeconds(i - 1), `attempt ${i} went backwards`);
  }
});

/* ------------------------------------------------------------------ *
 * Resolution
 * ------------------------------------------------------------------ */

test('a charge that the gateway now reports succeeded is settled', async () => {
  const { p, state } = poller();
  const out = await p.pollOne(charge());

  assert.equal(out.kind, 'resolved');
  if (out.kind === 'resolved') {
    assert.equal(out.status, 'succeeded');
    assert.equal(out.ledgerWritten, true);
  }
  assert.equal(state.statusUpdates.at(-1)?.status, 'succeeded');
  // null wait = stop polling.
  assert.equal(state.schedules.at(-1)?.waitSeconds, null);
});

test('a pinned (customer-fee) charge settles with its pin PLUS the 1% settlement deduction', async () => {
  // Owner's stack (2026-10-15, rates confirmed 2026-11-27): the charge
  // stores the grossed amount (₵1,030 for a ₵1,000 deposit) and pins
  // the ₵30 customer fee. At settlement the pin comes off AND 1%
  // of the requested ₵1,000 is deducted when the money comes in —
  // the merchant is credited ₵990. The poller must price it exactly
  // like the callback worker.
  const { p, state } = poller();
  const out = await p.pollOne(charge({ amountMinor: 103_000n, primemarketpayFeeMinorPinned: 3_000n }));
  assert.equal(out.kind, 'resolved');
  if (out.kind === 'resolved') assert.equal(out.status, 'succeeded');
  const upd = state.statusUpdates.at(-1) as unknown as { fees?: { primemarketpayMinor: bigint; gatewayMinor: bigint; reserveMinor: bigint } };
  assert.equal(upd.fees?.primemarketpayMinor, 3_000n);
  assert.equal(upd.fees?.gatewayMinor, 1_000n);
  assert.equal(upd.fees?.reserveMinor, 0n);
});

test('the poller uses the same ledger key as the callback worker', async () => {
  // Whichever path resolves the charge second must write nothing.
  const { p, state } = poller();
  await p.pollOne(charge());
  assert.equal(state.ledgerEntries[0], 'collection_succeeded:chg_poll1');
});

test('a charge the gateway reports failed is closed without a ledger entry', async () => {
  const { p, state } = poller();
  const out = await p.pollOne(charge({ providerRef: 'MOCK-order-fail-2' }));

  assert.equal(out.kind, 'resolved');
  if (out.kind === 'resolved') assert.equal(out.status, 'failed');
  assert.equal(state.ledgerEntries.length, 0);
});

test('a still-ambiguous charge is rescheduled, not resolved', async () => {
  const { p, state } = poller();
  const out = await p.pollOne(charge({ providerRef: 'MOCK-order-timeout-3', pollAttempts: 2 }));

  assert.equal(out.kind, 'still_pending');
  // Inside the 15-minute action window the wait caps at 15s
  // (2026-12-26 confirmation fix): checkout re-checks inflate
  // pollAttempts, and BACKOFF[2]=60 would push the sweep out
  // while the payer is still approving.
  if (out.kind === 'still_pending') assert.equal(out.nextPollInSeconds, 15);
  assert.equal(state.ledgerEntries.length, 0);
  assert.equal(state.schedules.at(-1)?.attempts, 3);
});

test('a pending charge keeps being polled', async () => {
  const { p, state } = poller();
  const out = await p.pollOne(charge({ status: 'processing', providerRef: 'MOCK-order-pending-4' }));
  assert.equal(out.kind, 'still_pending');
  assert.equal(state.ledgerEntries.length, 0);
});

/* ------------------------------------------------------------------ *
 * Escalation
 * ------------------------------------------------------------------ */

test('an ambiguous charge older than 24h goes to a human', async () => {
  const old = new Date(Date.now() - 25 * 3_600_000);
  const { p, state } = poller();
  const out = await p.pollOne(charge({ providerRef: 'MOCK-order-timeout-9', createdAt: old, pollAttempts: 12 }));

  assert.equal(out.kind, 'escalated');
  assert.equal(state.statusUpdates.at(-1)?.status, 'manual_review');
  assert.equal(state.reviews[0].reason, 'ambiguous_timeout');
  // The reviewer needs to know money may have moved.
  assert.match(state.reviews[0].detail, /may have been debited/);
  // Stop polling — it is someone's job now.
  assert.equal(state.schedules.at(-1)?.waitSeconds, null);
});

test('an unpaid charge expires rather than lingering', async () => {
  // The gateway itself still says requires_action past the hour — the
  // customer never acted, so the charge is written off. (The mock provider
  // never reports requires_action from a status query, hence the stub.)
  const old = new Date(Date.now() - 2 * 3_600_000);
  const { p, state } = poller({ provider: stubProvider({ ok: true, value: { status: 'requires_action', providerRef: 'MOCK-x' } }) });
  const out = await p.pollOne(charge({ status: 'requires_action', createdAt: old }));

  assert.equal(out.kind, 'expired');
  assert.equal(state.statusUpdates.at(-1)?.status, 'expired');
});

test('a late-approved prompt is settled, not expired', async () => {
  // The customer approved at minute 61. The charge is past the expiry age,
  // but the gateway reports succeeded — expiry is decided AFTER asking, so
  // the payment settles like any other.
  const old = new Date(Date.now() - 2 * 3_600_000);
  const { p, state } = poller();
  const out = await p.pollOne(charge({ status: 'requires_action', createdAt: old }));

  assert.equal(out.kind, 'resolved');
  if (out.kind === 'resolved') assert.equal(out.status, 'succeeded');
  assert.equal(state.ledgerEntries.length, 1);
  assert.equal(state.statusUpdates.at(-1)?.status, 'succeeded');
});

test('an old ambiguous charge the gateway now reports succeeded is settled, not escalated', async () => {
  // Past the 24h escalation age, but the gateway finally answers clearly:
  // settle it. Escalation is for charges the gateway STILL calls unknown.
  const old = new Date(Date.now() - 25 * 3_600_000);
  const { p, state } = poller();
  const out = await p.pollOne(charge({ status: 'unknown', createdAt: old, pollAttempts: 12 }));

  assert.equal(out.kind, 'resolved');
  assert.equal(state.reviews.length, 0);
  assert.equal(state.ledgerEntries.length, 1);
});

test('a failed status query never expires a charge', async () => {
  // The gateway did not answer at all. Expiring on an unanswered question
  // could write off a paid charge — back off and ask again later instead.
  const old = new Date(Date.now() - 2 * 3_600_000);
  const { p, state } = poller({
    provider: stubProvider({ ok: false, error: { code: 'NETWORK', message: 'gateway unreachable' } }),
  });
  const out = await p.pollOne(charge({ status: 'requires_action', createdAt: old }));

  assert.equal(out.kind, 'still_pending');
  assert.equal(state.statusUpdates.length, 0);
});

test('a missing adapter escalates rather than polling forever', async () => {
  const { p, state } = poller();
  const out = await p.pollOne(charge({ providerKey: 'paystack' }));

  assert.equal(out.kind, 'error');
  assert.equal(state.reviews[0].reason, 'no_adapter');
});

/* ------------------------------------------------------------------ *
 * Races
 * ------------------------------------------------------------------ */

test('losing the race to the callback worker is not an error', async () => {
  // The callback arrived while the poll was in flight and already settled the
  // charge. The database refuses the second transition; that is correct, and
  // the poller should simply stop.
  const { p, state } = poller({ transitionThrows: true });
  const out = await p.pollOne(charge());

  assert.equal(out.kind, 'error');
  if (out.kind === 'error') assert.equal(out.reason, 'already resolved');
  assert.equal(state.schedules.at(-1)?.waitSeconds, null);
  assert.equal(state.ledgerEntries.length, 0);
});

test('a sweep over an empty queue does nothing and does not throw', async () => {
  const { p } = poller();
  const result = await p.sweep();
  assert.deepEqual(result, { examined: 0, resolved: 0, escalated: 0 });
});

/* ------------------------------------------------------------------ *
 * Mode-blind sweeps (2026-11-27)
 * ------------------------------------------------------------------ */

test('a sweep with mode all settles a live charge the provider reports succeeded', async () => {
  // THE regression: the worker booted in test mode, a real merchant's
  // live charge was approved on the handset, the provider says
  // succeeded — the sweep must settle it and credit the merchant
  // exactly once, even though the charge is not the boot mode.
  const liveCharge = charge({ mode: 'live', status: 'processing' });
  const { p, state } = poller({ mode: 'all', charges: [liveCharge] });
  const result = await p.sweep();

  assert.deepEqual(state.sweepModes, ['all']);
  assert.deepEqual(result, { examined: 1, resolved: 1, escalated: 0 });
  assert.equal(state.statusUpdates.at(-1)?.status, 'succeeded');
  assert.deepEqual(state.ledgerEntries, ['collection_succeeded:chg_poll1']);
});

test('a sweep scoped to test mode never sees a live charge', async () => {
  // The pre-fix behaviour, pinned so it cannot come back silently:
  // a single-mode sweep is blind to the other mode's charges, and
  // nothing errors anywhere — the charge just sits at processing.
  const liveCharge = charge({ mode: 'live', status: 'processing' });
  const { p, state } = poller({ mode: 'test', charges: [liveCharge] });
  const result = await p.sweep();

  assert.deepEqual(state.sweepModes, ['test']);
  assert.deepEqual(result, { examined: 0, resolved: 0, escalated: 0 });
  assert.equal(state.ledgerEntries.length, 0);
  assert.equal(state.statusUpdates.length, 0);
});

test('verify abandoned inside OTP/prompt window is still pending, never failed', async () => {
  const { p, state } = poller({ provider: stubProvider({ ok: true, value: { status: 'expired', providerRef: 'r' } }) });
  const out = await p.pollOne(charge({ status: 'requires_action', createdAt: new Date(Date.now() - 60_000) }));
  assert.equal(out.kind, 'still_pending');
  assert.equal(state.statusUpdates.length, 0);
  assert.equal(state.ledgerEntries.length, 0);
});

test('verify abandoned after action window resolves failed', async () => {
  const { p, state } = poller({ provider: stubProvider({ ok: true, value: { status: 'expired', providerRef: 'r' } }) });
  const out = await p.pollOne(charge({ status: 'processing', createdAt: new Date(Date.now() - 2 * 3_600_000) }));
  assert.equal(out.kind, 'resolved');
  assert.equal(state.statusUpdates.at(-1)?.status, 'failed');
});
