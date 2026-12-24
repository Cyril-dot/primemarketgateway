/**
 * Settlement isolation (owner requirement, 2026-10-20).
 *
 * "Even if it happens again, other failed transactions that are
 * previous won't mark as successful for one successful one."
 *
 * The prompt-stacking fix (b5b9096..ee053f8) stopped retries from
 * minting sibling charges. These tests pin the second line of
 * defence, for the stacks that already exist and the gateways that
 * report late: one charge's success settles THAT charge only.
 *
 * Unlike worker.test.ts, the payments side here is the REAL
 * PaymentsRepo over an in-memory sql fake — so the app-level
 * transition guard (status-transitions.test.ts covers it directly)
 * is exercised end to end through the callback worker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CallbackWorker, type CallbackPayload } from '@primemarketpay/worker';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { Ok, type PaymentProvider } from '@primemarketpay/providers-contract';
import type { QueueJob } from '@primemarketpay/queue';
import { PaymentsRepo, type LedgerRepo, type PaymentStatus } from '@primemarketpay/db';

const TOKEN = 'mock-callback-token';
const MERCHANT = '11111111-1111-4111-8111-111111111111';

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

function harness(provider?: PaymentProvider) {
  const charges = new Map<string, ChargeRec>();
  const intents = new Map<string, { status: PaymentStatus }>();
  const attempts: Array<{ charge_id: string; provider_key: string; attempt_number: number; provider_ref: string | null }> = [];
  const processed: Array<{ chargeId: string | null; error?: string }> = [];
  const entries: Array<{ idempotencyKey: string }> = [];

  function seedCharge(input: { id: string; publicId: string; status: PaymentStatus; ref: string; amount?: string }) {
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
      primemarketpay_fee_minor_pinned: null,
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
      // markCallbackProcessed: values are [chargeId, error, rawCallbackId].
      processed.push({ chargeId: (values[0] as string | null) ?? null, error: (values[1] as string | undefined) ?? undefined });
      return [];
    }
    if (text.includes('FROM provider_attempts pa')) {
      // findChargeByProviderRef: [providerKey, providerRef], latest attempt first.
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
      // — the conditional claim (2026-11-27): the row moves only
      // while it still holds the previous status, and RETURNING id
      // reports whether the claim won.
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
    if (text.includes('FROM merchants')) return []; // getFeeOverride: no override
    if (text.includes('INSERT INTO provider_attempts')) return []; // recordAttempt (diagnostic)
    throw new Error(`isolation fake: unhandled statement: ${text.slice(0, 90)}`);
  };

  const payments = new PaymentsRepo(sql as never);

  const ledger = {
    async writeEntry(entry: { idempotencyKey: string }) {
      const replay = entries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) entries.push({ idempotencyKey: entry.idempotencyKey });
      return { entryId: 'e1', written: !replay, postingCount: 6 };
    },
  } as unknown as LedgerRepo;

  const worker = new CallbackWorker({
    queue: {} as never,
    payments,
    ledger,
    providers: new Map([['mock', provider ?? mockProvider()]]),
    mode: 'test',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 150, reserveBps: 500 },
    log: () => {},
  });

  function job(body: string): QueueJob<CallbackPayload> {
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

  return { worker, seedCharge, charges, intents, processed, entries, job };
}

function successBody(ref: string): string {
  return JSON.stringify({ order_id: ref, status: 'COMPLETED', amount: '1000.00' });
}

/* ------------------------------------------------------------------ *
 * (a) Sibling isolation — the stacking scenario itself
 * ------------------------------------------------------------------ */

test('sibling isolation: settling charge B leaves failed charge A failed, A’s ledger untouched', async () => {
  const h = harness();
  // Two charges for the same customer, same ₵1,000.00 — one dead
  // attempt and one live attempt from the retry stack.
  h.seedCharge({ id: 'chg-a', publicId: 'chg_stackA', status: 'failed', ref: 'MOCK-stack-a-success' });
  h.seedCharge({ id: 'chg-b', publicId: 'chg_stackB', status: 'requires_action', ref: 'MOCK-stack-b-success' });

  // B's prompt is approved. B — and only B — settles.
  const outB = await h.worker.processOne(h.job(successBody('MOCK-stack-b-success')));
  assert.equal(outB.kind, 'processed');
  if (outB.kind === 'processed') {
    assert.equal(outB.status, 'succeeded');
    assert.equal(outB.ledgerWritten, true);
  }
  assert.equal(h.charges.get('chg-b')?.status, 'succeeded');
  assert.equal(h.intents.get('int-chg-b')?.status, 'succeeded');
  assert.deepEqual(h.entries.map((e) => e.idempotencyKey), ['collection_succeeded:chg_stackB']);

  // A never moved, and no ledger entry names it.
  assert.equal(h.charges.get('chg-a')?.status, 'failed');
  assert.equal(h.intents.get('int-chg-a')?.status, 'failed');

  // Now the LATE approval of A's own stacked prompt arrives — the
  // gateway genuinely reports A's ref as succeeded. It still must
  // not resurrect A: the event is parked as a reconciliation
  // exception against A, and the ledger stays exactly as B left it.
  const outA = await h.worker.processOne(h.job(successBody('MOCK-stack-a-success')));
  assert.equal(outA.kind, 'ignored');
  if (outA.kind === 'ignored') assert.equal(outA.reason, 'success event for terminal charge');
  assert.equal(h.charges.get('chg-a')?.status, 'failed');
  assert.equal(h.intents.get('int-chg-a')?.status, 'failed');
  assert.equal(h.entries.length, 1);
  assert.ok(
    h.processed.some((p) => p.chargeId === 'chg-a' && p.error === 'success event for failed charge'),
    'the late success must surface as a reconciliation exception against A',
  );
});

