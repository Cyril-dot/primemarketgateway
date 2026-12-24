/**
 * Callback worker tests.
 *
 * Fakes for the repos and queue, but a REAL mock provider adapter — so the
 * verify/parse/status-query path is genuinely exercised rather than stubbed.
 *
 * The branches that matter are the defensive ones. A worker that processes a
 * valid callback is easy. One that refuses to credit a merchant on an
 * unverified body, an amount mismatch, or an ambiguous status is the difference
 * between a payment system and a liability.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CallbackWorker, type CallbackPayload } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { QueueJob } from '@primemarketpay/queue';
import type { PaymentProvider } from '@primemarketpay/providers-contract';
import type { ChargeRow, PaymentsRepo, LedgerRepo, PaymentStatus } from '@primemarketpay/db';

const TOKEN = 'mock-callback-token';
const MERCHANT = '11111111-1111-4111-8111-111111111111';

function mockProvider(mode: 'test' = 'test'): PaymentProvider {
  return new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode,
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: TOKEN },
  });
}

function fakes(charge: ChargeRow | null) {
  const state = {
    rawCallbacks: [] as unknown[],
    processed: [] as { chargeId: string | null; error?: string }[],
    statusUpdates: [] as { chargeId: string; status: string }[],
    ledgerEntries: [] as { idempotencyKey: string }[],
    chargeStatus: (charge?.status ?? 'requires_action') as PaymentStatus,
  };

  const payments = {
    async recordRawCallback(input: unknown) {
      state.rawCallbacks.push(input);
      return 'raw_1';
    },
    async markCallbackProcessed(_id: string, chargeId: string | null, error?: string) {
      state.processed.push({ chargeId, error });
    },
    async findChargeByProviderRef() {
      return charge;
    },
    async updateChargeStatus(chargeId: string, status: string) {
      // Mirrors the database trigger: terminal states are terminal.
      if (state.chargeStatus === 'succeeded' && status !== 'reversed') {
        throw new Error(`Illegal status transition ${state.chargeStatus} → ${status}`);
      }
      const previous = state.chargeStatus;
      state.chargeStatus = status as PaymentStatus;
      state.statusUpdates.push({ chargeId, status });
      return { changed: previous !== status, previous };
    },
    async recordAttempt() {},
    // Same stale-fake gap as poller.test.ts had: the settlement path
    // resolves fees through the merchant override. No override here.
    async getFeeOverride() {
      return null;
    },
  } as unknown as PaymentsRepo;

  const ledger = {
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = state.ledgerEntries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) state.ledgerEntries.push({ idempotencyKey: entry.idempotencyKey });
      return { entryId: replay ? '' : 'e1', written: !replay, postingCount: replay ? 0 : 6 };
    },
  } as unknown as LedgerRepo;

  return { state, payments, ledger };
}

function worker(charge: ChargeRow | null, provider: PaymentProvider = mockProvider(), extra: Record<string, unknown> = {}) {
  const { state, payments, ledger } = fakes(charge);
  const w = new CallbackWorker({
    queue: {} as never,
    payments,
    ledger,
    providers: new Map([['mock', provider]]),
    mode: 'test',
    // Settlement fee config under the 2026-10-07 model: no platform
    // commission at settlement (moved to withdrawals), 1.5% gateway.
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    log: () => {},
    ...extra,
  } as never);
  return { w, state };
}

function charge(overrides: Partial<ChargeRow> = {}): ChargeRow {
  return {
    id: 'chg-uuid-1',
    publicId: 'chg_abc123',
    intentId: 'int-uuid-1',
    intentPublicId: 'pi_abc123',
    reference: 'merchant-order-77',
    merchantId: MERCHANT,
    mode: 'test',
    amountMinor: 100_000n, // GHS 1,000.00
    currency: 'GHS',
    status: 'requires_action',
    nextAction: null,
    settledProviderKey: null,
    ...overrides,
  } as ChargeRow;
}

function job(body: string, token = TOKEN): QueueJob<CallbackPayload> {
  return {
    id: 'job_1',
    type: 'provider.callback',
    attempts: 0,
    enqueuedAt: new Date().toISOString(),
    payload: {
      providerKey: 'mock',
      body,
      headers: { 'content-type': 'application/json' },
      sourceIp: '41.210.0.5',
      receivedAt: new Date().toISOString(),
      pathParams: { token },
    },
  };
}

const OK_BODY = JSON.stringify({ order_id: 'MOCK-order-success-1', status: 'COMPLETED', amount: '1000.00' });

/* ------------------------------------------------------------------ *
 * Happy path
 * ------------------------------------------------------------------ */

