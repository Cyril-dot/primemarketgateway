/**
 * Credit blocks (owner order, 2026-11-27 — "put blocks in place to
 * prevent over-crediting or double-crediting, like how Shinobi does
 * it").
 *
 * What is proven here, against the real StatusPoller, CallbackWorker
 * and PaymentsRepo (the repo runs over an in-memory sql fake that
 * mirrors the conditional UPDATEs exactly):
 *
 *   - two concurrent updateChargeStatus calls to `succeeded` — only
 *     one wins the claim (changed: true);
 *   - the poller and the callback worker racing the same charge
 *     credit it exactly once: one ledger entry, one auto-withdrawal
 *     queue, one merchant webhook;
 *   - a re-query reporting gross + the gateway fee credits the
 *     PINNED amount only — never the higher reported figure;
 *   - a terminal charge re-delivered stays terminal, no credit;
 *   - the same refund approved twice concurrently sends once, with
 *     the same deterministic reference on the first send and on a
 *     retry after the lease expires;
 *   - a failed payout reversed twice concurrently reverses once
 *     (the payout side of the same exactly-once rule);
 *   - a gateway reporting PAID with no amount never settles on
 *     trust — the charge goes to manual_review, no ledger write.
 *
 * The two-dispatcher race (same payout sent once) and the
 * over-amount / already-dispatched / stranded-claim blocks live in
 * tests/payout-double-pay.test.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { StatusPoller, CallbackWorker, PayoutDispatcher, type PollableCharge } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { PaymentsRepo, type LedgerRepo, type PaymentStatus } from '@primemarketpay/db';
import { decideRefund, refundReference } from '@primemarketpay/api';
import type { PaymentProvider, ProviderResult } from '@primemarketpay/providers-contract';
import type { QueueJob } from '@primemarketpay/queue';

const TOKEN = 'mock-callback-token';
const MERCHANT = '11111111-1111-4111-8111-111111111111';

/* ------------------------------------------------------------------ *
 * Harness — real PaymentsRepo over an in-memory sql fake
 * ------------------------------------------------------------------ */

interface ChargeRec {
  id: string;
  public_id: string;
  intent_id: string;
  merchant_id: string;
  mode: string;
  amount: string;
  currency: string;
  status: PaymentStatus;
  settled_provider_key: string | null;
  primemarketpay_fee_minor_pinned: string | null;
  intent_public_id: string;
  reference: string;
}

