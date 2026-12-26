/**
 * Instant credit (owner order, 2026-11-27): a payment approved on
 * the handset must credit the merchant at once, not on the next
 * worker sweep.
 *
 * The chain under test:
 *
 *   payer's page polls GET /v1/checkout/:id every 2s in the first
 *   minute after the prompt is sent (then 5s, then 15s)
 *     → the route re-queries Paystack at once for an open charge
 *       (makeCheckoutRechecker, throttled to one query per 3s)
 *     → StatusPoller.pollOne settles it through the one pipeline
 *       (provider truth, guarded transition, idempotent ledger)
 *     → the next page poll reads the fresh status
 *
 * With the page closed the worker's sweeps are the backstop: the
 * poll sweep runs every 15s and the reconciliation sweep every 5m
 * (both restored from their temporary Paystack-storm values alongside
 * this work — their defaults live in embedded-worker.ts, not here).
 *
 * These tests pin the trigger and the exactly-once settlement. They
 * never touch a real gateway: the provider is the mock, the repos
 * are fakes, the HTTP server is real (same harness as api.test.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { StatusPoller, nextBackoffSeconds, type PollableCharge } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { PaymentsRepo, type LedgerRepo } from '@primemarketpay/db';
import type { PaymentProvider } from '@primemarketpay/providers-contract';
import { createApiServer, makeCheckoutRechecker, type RecheckableCharge } from '@primemarketpay/api';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

/* ------------------------------------------------------------------ *
 * Backoff: the front-loaded schedule is what makes the first
 * re-query land seconds after approval, not a minute after it.
 * ------------------------------------------------------------------ */

test('backoff starts at 10s: the first re-query after approval is seconds away, not a minute', () => {
  assert.equal(nextBackoffSeconds(0), 10);
  assert.equal(nextBackoffSeconds(1), 30);
  assert.equal(nextBackoffSeconds(2), 60);
});

/* ------------------------------------------------------------------ *
 * The re-checker: when it asks, when it skips, and that it never
 * throws the checkout read off its feet.
 * ------------------------------------------------------------------ */

function recheckable(over: Partial<RecheckableCharge> = {}): RecheckableCharge {
  return {
    id: 'chg-uuid',
    publicId: 'chg_re1',
    merchantId: MERCHANT,
    mode: 'live',
    status: 'processing',
    amountMinor: 10_300n,
    currency: 'GHS',
    providerKey: 'paystack',
    providerRef: 'PS-1',
    pollAttempts: 0,
    createdAt: new Date('2026-11-27T09:00:00.000Z'),
    lastPolledAt: null,
    ...over,
  };
}

test('re-checker: an open charge that was never polled is re-queried at once', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => recheckable(),
    hasProvider: () => true,
    pollOne: async () => { polled++; return { kind: 'resolved' }; },
    now: () => Date.parse('2026-11-27T09:00:05.000Z'),
  });
  assert.equal(await recheck('chg_re1'), 'settled');
  assert.equal(polled, 1);
});

test('re-checker: a charge polled within the last 3s is skipped', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => recheckable({ lastPolledAt: new Date('2026-11-27T09:00:00.000Z') }),
    hasProvider: () => true,
    pollOne: async () => { polled++; return { kind: 'resolved' }; },
    now: () => Date.parse('2026-11-27T09:00:02.000Z'),
  });
  assert.equal(await recheck('chg_re1'), 'skipped');
  assert.equal(polled, 0);
});

test('re-checker: a charge polled more than 3s ago is due again', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => recheckable({ lastPolledAt: new Date('2026-11-27T09:00:00.000Z') }),
    hasProvider: () => true,
    pollOne: async () => { polled++; return { kind: 'still_pending', nextPollInSeconds: 10 }; },
    now: () => Date.parse('2026-11-27T09:00:04.000Z'),
  });
  assert.equal(await recheck('chg_re1'), 'still_pending');
  assert.equal(polled, 1);
});

test('re-checker: an explicit minQuietMs still overrides the 3s default', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => recheckable({ lastPolledAt: new Date('2026-11-27T09:00:00.000Z') }),
    hasProvider: () => true,
    pollOne: async () => { polled++; return { kind: 'resolved' }; },
    minQuietMs: 10_000,
    now: () => Date.parse('2026-11-27T09:00:05.000Z'),
  });
  assert.equal(await recheck('chg_re1'), 'skipped');
  assert.equal(polled, 0);
});

