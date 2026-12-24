/**
 * POST /v1/checkout/:id/momo — the re-initiation guard.
 *
 * Regression for the 2026-10-08 incident: the hosted checkout page
 * let a customer re-enter their number on an intent whose prompt was
 * already live. The handler minted a SECOND prompt and rewrote the
 * charge's only provider_attempt ref to it. A customer who approved
 * the FIRST prompt paid a reference no charge pointed at — the money
 * settled at the gateway, the charge tracked the unpaid prompt,
 * failed, and the checkout page told a customer who had paid
 * "Payment not completed".
 *
 * The guard: succeeded or in-flight charges are reported, never
 * re-initiated. Only terminal-dead charges may re-initiate.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo, PaymentStatus } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

function harness(chargeStatus: PaymentStatus, nextAction: unknown = { type: 'await_prompt' }, feePinned?: bigint, failReason?: string) {
  const charge = {
    id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
    reference: 'order-1', merchantId: MERCHANT_ID,
    mode: 'test' as const, amountMinor: 5000n, currency: 'GHS',
    status: chargeStatus, settledProviderKey: null, nextAction,
    ...(feePinned !== undefined ? { primemarketpayFeeMinorPinned: feePinned } : {}),
  };
  const calls = { initiate: 0, refWrites: 0, appends: [] as Array<Record<string, unknown>>, nextActionWrites: 0, attempts: [] as Array<Record<string, unknown>> };
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];

  const mock = new MockProviderV1({
    providerKey: 'mock', adapterVersion: 'v1', mode: 'test', enabled: true,
    priority: 1, weight: 1, baseUrl: 'https://mock.local', credentials: { callbackToken: 'tok' },
  });
  const countingProvider = {
    ...mock, key: mock.key, version: mock.version,
    initiateCollection: async (...args: Parameters<MockProviderV1['initiateCollection']>) => {
      calls.initiate += 1;
      if (failReason !== undefined) {
        // Simulate what the real HttpClient does: the attempt (with
        // the provider's response) is recorded through ctx, then the
        // adapter returns Err.
        const ctx = args[1] as unknown as { recordAttempt?: (rec: Record<string, unknown>) => void };
        ctx.recordAttempt?.({
          providerKey: 'mock', adapterVersion: 'v1', operation: 'mock.collection',
          chargeId: 'chg_test1', url: 'https://mock.local', httpMethod: 'POST',
          requestBody: {}, responseBody: { reference: 'MOCK-1', status: 'failed', message: failReason },
          httpStatus: 201, latencyMs: 12, attemptNumber: 1, outcome: 'error',
          startedAt: new Date().toISOString(),
        });
        return {
          ok: false,
          error: {
            code: 'PROVIDER_ERROR',
            message: `Yebeck reported the collection as failed at initiation: ${failReason}`,
            providerKey: 'mock', adapterVersion: 'v1', httpStatus: 201,
            raw: { reference: 'MOCK-1', status: 'failed', message: failReason },
          },
        };
      }
      return mock.initiateCollection(...args);
    },
  };

  const payments = {
    async findIntentByPublicIdAndSecret(publicId: string, secret: string) {
      if (publicId !== 'pi_test1' || secret !== 'cs_test') return null;
      return { intentId: 'iu1', publicId: 'pi_test1' };
    },
    async findChargeByPublicId(publicId: string) {
      return publicId === 'chg_test1' ? charge : null;
    },
    async updateAttemptProviderRef() { calls.refWrites += 1; },
    async appendAttemptProviderRef(input: Record<string, unknown>) { calls.appends.push(input); },
    async updateIntentNextAction() { calls.nextActionWrites += 1; },
    async recordAttempt(input: Record<string, unknown>) { calls.attempts.push(input); },
    async updateChargeStatus(_chargeId: string, status: string) {
      charge.status = status as PaymentStatus;
      return { changed: true, previous: 'created' as PaymentStatus };
    },
  } as unknown as PaymentsRepo;

  const identity = {} as unknown as IdentityRepo;
  return { payments, identity, countingProvider, calls, charge, logs };
}

async function withServer(
  h: ReturnType<typeof harness>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createApiServer({
    port: 0,
    identity: h.identity,
    payments: h.payments,
    providers: new Map([['mock', h.countingProvider as never]]),
    defaultProviderKey: 'mock',
    callbackBaseUrl: 'https://hooks.test',
    log: (level, msg, fields) => { h.logs.push({ level, msg, fields }); },
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function postMomo(base: string) {
  return fetch(`${base}/v1/checkout/pi_test1/momo?cs=cs_test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '0244123456', network: 'MTN' }),
  });
}

test('a live prompt is never re-initiated: 409 already_submitted, no new prompt, no ref rewrite', async () => {
  const h = harness('requires_action');
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'already_submitted');
  });
  assert.equal(h.calls.initiate, 0);
  assert.equal(h.calls.refWrites, 0);
  assert.equal(h.calls.appends.length, 0);
});

test('a succeeded charge reports success and sends nothing', async () => {
  const h = harness('succeeded', null);
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'succeeded');
  });
  assert.equal(h.calls.initiate, 0);
  assert.equal(h.calls.refWrites, 0);
  assert.equal(h.calls.appends.length, 0);
});

test('a failed charge may re-initiate (the legitimate retry) — and APPENDS its attempt', async () => {
  const h = harness('failed', null);
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 201);
  });
  assert.equal(h.calls.initiate, 1);
  // Append-only (owner fix, 2026-10-20): the new prompt's ref lands
  // on a NEW attempt row; the previous attempt's ref is never
  // overwritten, so a late approval of the old prompt still resolves
  // to this charge.
  assert.equal(h.calls.refWrites, 0);
  assert.equal(h.calls.appends.length, 1);
  const appended = h.calls.appends[0]!;
  assert.equal(appended.chargeId, 'cu1');
  assert.equal(appended.merchantId, MERCHANT_ID);
  assert.equal(appended.providerKey, 'mock');
  assert.match(String(appended.providerRef), /^MOCK-order-1-momo-\d+$/);
});

test('a created charge with no prompt yet may initiate', async () => {
  const h = harness('created', null);
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 201);
  });
  assert.equal(h.calls.initiate, 1);
});

test('a created charge with a stored yebeck_ready binding may initiate', async () => {
  const h = harness('created', { type: 'yebeck_ready', phone: '0244123456', network: 'MTN', account_name: 'Ama Serwaa' });
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 201);
  });
  assert.equal(h.calls.initiate, 1);
  // The prompt moved the charge out of 'created' so it can settle.
  assert.equal(h.charge.status, 'processing');
});

test('an expired charge → 410 checkout_expired, sends nothing', async () => {
  const h = harness('expired', null);
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 410);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'checkout_expired');
  });
  assert.equal(h.calls.initiate, 0);
  assert.equal(h.calls.appends.length, 0);
});

test('GET /v1/checkout/:id returns the payer receipt: principal + fee + total in GH₵ amounts', async () => {
  // Pinned fee GH₵1.00 on a GH₵50.00 total: principal GH₵49.00.
  const h = harness('created', null, 100n);
  await withServer(h, async (base) => {
    const res = await fetch(`${base}/v1/checkout/pi_test1?cs=cs_test`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      amount_minor: number;
      merchant_amount: number;
      fee_charged_to_customer: number;
    };
    assert.equal(body.amount_minor, 5000);
    assert.equal(body.merchant_amount, 4900);
    assert.equal(body.fee_charged_to_customer, 100);
    // The three figures add up — the page never recomputes a fee
    // from a percentage.
    assert.equal(body.merchant_amount + body.fee_charged_to_customer, body.amount_minor);
  });
});

test('GET /v1/checkout/:id with no pinned fee reports a zero fee, not a missing one', async () => {
  const h = harness('created', null);
  await withServer(h, async (base) => {
    const res = await fetch(`${base}/v1/checkout/pi_test1?cs=cs_test`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      amount_minor: number;
      merchant_amount: number;
      fee_charged_to_customer: number;
    };
    assert.equal(body.amount_minor, 5000);
    assert.equal(body.merchant_amount, 5000);
    assert.equal(body.fee_charged_to_customer, 0);
  });
});

test('a provider rejection at initiation is LOGGED with charge/intent ids and the attempt is RECORDED', async () => {
  // Regression for 2026-11-27: a GH₵10 ZentraPay deposit failed at
  // initiation ("Yebeck reported the collection as failed at
  // initiation: no reason given") and the api log showed NOTHING as
  // an error — the /momo handler returned the 402 silently and its
  // context carried recordAttempt: () => {}, so the provider's
  // request/response was discarded. A failed initiation must now
  // leave a clear error line (charge + intent + Yebeck body) and a
  // provider_attempts row.
  const h = harness('created', null, undefined, 'Yebeck said no');
  await withServer(h, async (base) => {
    const res = await postMomo(base);
    assert.equal(res.status, 402);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'payment_failed');
    assert.match(body.error.message, /Yebeck said no/);
  });
  assert.equal(h.calls.initiate, 1);
  // The attempt row was recorded through ctx.recordAttempt.
  assert.equal(h.calls.attempts.length, 1);
  assert.equal(h.calls.attempts[0]!.chargeId, 'cu1');
  assert.equal(h.calls.attempts[0]!.operation, 'mock.collection');
  assert.equal(h.calls.attempts[0]!.outcome, 'error');
  // The error line is in the log, with the ids and the provider body.
  const line = h.logs.find((l) => l.msg === 'checkout initiation rejected by provider');
  assert.ok(line, 'expected a checkout initiation rejected by provider log line');
  assert.equal(line!.level, 'error');
  assert.equal(line!.fields?.chargeId, 'chg_test1');
  assert.equal(line!.fields?.intentId, 'pi_test1');
  assert.equal(line!.fields?.merchantId, MERCHANT_ID);
  assert.match(String(line!.fields?.message), /Yebeck said no/);
  assert.equal((line!.fields?.yebeckBody as { message?: string })?.message, 'Yebeck said no');
  // The phone is masked in the log, never in full.
  assert.equal(line!.fields?.phone, '024****456');
});