test('a failure callback resolves only its own charge in the stack', async () => {
  const h = harness();
  h.seedCharge({ id: 'chg-c', publicId: 'chg_stackC', status: 'requires_action', ref: 'MOCK-stack-c-fail' });
  h.seedCharge({ id: 'chg-d', publicId: 'chg_stackD', status: 'requires_action', ref: 'MOCK-stack-d-success' });

  const out = await h.worker.processOne(h.job(JSON.stringify({ order_id: 'MOCK-stack-c-fail', status: 'FAILED' })));
  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') {
    assert.equal(out.status, 'failed');
    assert.equal(out.ledgerWritten, false);
  }
  assert.equal(h.charges.get('chg-c')?.status, 'failed');
  // The sibling is exactly as it was — still live, still settleable.
  assert.equal(h.charges.get('chg-d')?.status, 'requires_action');
  assert.equal(h.entries.length, 0);
});

/* ------------------------------------------------------------------ *
 * (c) Success events for terminal charges
 * ------------------------------------------------------------------ */

for (const status of ['failed', 'expired', 'reversed'] as const) {
  test(`a success event for a ${status} charge is a reconciliation exception, never a credit`, async () => {
    const h = harness();
    h.seedCharge({ id: 'chg-t', publicId: 'chg_term1', status, ref: 'MOCK-term-success' });

    const out = await h.worker.processOne(h.job(successBody('MOCK-term-success')));
    assert.equal(out.kind, 'ignored');
    if (out.kind === 'ignored') assert.equal(out.reason, 'success event for terminal charge');
    assert.equal(h.charges.get('chg-t')?.status, status);
    assert.equal(h.intents.get('int-chg-t')?.status, status);
    assert.equal(h.entries.length, 0);
    assert.ok(h.processed.some((p) => p.chargeId === 'chg-t' && p.error === `success event for ${status} charge`));
  });
}

/* ------------------------------------------------------------------ *
 * (d) Amount mismatch on the re-query
 * ------------------------------------------------------------------ */

/** A provider whose status query reports a settled amount — one pesewa short. */
function mismatchedAmountProvider(reportedMinor: bigint): PaymentProvider {
  return {
    key: 'mock',
    version: 'v1',
    verifyCallback: () => ({ ok: true, method: 'shared_secret' }),
    parseCallback: () =>
      Ok({
        providerRef: 'STUB-amount-1',
        status: 'succeeded',
        kind: 'collection',
        requiresStatusQuery: true,
        raw: {},
      }),
    queryCollectionStatus: async () =>
      Ok({
        status: 'succeeded',
        providerRef: 'STUB-amount-1',
        amount: { amount: reportedMinor, currency: 'GHS' },
        raw: {},
      }),
  } as unknown as PaymentProvider;
}

test('an amount mismatch on the re-query is held for review and never credited', async () => {
  const h = harness(mismatchedAmountProvider(99_999n)); // ₵999.99 reported against a ₵1,000.00 charge
  h.seedCharge({ id: 'chg-m', publicId: 'chg_mismatch1', status: 'requires_action', ref: 'STUB-amount-1' });

  const out = await h.worker.processOne(h.job(successBody('STUB-amount-1')));
  assert.equal(out.kind, 'processed');
  if (out.kind === 'processed') {
    assert.equal(out.status, 'manual_review');
    assert.equal(out.ledgerWritten, false);
  }
  assert.equal(h.charges.get('chg-m')?.status, 'manual_review');
  assert.equal(h.entries.length, 0);
  assert.ok(h.processed.some((p) => p.chargeId === 'chg-m' && p.error === 'amount mismatch'));
});