test('re-checker: no adapter registered means no query and no review item', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => recheckable(),
    hasProvider: () => false,
    pollOne: async () => { polled++; return { kind: 'resolved' }; },
  });
  assert.equal(await recheck('chg_re1'), 'skipped');
  assert.equal(polled, 0);
});

test('re-checker: a terminal or unknown charge is skipped', async () => {
  let polled = 0;
  const recheck = makeCheckoutRechecker({
    findCharge: async () => null,
    hasProvider: () => true,
    pollOne: async () => { polled++; return { kind: 'resolved' }; },
  });
  assert.equal(await recheck('chg_re1'), 'skipped');
  assert.equal(polled, 0);
});

test('re-checker: a failing lookup or poll never throws', async () => {
  const recheck = makeCheckoutRechecker({
    findCharge: async () => { throw new Error('db down'); },
    hasProvider: () => true,
    pollOne: async () => { throw new Error('gateway down'); },
    log: () => {},
  });
  assert.equal(await recheck('chg_re1'), 'skipped');
});

/* ------------------------------------------------------------------ *
 * Exactly-once: repeated polls of the same approved charge credit
 * once. The second poll meets the guarded transition and writes
 * nothing — the same guarantee the callback replay test pins for
 * the webhook path.
 * ------------------------------------------------------------------ */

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

function pollerFakes() {
  const state = {
    statusUpdates: [] as { chargeId: string; status: string }[],
    schedules: [] as { chargeId: string; waitSeconds: number | null; attempts: number }[],
    ledgerEntries: [] as string[],
    resolvedOnce: false,
  };
  const payments = {
    async updateChargeStatus(chargeId: string, status: string) {
      // The guarded transition: the first resolution moves the
      // charge; any later attempt is refused, like the real repo.
      if (state.resolvedOnce) throw new Error('Illegal status transition');
      state.resolvedOnce = true;
      state.statusUpdates.push({ chargeId, status });
      return { changed: true, previous: 'processing' };
    },
    async schedulePoll(chargeId: string, waitSeconds: number | null, attempts: number) {
      state.schedules.push({ chargeId, waitSeconds, attempts });
    },
    async openReviewItem() {},
    async findChargesToPoll() { return []; },
    async getFeeOverride() { return null; },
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

function pollableCharge(): PollableCharge {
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
    status: 'processing',
    settledProviderKey: null,
    providerKey: 'mock',
    nextAction: null,
    providerRef: 'MOCK-order-success-1',
    pollAttempts: 0,
    createdAt: new Date(),
  } as PollableCharge;
}

test('approval → immediate re-query → credit, and a repeated poll never double-credits', async () => {
  const { state, payments, ledger } = pollerFakes();
  const p = new StatusPoller({
    payments,
    ledger,
    providers: new Map<string, PaymentProvider>([['mock', provider()]]),
    mode: 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 100, reserveBps: 0 },
    log: () => {},
  });

  // First poll: the gateway reports succeeded → settled + credited.
  const first = await p.pollOne(pollableCharge());
  assert.equal(first.kind, 'resolved');
  if (first.kind === 'resolved') {
    assert.equal(first.status, 'succeeded');
    assert.equal(first.ledgerWritten, true);
  }
  assert.deepEqual(state.ledgerEntries, ['collection_succeeded:chg_poll1']);

  // Second poll (a repeated page poll, a sweep, a redelivery): the
  // guarded transition refuses it and nothing is written again.
  const second = await p.pollOne(pollableCharge());
  assert.equal(second.kind, 'error');
  assert.deepEqual(state.ledgerEntries, ['collection_succeeded:chg_poll1']);
  assert.equal(state.statusUpdates.length, 1, 'the status moved exactly once');
});

/* ------------------------------------------------------------------ *
 * The route: GET /v1/checkout/:id re-queries an open charge and
 * answers with the fresh status; a charge that is already settled
 * is never re-queried.
 * ------------------------------------------------------------------ */