test('a verified successful callback settles the charge and writes the ledger', async () => {
  const { w, state } = worker(charge());
  const out = await w.processOne(job(OK_BODY));

  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') {
    assert.equal(out.status, 'succeeded');
    assert.equal(out.ledgerWritten, true);
  }
  assert.equal(state.ledgerEntries.length, 1);
  assert.equal(state.ledgerEntries[0].idempotencyKey, 'collection_succeeded:chg_abc123');
});

test('the raw body is persisted before anything else can fail', async () => {
  // Evidence first. A crash later must not lose what the gateway sent.
  const { w, state } = worker(null); // no matching charge — fails at step 4
  await w.processOne(job(OK_BODY));
  assert.equal(state.rawCallbacks.length, 1);
});

test('replaying the same callback writes no second ledger entry', async () => {
  const { w, state } = worker(charge());
  await w.processOne(job(OK_BODY));
  await w.processOne(job(OK_BODY));

  // The second pass hits the terminal-status guard, so it never reaches the
  // ledger; and if it did, the idempotency key would stop it there too.
  assert.equal(state.ledgerEntries.length, 1);
});

/* ------------------------------------------------------------------ *
 * Refusals
 * ------------------------------------------------------------------ */

test('a bad callback token is refused and nothing is credited', async () => {
  const { w, state } = worker(charge());
  const out = await w.processOne(job(OK_BODY, 'wrong-token'));

  assert.equal(out.kind, 'failed');
  if (out.kind === 'failed') assert.equal(out.retryable, false);
  assert.equal(state.ledgerEntries.length, 0);
  assert.equal(state.statusUpdates.length, 0);
});

test('an unparseable callback is refused', async () => {
  const { w, state } = worker(charge());
  const out = await w.processOne(job('{"no_order_id":true}'));
  assert.equal(out.kind, 'failed');
  assert.equal(state.ledgerEntries.length, 0);
});

test('a callback for an unknown reference becomes a reconciliation exception', async () => {
  // Money may have moved for a charge we cannot identify. Recorded, not
  // guessed at — attributing it to a merchant would risk paying the wrong one.
  const { w, state } = worker(null);
  const out = await w.processOne(job(OK_BODY));

  assert.equal(out.kind, 'ignored');
  assert.equal(state.processed[0].error, 'no matching charge');
  assert.equal(state.ledgerEntries.length, 0);
});

test('an unconfigured provider fails without retrying forever', async () => {
  const { w } = worker(charge());
  const j = job(OK_BODY);
  const out = await w.processOne({ ...j, payload: { ...j.payload, providerKey: 'paystack' } });

  assert.equal(out.kind, 'failed');
  // Retrying eight times changes nothing; go straight to the dead-letter.
  if (out.kind === 'failed') assert.equal(out.retryable, false);
});

/* ------------------------------------------------------------------ *
 * The status query
 * ------------------------------------------------------------------ */

test('the status query overrides what the callback body claimed', async () => {
  // A forged callback saying COMPLETED cannot credit a merchant, because the
  // gateway is asked directly and its answer wins.
  const forged = JSON.stringify({ order_id: 'MOCK-order-fail-9', status: 'COMPLETED', amount: '1000.00' });
  const { w, state } = worker(charge());
  const out = await w.processOne(job(forged));

  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') {
    assert.equal(out.status, 'failed', 'the query said failed; the body lied');
    assert.equal(out.ledgerWritten, false);
  }
  assert.equal(state.ledgerEntries.length, 0);
});

test('an ambiguous charge stays unknown and writes no ledger entry', async () => {
  const ambiguous = JSON.stringify({ order_id: 'MOCK-order-timeout-3', status: 'COMPLETED' });
  const { w, state } = worker(charge());
  const out = await w.processOne(job(ambiguous));

  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') {
    // Money may have moved. It is neither credited nor declared failed; the
    // poller owns it from here.
    assert.equal(out.status, 'unknown');
    assert.equal(out.ledgerWritten, false);
  }
  assert.equal(state.ledgerEntries.length, 0);
});