function harness(provider?: PaymentProvider, providerKey = 'mock') {
  const charges = new Map<string, ChargeRec>();
  const intents = new Map<string, { status: PaymentStatus }>();
  const attempts: Array<{ charge_id: string; provider_key: string; attempt_number: number; provider_ref: string | null }> = [];
  const processed: Array<{ chargeId: string | null; error?: string }> = [];
  const entries: Array<{ idempotencyKey: string; postings: Array<{ account: { code: string }; direction: string; amount: bigint }> }> = [];
  const reviews: Array<{ reason: string }> = [];
  const schedules: Array<{ chargeId: string }> = [];
  const autoWithdrawals: Array<{ chargePublicId: string; queued: boolean }> = [];
  const webhookEvents: Array<{ idempotencyKey: string }> = [];

  function seedCharge(input: { id: string; publicId: string; status: PaymentStatus; ref: string; amount?: string; pin?: string }) {
    const intentId = `int-${input.id}`;
    charges.set(input.id, {
      id: input.id,
      public_id: input.publicId,
      intent_id: intentId,
      merchant_id: MERCHANT,
      mode: 'test',
      amount: input.amount ?? '100000',
      currency: 'GHS',
      status: input.status,
      settled_provider_key: null,
      primemarketpay_fee_minor_pinned: input.pin ?? '300',
      intent_public_id: `pi-${input.id}`,
      reference: `ref-${input.id}`,
    });
    intents.set(intentId, { status: input.status });
    attempts.push({ charge_id: input.id, provider_key: 'mock', attempt_number: 1, provider_ref: input.ref });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');

    if (text.includes('INSERT INTO raw_callbacks')) return [];
    if (text.includes('UPDATE raw_callbacks')) {
      processed.push({ chargeId: (values[0] as string | null) ?? null, error: (values[1] as string | undefined) ?? undefined });
      return [];
    }
    if (text.includes('FROM provider_attempts pa')) {
      const [providerKey, providerRef] = values as string[];
      const match = attempts
        .filter((a) => a.provider_key === providerKey && a.provider_ref === providerRef)
        .sort((a, b) => b.attempt_number - a.attempt_number)[0];
      const rec = match && charges.get(match.charge_id);
      return rec ? [{ ...rec }] : [];
    }
    if (text.includes('SELECT status FROM charges')) {
      const rec = charges.get(String(values[0]));
      return rec ? [{ status: rec.status }] : [];
    }
    if (text.includes('UPDATE payment_intents SET status')) {
      const [status, chargeId] = values as [PaymentStatus, string];
      const charge = charges.get(chargeId);
      const intent = charge && intents.get(charge.intent_id);
      if (intent && intent.status !== status) intent.status = status;
      return [];
    }
    if (text.includes('UPDATE charges SET status')) {
      // values: [status, settledKey, fees…, status, chargeId, previous]
      // — the conditional claim: the row moves only while it still
      // holds the previous status, and RETURNING id reports the win.
      const status = values[0] as PaymentStatus;
      const chargeId = String(values[values.length - 2]);
      const previous = values[values.length - 1] as PaymentStatus;
      const rec = charges.get(chargeId);
      if (rec && rec.status === previous) {
        rec.status = status;
        return [{ id: chargeId }];
      }
      return [];
    }
    if (text.includes('UPDATE charges') && text.includes('SET last_polled_at')) {
      schedules.push({ chargeId: String(values[values.length - 1]) });
      return [];
    }
    if (text.includes('INSERT INTO review_items')) {
      reviews.push({ reason: String(values[3] ?? '') });
      return [];
    }
    if (text.includes('FROM merchants')) return []; // getFeeOverride: no override
    if (text.includes('INSERT INTO provider_attempts')) return []; // recordAttempt (diagnostic)
    throw new Error(`credit-blocks fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  const payments = new PaymentsRepo(sql as never);

  const ledger = {
    async writeEntry(entry: { idempotencyKey: string; postings: Array<{ account: { code: string }; direction: string; amount: bigint }> }) {
      const replay = entries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) entries.push(entry);
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  } as unknown as LedgerRepo;

  const payouts = {
    queuedCharges: new Set<string>(),
    async withdrawalCommissionInputs() {
      return { overrideBps: null, requestedBps: null };
    },
    async queueAutoWithdrawal(input: { chargeId: string; chargePublicId: string }) {
      if (this.queuedCharges.has(input.chargeId)) {
        autoWithdrawals.push({ chargePublicId: input.chargePublicId, queued: false });
        return { queued: false, reason: 'already_queued' as const };
      }
      this.queuedCharges.add(input.chargeId);
      autoWithdrawals.push({ chargePublicId: input.chargePublicId, queued: true });
      return { queued: true, payoutId: 'po-1', publicId: 'po_test', netMinor: 1n };
    },
  };

  const webhooks = {
    async emit(input: { idempotencyKey: string }) {
      const replay = webhookEvents.some((e) => e.idempotencyKey === input.idempotencyKey);
      if (!replay) webhookEvents.push({ idempotencyKey: input.idempotencyKey });
      return { emitted: !replay, deliveries: replay ? 0 : 1 };
    },
  };

  function mockProvider(): PaymentProvider {
    return new MockProviderV1({
      providerKey: 'mock',
      adapterVersion: 'v1',
      mode: 'test',
      enabled: true,
      priority: 1,
      weight: 1,
      baseUrl: 'https://mock.local',
      credentials: { callbackToken: TOKEN },
    });
  }

  const worker = new CallbackWorker({
    queue: {} as never,
    payments,
    ledger,
    providers: new Map([[providerKey, provider ?? mockProvider()]]),
    mode: 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    payouts: payouts as never,
    autoWithdraw: { cutoffHourUtc: 22, commission: { capMinor: null } },
    webhooks: webhooks as never,
    log: () => {},
  });

  const poller = new StatusPoller({
    payments,
    ledger,
    providers: new Map([[providerKey, provider ?? mockProvider()]]),
    mode: 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    payouts: payouts as never,
    autoWithdraw: { cutoffHourUtc: 22, commission: { capMinor: null } },
    webhooks: webhooks as never,
    log: () => {},
  });

  function job(body: string) {
    return {
      id: 'job_1',
      type: 'provider.callback',
      attempts: 0,
      enqueuedAt: new Date().toISOString(),
      payload: {
        providerKey: 'mock',
        body,
        headers: { 'content-type': 'application/json' },
        receivedAt: new Date().toISOString(),
        pathParams: { token: TOKEN },
      },
    };
  }

  function pollableCharge(id: string, over: Partial<PollableCharge> = {}): PollableCharge {
    const rec = charges.get(id)!;
    return {
      id: rec.id,
      publicId: rec.public_id,
      intentId: rec.intent_id,
      intentPublicId: rec.intent_public_id,
      reference: rec.reference,
      merchantId: rec.merchant_id,
      mode: 'test',
      amountMinor: BigInt(rec.amount),
      currency: 'GHS',
      status: rec.status,
      settledProviderKey: null,
      providerKey: 'mock',
      nextAction: null,
      providerRef: attempts.find((a) => a.charge_id === id)?.provider_ref ?? null,
      pollAttempts: 0,
      createdAt: new Date(),
      primemarketpayFeeMinorPinned: rec.primemarketpay_fee_minor_pinned != null ? BigInt(rec.primemarketpay_fee_minor_pinned) : null,
      ...over,
    } as PollableCharge;
  }

  return { worker, poller, payments, seedCharge, charges, intents, entries, reviews, autoWithdrawals, webhookEvents, processed, job, pollableCharge };
}

/** A provider stub for re-query shapes the mock cannot report. */
function stubProvider(result: unknown, key = 'mock') {
  return {
    key,
    version: 'v1',
    async queryCollectionStatus() {
      return result;
    },
  } as unknown as PaymentProvider;
}

function ok<T>(value: T): ProviderResult<T> {
  return { ok: true, value } as ProviderResult<T>;
}

/* ------------------------------------------------------------------ *
 * The claim — one settler
 * ------------------------------------------------------------------ */

test('two concurrent updateChargeStatus calls to succeeded — only one wins the claim', async () => {
  const h = harness();
  h.seedCharge({ id: 'chg-1', publicId: 'chg_claim1', status: 'processing', ref: 'MOCK-claim-success' });

  const [first, second] = await Promise.all([
    h.payments.updateChargeStatus('chg-1', 'succeeded'),
    h.payments.updateChargeStatus('chg-1', 'succeeded'),
  ]);

  const wins = [first, second].filter((r) => r.changed);
  assert.equal(wins.length, 1, 'exactly one caller may flip the charge to succeeded');
  assert.equal(wins[0]?.previous, 'processing');
  const losers = [first, second].filter((r) => !r.changed);
  assert.equal(losers.length, 1);
  assert.equal(losers[0]?.previous, 'succeeded', 'the loser re-reads the settled state instead of throwing');
  assert.equal(h.charges.get('chg-1')?.status, 'succeeded');
});

test('poller + callback racing the same charge credit it exactly once', async () => {
  const h = harness();
  h.seedCharge({ id: 'chg-race', publicId: 'chg_race1', status: 'processing', ref: 'MOCK-race-success', amount: '100000', pin: '300' });

  const [pollOut, workerOut] = await Promise.all([
    h.poller.pollOne(h.pollableCharge('chg-race')),
    h.worker.processOne(h.job(JSON.stringify({ order_id: 'MOCK-race-success', status: 'COMPLETED', amount: '1000.00' }))),
  ]);

  // One ledger entry, however the race landed.
  assert.equal(h.entries.length, 1, 'one collection_succeeded entry');
  assert.equal(h.entries[0]?.idempotencyKey, 'collection_succeeded:chg_race1');
  // Exactly one of the two paths reports the write.
  const writers = [pollOut, workerOut].filter((o) => (o as { ledgerWritten?: boolean }).ledgerWritten === true);
  assert.equal(writers.length, 1, 'exactly one settler writes');
  // The loser's side effects are deduped, not doubled: the
  // auto-withdrawal queue attempt fires twice (both paths try) but
  // the second is already_queued, and the merchant webhook emits
  // once (same idempotency key).
  assert.equal(h.autoWithdrawals.filter((a) => a.queued).length, 1, 'one auto-withdrawal queued');
  assert.equal(h.webhookEvents.length, 1, 'one merchant webhook event');
  assert.equal(h.webhookEvents[0]?.idempotencyKey, 'payment_intent.succeeded:chg_race1');
  assert.equal(h.charges.get('chg-race')?.status, 'succeeded');
  assert.equal(h.intents.get('int-chg-race')?.status, 'succeeded');
});

/* ------------------------------------------------------------------ *
 * Amount — the pinned figure, never the reported one
 * ------------------------------------------------------------------ */

test('a re-query reporting gross + the gateway fee credits the pinned amount only', async () => {
  // Yebeck reports the gross PLUS its own 0.3% fee (live evidence
  // 2026-11-27: reported - fee == gross, e.g. reported 51153, fee
  // 153, gross 51000). The credit must be the pinned amount — the
  // extra must never be credited.
  const reported = ok({ status: 'succeeded', amount: { amount: 10_030n, currency: 'GHS' }, providerFeeMinor: 30n, providerRef: 'YEB-1', raw: {} });
  const h = harness(stubProvider(reported, 'yebeck'), 'yebeck');
  h.seedCharge({ id: 'chg-amt', publicId: 'chg_amt1', status: 'processing', ref: 'YEB-1', amount: '10000', pin: '300' });

  const out = await h.poller.pollOne(h.pollableCharge('chg-amt', { providerKey: 'yebeck', providerRef: 'YEB-1' }));
  assert.equal(out.kind, 'resolved');
  assert.equal(h.entries.length, 1);

  const entry = h.entries[0]!;
  const payable = entry.postings.filter((p) => p.account.code === 'merchant_payable');
  const credited = payable.filter((p) => p.direction === 'credit').reduce((sum, p) => sum + p.amount, 0n);
  const debited = payable.filter((p) => p.direction === 'debit').reduce((sum, p) => sum + p.amount, 0n);
  // Pinned: gross 10,000, pin 300, gateway 1% of requested 9,700 = 97.
  assert.equal(credited, 10_000n, 'the merchant is credited the pinned gross, not the reported 10,030');
  assert.equal(debited, 397n, 'pin 300 + gateway 97');
  assert.equal(credited - debited, 9_603n, 'net payable is the pinned net');
  assert.equal(h.charges.get('chg-amt')?.status, 'succeeded');
});

test('a terminal charge re-delivered stays terminal — no credit', async () => {
  const h = harness();
  h.seedCharge({ id: 'chg-term', publicId: 'chg_term1', status: 'failed', ref: 'MOCK-term-success' });

  const out = await h.worker.processOne(h.job(JSON.stringify({ order_id: 'MOCK-term-success', status: 'COMPLETED', amount: '1000.00' })));
  assert.equal(out.kind, 'ignored');
  assert.equal(h.entries.length, 0, 'a late success for a failed charge writes no ledger entry');
  assert.equal(h.charges.get('chg-term')?.status, 'failed');
  assert.equal(h.webhookEvents.length, 0, 'no success event is emitted for a terminal charge');
});

test('a gateway reporting PAID with no amount never settles on trust', async () => {
  // Yebeck always states the amount on a status read; a missing one
  // is anomalous. The charge must park in manual_review for a human
  // to confirm the figure — never settle at the full pinned gross.
  const reported = ok({ status: 'succeeded', providerRef: 'YEB-2', raw: {} });
  const h = harness(stubProvider(reported, 'yebeck'), 'yebeck');
  h.seedCharge({ id: 'chg-noamt', publicId: 'chg_noamt1', status: 'processing', ref: 'YEB-2', amount: '10000', pin: '300' });

  const out = await h.poller.pollOne(h.pollableCharge('chg-noamt', { providerKey: 'yebeck', providerRef: 'YEB-2' }));
  assert.equal(out.kind, 'escalated');
  assert.equal((out as { reason?: string }).reason, 'missing_reported_amount');
  assert.equal(h.entries.length, 0, 'no ledger entry without a stated amount');
  assert.equal(h.charges.get('chg-noamt')?.status, 'manual_review');
  assert.ok(h.reviews.some((r) => r.reason === 'missing_reported_amount'), 'a review item names the missing amount');
});

/* ------------------------------------------------------------------ *
 * Refunds — one send, one reference
 * ------------------------------------------------------------------ */

function refundHarness() {
  const sends: Array<{ reference?: string; amountMinor: bigint }> = [];
  const row = {
    public_id: 'rfd_abcdef0123456789',
    status: 'pending',
    amount_minor: '9700',
    customer_msisdn: '0248774213',
    provider_ref: 'MOCK-order-1',
    refund_ref: null as string | null,
    send_started_at: null as string | null,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.join(' ').replace(/\s+/g, ' ');

    if (text.includes('FROM refund_requests WHERE public_id')) {
      return [{ ...row }];
    }
    if (text.includes('SELECT status, refund_ref, send_started_at')) {
      return [{ status: row.status, refund_ref: row.refund_ref, send_started_at: row.send_started_at }];
    }
    if (text.includes('UPDATE refund_requests') && text.includes('send_started_at = now()')) {
      // The lease-aware claim: pending wins; approved with no ref
      // wins only when no send started in the last 5 minutes.
      const leaseFree = row.send_started_at === null || Date.now() - new Date(row.send_started_at).getTime() >= 5 * 60_000;
      if (row.status === 'pending' || (row.status === 'approved' && row.refund_ref === null && leaseFree)) {
        row.status = 'approved';
        row.send_started_at = new Date().toISOString();
        return [{ public_id: row.public_id }];
      }
      return [];
    }
    if (text.includes("SET status = 'sent'")) {
      row.status = 'sent';
      row.refund_ref = String(values[0]);
      return [];
    }
    if (text.includes('SET failure_reason')) {
      // pending-settlement: the row stays `approved` with no ref.
      return [];
    }
    if (text.includes("SET status = 'failed'")) {
      row.status = 'failed';
      return [];
    }
    throw new Error(`refund fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  const sender = {
    async sendRefund(input: { reference?: string; amountMinor: bigint }): Promise<{ ok: boolean; pending: boolean; providerRef?: string; detail?: string }> {
      sends.push({ reference: input.reference, amountMinor: input.amountMinor });
      return { ok: true, pending: false, providerRef: input.reference ?? 'SENT-REF' };
    },
  };

  return { sql, sender, sends, row };
}

test('the same refund approved twice concurrently sends once, with one deterministic reference', async () => {
  const h = refundHarness();
  const expectedRef = refundReference('rfd_abcdef0123456789');
  assert.equal(expectedRef, 'PRIMEMARKETPAYABCDEF012345', 'the reference is derived from the public_id, not minted');

  const [first, second] = await Promise.all([
    decideRefund(h.sql, h.sender as never, { publicId: 'rfd_abcdef0123456789', adminId: '11111111-1111-4111-8111-111111111111', action: 'approve' }),
    decideRefund(h.sql, h.sender as never, { publicId: 'rfd_abcdef0123456789', adminId: '11111111-1111-4111-8111-111111111111', action: 'approve' }),
  ]);

  // One send, one reference — the gateway sees one refund.
  assert.equal(h.sends.length, 1, 'the gateway must be told to send once, not twice');
  assert.equal(h.sends[0]?.reference, expectedRef);
  assert.equal(h.sends[0]?.amountMinor, 9_700n, 'the refund is the requested basis, never more');
  // The winner reports sent; the loser reports the send already in
  // progress instead of sending again.
  const outcomes = [first.outcome, second.outcome].sort();
  assert.deepEqual(outcomes, ['send_in_progress', 'sent']);
  assert.equal(h.row.status, 'sent');
  assert.equal(h.row.refund_ref, expectedRef);
});

test('a refund retried after the lease expires reuses the same reference', async () => {
  const h = refundHarness();
  const admin = { publicId: 'rfd_abcdef0123456789', adminId: '11111111-1111-4111-8111-111111111111', action: 'approve' as const };
  const expectedRef = refundReference('rfd_abcdef0123456789');

  // First send is pending-settlement (the gateway has not confirmed
  // it): the row stays `approved` with no refund_ref.
  h.sender.sendRefund = async (input: { reference?: string; amountMinor: bigint }) => {
    h.sends.push({ reference: input.reference, amountMinor: input.amountMinor });
    return { ok: false, pending: true, detail: 'gateway has not confirmed yet' };
  };
  const first = await decideRefund(h.sql, h.sender as never, admin);
  assert.equal(first.outcome, 'pending_settlement');
  assert.equal(h.sends.length, 1);

  // An immediate retry is refused — the lease is held.
  const immediate = await decideRefund(h.sql, h.sender as never, admin);
  assert.equal(immediate.outcome, 'send_in_progress');
  assert.equal(h.sends.length, 1, 'no second send while the lease is held');

  // Six minutes later the lease has expired: a human who verified at
  // the gateway may retry — and the retry replays the SAME reference,
  // so the gateway sees one refund, not two.
  h.row.send_started_at = new Date(Date.now() - 6 * 60_000).toISOString();
  h.sender.sendRefund = async (input: { reference?: string; amountMinor: bigint }) => {
    h.sends.push({ reference: input.reference, amountMinor: input.amountMinor });
    return { ok: true, pending: false, providerRef: input.reference ?? 'SENT-REF' };
  };
  const retry = await decideRefund(h.sql, h.sender as never, admin);
  assert.equal(retry.outcome, 'sent');
  assert.equal(h.sends.length, 2);
  assert.equal(h.sends[1]?.reference, expectedRef, 'the retry reuses the first send’s reference');
  assert.equal(h.sends[0]?.reference, h.sends[1]?.reference, 'both attempts carry the identical reference');
});

/* ------------------------------------------------------------------ *
 * Failed-payout reversal — exactly once
 * ------------------------------------------------------------------ */

test('a failed payout reversed twice concurrently reverses once', async () => {
  const entries: Array<{ idempotencyKey: string }> = [];
  const ledger = {
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = entries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) entries.push({ idempotencyKey: entry.idempotencyKey });
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  };
  let status: 'processing' | 'failed' = 'processing';
  const payouts = {
    async markFailed() {
      if (status !== 'processing') return false;
      status = 'failed';
      return true;
    },
  };
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map(),
    mode: 'live',
    defaultProviderKey: 'yebeck',
    log: () => {},
  });
  const payout = {
    id: 'po-uuid-1',
    publicId: 'po_rev1',
    merchantId: MERCHANT,
    mode: 'live',
    amountMinor: 10_000n,
    netMinor: 9_500n,
    currency: 'GHS',
    source: 'merchant_requested',
    destination: { kind: 'mobile_money', accountNumber: '0248774213', accountName: 'Test', bankCode: null, network: 'MTN' },
    providerKey: 'yebeck',
    providerFeeMinor: null,
    dispatchAttempts: 0,
  } as never;

  const [first, second] = await Promise.all([
    dispatcher.failPayout(payout, 'gateway rejected it', 0),
    dispatcher.failPayout(payout, 'gateway rejected it', 0),
  ]);

  assert.equal(first, true);
  assert.equal(second, false, 'the loser writes no second reversal');
  assert.equal(entries.length, 1, 'one reversal entry — the merchant is credited back exactly once');
  assert.equal(entries[0]?.idempotencyKey, 'payout_failed:po_rev1:0');
  assert.equal(status, 'failed');
});