async function withCheckoutApi(
  store: { status: string },
  recheck: ((chargePublicId: string) => Promise<'settled' | 'still_pending' | 'skipped'>) | undefined,
  fn: (base: string, seen: { rechecks: string[] }) => Promise<void>,
): Promise<void> {
  const seen = { rechecks: [] as string[] };
  const payments = {
    async findIntentByPublicIdAndSecret() {
      return { intentId: 'iu1', publicId: 'pi_test1' };
    },
    async findChargeByPublicId() {
      return {
        id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
        reference: 'order-1', merchantId: MERCHANT,
        mode: 'live' as const, amountMinor: 10_300n, currency: 'GHS',
        status: store.status, settledProviderKey: null,
        primemarketpayFeeMinorPinned: 300n, nextAction: null,
      };
    },
  } as unknown as PaymentsRepo;
  const server = createApiServer({
    port: 0,
    identity: {} as never,
    payments,
    providers: new Map(),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
    recheckCharge: recheck
      ? async (id: string) => {
          seen.rechecks.push(id);
          return recheck(id);
        }
      : undefined,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('GET /v1/checkout/:id re-queries an open charge and answers with the fresh status', async () => {
  const store = { status: 'processing' };
  await withCheckoutApi(
    store,
    async () => {
      // The gateway says paid: the stored status flips, the route
      // re-reads it and answers succeeded in the same request.
      store.status = 'succeeded';
      return 'settled';
    },
    async (base, seen) => {
      const res = await fetch(`${base}/v1/checkout/pi_test1?cs=cs_testsecret`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status: string };
      assert.equal(seen.rechecks.length, 1, 'the open charge was re-queried');
      assert.equal(seen.rechecks[0], 'chg_test1');
      assert.equal(body.status, 'succeeded', 'the same request answers the fresh status');
    },
  );
});

test('GET /v1/checkout/:id never re-queries a charge that is already settled', async () => {
  await withCheckoutApi(
    { status: 'succeeded' },
    async () => 'settled',
    async (base, seen) => {
      const res = await fetch(`${base}/v1/checkout/pi_test1?cs=cs_testsecret`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status: string };
      assert.equal(body.status, 'succeeded');
      assert.equal(seen.rechecks.length, 0, 'a settled charge is never re-queried');
    },
  );
});

test('GET /v1/checkout/:id without a re-checker answers the stored status', async () => {
  await withCheckoutApi(
    { status: 'processing' },
    undefined,
    async (base, seen) => {
      const res = await fetch(`${base}/v1/checkout/pi_test1?cs=cs_testsecret`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status: string };
      assert.equal(body.status, 'processing');
      assert.equal(seen.rechecks.length, 0);
    },
  );
});

/* ------------------------------------------------------------------ *
 * The repo lookup behind the re-check: only settleable charges, with
 * the throttle column the re-checker reads.
 * ------------------------------------------------------------------ */

function fakeRepoSql(rows: Array<Record<string, unknown>>) {
  const seen: string[] = [];
  const sql = (async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    seen.push(strings.join('?'));
    return rows;
  }) as never;
  return { sql, seen };
}

const POLLABLE_ROW: Record<string, unknown> = {
  id: 'chg-uuid',
  public_id: 'chg_re1',
  intent_id: 'int-uuid',
  intent_public_id: 'pi_re1',
  reference: 'order-re-1',
  merchant_id: MERCHANT,
  mode: 'live',
  amount: '10300',
  currency: 'GHS',
  status: 'processing',
  settled_provider_key: null,
  primemarketpay_fee_minor_pinned: '300',
  next_action: null,
  provider_key: 'paystack',
  provider_ref: 'PS-1',
  poll_attempts: 0,
  created_at: '2026-11-27T09:00:00.000Z',
  last_polled_at: '2026-11-27T09:00:03.000Z',
};

test('findPollableChargeByPublicId returns the charge in pollable shape, with its last poll time', async () => {
  const { sql, seen } = fakeRepoSql([POLLABLE_ROW]);
  const repo = new PaymentsRepo(sql);
  const found = await repo.findPollableChargeByPublicId('chg_re1');
  assert.ok(found);
  assert.equal(found.publicId, 'chg_re1');
  assert.equal(found.providerKey, 'paystack');
  assert.equal(found.providerRef, 'PS-1');
  assert.equal(found.amountMinor, 10_300n);
  assert.equal(found.lastPolledAt?.toISOString(), '2026-11-27T09:00:03.000Z');
  const query = seen.join('\n');
  assert.match(query, /last_polled_at/, 'the throttle column is read');
  assert.match(query, /'unknown', 'processing', 'requires_action'/, 'only settleable charges are returned');
});

test('findPollableChargeByPublicId returns null when the charge is not settleable', async () => {
  const { sql } = fakeRepoSql([]);
  const repo = new PaymentsRepo(sql);
  assert.equal(await repo.findPollableChargeByPublicId('chg_gone'), null);
});