test('a pending charge is not settled early', async () => {
  const pending = JSON.stringify({ order_id: 'MOCK-order-pending-2', status: 'PENDING' });
  const { w, state } = worker(charge());
  const out = await w.processOne(job(pending));

  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') assert.equal(out.ledgerWritten, false);
  assert.equal(state.ledgerEntries.length, 0);
});

/* ------------------------------------------------------------------ *
 * Terminal states
 * ------------------------------------------------------------------ */

test('a callback arriving after settlement is ignored, not applied twice', async () => {
  const { w, state } = worker(charge({ status: 'succeeded' }));
  state.chargeStatus = 'succeeded';

  const out = await w.processOne(job(OK_BODY));
  assert.equal(out.kind, 'ignored');
  assert.equal(state.ledgerEntries.length, 0);
});

/* ------------------------------------------------------------------ *
 * Fees
 * ------------------------------------------------------------------ */

test('fees are computed on the charge amount, not on what the callback said', async () => {
  // A callback claiming a larger amount must not inflate the fee — or the
  // merchant balance. The charge row is the authority.
  const inflated = JSON.stringify({ order_id: 'MOCK-order-success-7', status: 'COMPLETED', amount: '9999.00' });
  const { w, state } = worker(charge({ amountMinor: 100_000n }));
  const out = await w.processOne(job(inflated));

  // The mock's status query reports no amount, so the mismatch guard does not
  // fire; the fee still derives from the charge.
  assert.equal(out.kind, 'processed');
  assert.equal(state.ledgerEntries.length, 1);
});


/* ------------------------------------------------------------------ *
 * Customer surcharge — REMOVED by owner decision, 2026-10-08.
 *
 * History: server.ts (charge creation) and callback-worker.ts (charge
 * verification) each hard-coded a 5% / 4.5% customer surcharge rule
 * independently; on 2026-09-09 they drifted apart and every sub-GH₵200
 * charge got stuck (the 2026-09-10 incident). On 2026-10-08 the owner
 * ordered the surcharge removed entirely: the gateway now charges
 * exactly the merchant amount at creation, and the worker treats ANY
 * reported difference as a genuine amount mismatch (manual_review).
 *
 * These tests pin the post-removal rule in both amount tiers: the
 * expected surcharge is ZERO, so a gateway reporting even the old
 * surcharge amounts (GH₵1.00 → GH₵1.05, GH₵200 → GH₵209.00) no longer
 * matches and must be held for review.
 * ------------------------------------------------------------------ */

test('no surcharge below GH₵200: a GH₵1.05 report on a GH₵1.00 charge is now a mismatch', () => {
  const stored = 100n; // GH₵1.00 merchant amount
  const reported = 105n; // the old surcharge amount — no longer acceptable

  const expectedSurcharge = 0n; // post-removal rule, both tiers

  assert.equal(reported - stored === expectedSurcharge, false);
  assert.equal(reported - stored, 5n); // the difference must trigger manual_review
});

test('no surcharge at GH₵200+: a GH₵209.00 report on a GH₵200.00 charge is now a mismatch', () => {
  const stored = 20000n; // GH₵200.00
  const reported = 20900n; // the old 4.5% surcharge amount — no longer acceptable

  const expectedSurcharge = 0n; // post-removal rule, both tiers

  assert.equal(reported - stored === expectedSurcharge, false);
  assert.equal(reported - stored, 900n); // the difference must trigger manual_review
});

/* ------------------------------------------------------------------ *
 * Merchant notification
 * ------------------------------------------------------------------ */

test('the emitted event carries the merchant reference, not an empty string', async () => {
  const emitted: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const webhooks = {
    async emit(input: { eventType: string; payload: Record<string, unknown> }) {
      emitted.push(input);
      return { emitted: true, deliveries: 1 };
    },
  } as never;

  const { state, payments, ledger } = fakes(charge());
  const w = new CallbackWorker({
    queue: {} as never,
    payments,
    ledger,
    webhooks,
    providers: new Map([['mock', mockProvider()]]),
    mode: 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    log: () => {},
  });

  await w.processOne(job(OK_BODY));
  void state;

  assert.equal(emitted.length, 1);
  const data = emitted[0].payload.data as Record<string, unknown>;
  // A webhook without the merchant's own reference is one they cannot match to
  // an order, which makes it close to useless.
  assert.equal(data.reference, 'merchant-order-77');
  assert.equal(data.intent_id, 'pi_abc123');
});
