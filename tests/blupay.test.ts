/**
 * BluPay adapter tests.
 *
 * The adapter talks to the two-proxy chain, not to BluPay directly, so
 * the suite stubs the global fetch (captured by the shared HttpClient
 * at construction time) and drives the REAL adapter code end to end:
 * request bodies, chain sealing headers and response mapping are all
 * asserted off what actually went over the wire.
 *
 * The behavioural expectations are the executed staging + production
 * evidence from 2026-10-14 (see packages/providers/blupay/v1/index.ts
 * header): the number decides the processor, identity anchors on
 * BluPay's BP reference, net-of-fee amounts never read back, callbacks
 * are signed doorbells that assert nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  BluPayProviderV1,
  mintPrimeMarketPayReference,
  toProcessor,
  type BluPayEnvelope,
} from '@primemarketpay/provider-blupay';
import { hmacSha512Hex } from '@primemarketpay/providers-shared';
import type {
  ProviderConfigRow,
  ProviderContext,
  CollectionRequest,
  PayoutRequest,
  RawCallback,
} from '@primemarketpay/providers-contract';

/* ------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------ */

const SEAL = 'test-seal';
const WEBHOOK_SECRET = 'test-webhook-secret';

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Handler = (call: CapturedCall) => { status?: number; body: unknown };

/**
 * Installs a fetch stub that routes by chain op suffix. Handlers
 * receive the captured call and return the BluPay body (or a raw body
 * for chain-level failures). Returns the calls + a restore function.
 */
function stubChain(handlers: Record<string, Handler>): { calls: CapturedCall[]; restore: () => void } {
  const calls: CapturedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    const call: CapturedCall = {
      url: String(url),
      headers: init?.headers ?? {},
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    const op = Object.keys(handlers).find((k) => call.url.endsWith(k));
    if (!op) throw new Error(`no stub handler for ${call.url}`);
    const out = handlers[op](call);
    const text = typeof out.body === 'string' ? out.body : JSON.stringify(out.body);
    return new Response(text, { status: out.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function makeProvider(credentials: Record<string, string> = { chainSeal: SEAL }): BluPayProviderV1 {
  const cfg: ProviderConfigRow = {
    providerKey: 'blupay',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: 'https://chain.test',
    credentials,
  };
  return new BluPayProviderV1(cfg);
}

function makeCtx(): ProviderContext {
  return {
    recordAttempt: () => {},
    log: () => {},
    correlationId: 'test-correlation',
  };
}

const PROCESSOR_OK = (processor = 'mtn'): Handler =>
  () => ({ body: { status: 'success', message: 'Request successful', data: { mobileNumber: '233244123456', processor } } });

const COLLECT_OK = (): { body: BluPayEnvelope } => ({
  body: {
    status: 'success',
    message: 'Request successful',
    data: { transactionStatus: 'pending', transactionReference: 'BP0TEST123', amount: 49.0, grossAmount: '50.00' },
  },
});

const BALANCE_OK = (): { body: BluPayEnvelope } => ({
  body: { status: 'success', message: 'Request successful', data: { balance: '9.90' } },
});

function collectionReq(amountMinor: bigint): CollectionRequest {
  return {
    chargeId: 'chg_test123',
    reference: 'merchant-ref-1',
    amount: { amount: amountMinor, currency: 'GHS' },
    method: 'mobile_money',
    network: 'MTN',
    customer: { msisdn: '0244123456', firstName: 'Ama', lastName: 'Serwaa', email: 'ama@example.com' },
    description: 'Test payment',
    callbackUrl: 'https://example.invalid/callback',
    idempotencyKey: 'idem-1',
  };
}

function payoutReq(): PayoutRequest {
  return {
    payoutId: 'po_test9',
    reference: 'merchant-po-1',
    amount: { amount: 1000n, currency: 'GHS' },
    destination: { kind: 'mobile_money', msisdn: '0244123456', network: 'MTN', accountName: 'Ama Serwaa' },
    narration: 'Withdrawal',
    idempotencyKey: 'idem-po-1',
  };
}

/* ------------------------------------------------------------------ *
 * References + processors
 * ------------------------------------------------------------------ */

test('PRIMEMARKETPAY references are deterministic per seed and differ across seeds', () => {
  // Determinism is a safety property: a re-submitted charge re-derives
  // the same clientTransactionRef + idempotency key, and BluPay's own
  // idempotency stops the second debit.
  assert.match(mintPrimeMarketPayReference('chg_1|idem-1'), /^PRIMEMARKETPAY[A-Z0-9]{12}$/);
  assert.equal(mintPrimeMarketPayReference('chg_1|idem-1'), mintPrimeMarketPayReference('chg_1|idem-1'));
  assert.notEqual(mintPrimeMarketPayReference('chg_1|idem-1'), mintPrimeMarketPayReference('chg_2|idem-1'));
});

test('canonical networks map to BluPay processors', () => {
  assert.equal(toProcessor('MTN'), 'mtn');
  assert.equal(toProcessor('TELECEL'), 'telecel');
  assert.equal(toProcessor('AIRTELTIGO'), 'airtel');
});

/* ------------------------------------------------------------------ *
 * Signing — the chain wire format
 * ------------------------------------------------------------------ */

test('the wire signature is computed over the exact body that was sent', async () => {
  const { calls, restore } = stubChain({ '/blupay/processor': PROCESSOR_OK(), '/blupay/collect': COLLECT_OK });
  try {
    const provider = makeProvider();
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(result.ok);

    const collect = calls.find((c) => c.url.endsWith('/blupay/collect'))!;
    const ts = collect.headers['x-chain-ts'];
    const sig = collect.headers['x-chain-sig'];
    assert.ok(ts && sig);
    const expected = createHmac('sha256', SEAL).update(`${ts}.${collect.body}`).digest('hex');
    assert.equal(sig, expected);
  } finally {
    restore();
  }
});

test('a missing chain seal fails closed with AUTH_ERROR and sends nothing', async () => {
  const { calls, restore } = stubChain({});
  try {
    const provider = makeProvider({ chainSeal: '' });
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'AUTH_ERROR');
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ *
 * Collections
 * ------------------------------------------------------------------ */

test('collection asks the number its telco first, then collects with the BP reference as providerRef', async () => {
  const { calls, restore } = stubChain({ '/blupay/processor': PROCESSOR_OK(), '/blupay/collect': COLLECT_OK });
  try {
    const provider = makeProvider();
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(result.ok);
    assert.equal(result.value.providerRef, 'BP0TEST123');
    assert.equal(result.value.status, 'requires_action');
    assert.equal(result.value.nextAction.type, 'await_prompt');

    // Order matters: the processor lookup precedes the money call.
    assert.ok(calls[0].url.endsWith('/blupay/processor'));
    assert.ok(calls[1].url.endsWith('/blupay/collect'));

    const body = JSON.parse(calls[1].body);
    assert.equal(body.amount, '50.00'); // major-unit string, canonical formatter
    assert.equal(body.processor, 'mtn');
    assert.equal(body.currency, 'GHS');
    assert.equal(body.customer.mobileNumber, '233244123456'); // normalised to 233…
    assert.equal(body.customer.name, 'Ama Serwaa');
    // Our reference rides as clientTransactionRef (the chain leg turns
    // it into the x-idempotency-key header on the BluPay call).
    assert.equal(body.clientTransactionRef, mintPrimeMarketPayReference('chg_test123|idem-1'));
  } finally {
    restore();
  }
});

test('payeeName is never forwarded to BluPay: the chain default applies', async () => {
  const { calls, restore } = stubChain({ '/blupay/processor': PROCESSOR_OK(), '/blupay/collect': COLLECT_OK });
  try {
    const provider = makeProvider();
    // BluPay rejects ANY non-default payee name with 403 "Access
    // denied: Unauthorized Merchant/Service" (proven live 2026-11-09:
    // "7up" and "KDBN" both 403, no payeeName works). So even when a
    // payeeName is given (the merchant's trade name), the collect
    // body omits it and the chain's platform-wide "PRIMEMARKETPAY PAY"
    // default applies on the customer's prompt.
    const named = await provider.initiateCollection({ ...collectionReq(5000n), payeeName: 'RoyalBet' }, makeCtx());
    assert.ok(named.ok);
    const namedBody = JSON.parse(calls.find((c) => c.url.endsWith('/blupay/collect'))!.body);
    assert.ok(!('payeeName' in namedBody));

    // Without one, the field is omitted entirely — same as above.
    const plain = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(plain.ok);
    const plainBody = JSON.parse(calls.filter((c) => c.url.endsWith('/blupay/collect'))[1]!.body);
    assert.ok(!('payeeName' in plainBody));
  } finally {
    restore();
  }
});

test('a collection with no customer email sends the per-customer system fallback (BluPay validates the field)', async () => {
  const { calls, restore } = stubChain({ '/blupay/processor': PROCESSOR_OK(), '/blupay/collect': COLLECT_OK });
  try {
    const provider = makeProvider();
    const req = collectionReq(5000n);
    const noEmail: CollectionRequest = { ...req, customer: { msisdn: req.customer.msisdn } };
    const result = await provider.initiateCollection(noEmail, makeCtx());
    assert.ok(result.ok);
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/blupay/collect'))!.body);
    assert.equal(body.customer.email, '233244123456@momo.primemarketpay.com');
  } finally {
    restore();
  }
});

test('the number wins over the declared network when they disagree', async () => {
  const { calls, restore } = stubChain({ '/blupay/processor': PROCESSOR_OK('telecel'), '/blupay/collect': COLLECT_OK });
  try {
    const provider = makeProvider();
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(result.ok);
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/blupay/collect'))!.body);
    assert.equal(body.processor, 'telecel'); // BluPay would reject 'mtn' for this number
  } finally {
    restore();
  }
});

test('a failed processor lookup falls back to the declared network instead of blocking the payment', async () => {
  const { calls, restore } = stubChain({
    '/blupay/processor': () => ({ status: 500, body: { message: 'boom', error: 'Internal Server Error', statusCode: 500 } }),
    '/blupay/collect': COLLECT_OK,
  });
  try {
    const provider = makeProvider();
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(result.ok);
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/blupay/collect'))!.body);
    assert.equal(body.processor, 'mtn');
  } finally {
    restore();
  }
});

test('collection rejections map to canonical errors (403 gate → AUTH_ERROR)', async () => {
  const { restore } = stubChain({
    '/blupay/processor': PROCESSOR_OK(),
    '/blupay/collect': () => ({
      status: 403,
      body: { message: 'Access denied: Unauthorized Merchant/Service, please contact support', error: 'Forbidden', statusCode: 403 },
    }),
  });
  try {
    const provider = makeProvider();
    const result = await provider.initiateCollection(collectionReq(5000n), makeCtx());
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'AUTH_ERROR');
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ *
 * Status queries
 * ------------------------------------------------------------------ */

test('status maps BluPay states and never reads the net-of-fee amount back', async () => {
  const cases: Array<{ payload: Record<string, unknown>; expected: string }> = [
    { payload: { transactionStatus: 'successful', amount: 0.98, grossAmount: '1.00' }, expected: 'succeeded' },
    { payload: { transactionStatus: 'pending' }, expected: 'processing' },
    { payload: { transactionStatus: 'failed' }, expected: 'failed' },
    { payload: { transactionStatus: 'something-new' }, expected: 'unknown' },
  ];
  for (const c of cases) {
    const { restore } = stubChain({
      '/blupay/status': () => ({ body: { status: 'success', message: 'Request successful', data: c.payload } }),
    });
    try {
      const provider = makeProvider();
      const result = await provider.queryCollectionStatus('BP0TEST123', makeCtx());
      assert.ok(result.ok);
      assert.equal(result.value.status, c.expected);
      assert.equal(result.value.amount, undefined);
      assert.equal(result.value.providerRef, 'BP0TEST123');
    } finally {
      restore();
    }
  }
});

test('a 404 status answer is unknown, not failed', async () => {
  const { restore } = stubChain({
    '/blupay/status': () => ({ status: 404, body: { message: 'Transaction not found', error: 'Not Found', statusCode: 404 } }),
  });
  try {
    const provider = makeProvider();
    const result = await provider.queryCollectionStatus('BP0MISSING', makeCtx());
    assert.ok(result.ok);
    assert.equal(result.value.status, 'unknown');
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ *
 * Payouts
 * ------------------------------------------------------------------ */

test('payout sends one customer and anchors on the returned transaction reference', async () => {
  const { calls, restore } = stubChain({
    '/blupay/processor': PROCESSOR_OK(),
    '/blupay/cashout': () => ({
      body: { status: 'success', message: 'Request successful', data: [{ transactionRef: 'BP0PAY1', status: 'pending' }] },
    }),
  });
  try {
    const provider = makeProvider();
    const result = await provider.initiatePayout(payoutReq(), makeCtx());
    assert.ok(result.ok);
    assert.equal(result.value.providerRef, 'BP0PAY1');
    assert.equal(result.value.status, 'processing');

    const body = JSON.parse(calls.find((c) => c.url.endsWith('/blupay/cashout'))!.body);
    assert.equal(body.currency, 'GHS');
    assert.equal(body.customers.length, 1);
    assert.equal(body.customers[0].amount, '10.00');
    assert.equal(body.customers[0].mobileNumber, '233244123456');
    assert.equal(body.customers[0].name, 'Ama Serwaa');
    assert.equal(body.customers[0].email, '233244123456@momo.primemarketpay.com');
    assert.equal(body.customers[0].clientTransactionRef, mintPrimeMarketPayReference('po_test9|idem-po-1'));
  } finally {
    restore();
  }
});

test('bank payout destinations are rejected in v1 without any chain call', async () => {
  const { calls, restore } = stubChain({});
  try {
    const provider = makeProvider();
    const req: PayoutRequest = {
      ...payoutReq(),
      destination: { kind: 'bank', accountNumber: '1234567890123', bankCode: '300304', accountName: 'Ama Serwaa' },
    };
    const result = await provider.initiatePayout(req, makeCtx());
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'VALIDATION_REJECTED');
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test('an under-funded payout wallet maps to INSUFFICIENT_FUNDS', async () => {
  const { restore } = stubChain({
    '/blupay/processor': PROCESSOR_OK(),
    '/blupay/cashout': () => ({ status: 400, body: { message: 'Insufficient Balance', error: 'Bad Request', statusCode: 400 } }),
  });
  try {
    const provider = makeProvider();
    const result = await provider.initiatePayout(payoutReq(), makeCtx());
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INSUFFICIENT_FUNDS');
  } finally {
    restore();
  }
});

/* ------------------------------------------------------------------ *
 * Callbacks — doorbells that assert nothing
 * ------------------------------------------------------------------ */

function callbackRaw(body: unknown, headers: Record<string, string> = {}): RawCallback {
  return {
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers,
    receivedAt: new Date().toISOString(),
  };
}

const WEBHOOK_PAYLOAD = {
  data: {
    status: 'successful',
    transactionStatus: 'successful',
    transactionReference: 'BP0TEST123',
    clientTransactionRef: mintPrimeMarketPayReference('chg_test123|idem-1'),
    amount: 0.98,
  },
};

test('without a webhook secret, a well-formed callback verifies as a doorbell and parses to unknown', () => {
  const provider = makeProvider();
  const raw = callbackRaw(WEBHOOK_PAYLOAD);
  assert.deepEqual(provider.verifyCallback(raw), { ok: true, method: 'none' });

  const parsed = provider.parseCallback(raw);
  assert.ok(parsed.ok);
  assert.equal(parsed.value.providerRef, 'BP0TEST123');
  // The payload claims "successful" and an amount — neither is trusted.
  assert.equal(parsed.value.status, 'unknown');
  assert.equal(parsed.value.amount, undefined);
  assert.equal(parsed.value.kind, 'unknown');
  assert.equal(parsed.value.requiresStatusQuery, true);
});

test('a callback with no BluPay reference is not a doorbell', () => {
  const provider = makeProvider();
  const raw = callbackRaw({ data: { status: 'successful' } });
  const verified = provider.verifyCallback(raw);
  assert.ok(!verified.ok);
  assert.ok(!provider.parseCallback(raw).ok);
});

test('with a webhook secret, callbacks are HMAC-SHA512 verified (and still assert nothing)', () => {
  const provider = makeProvider({ chainSeal: SEAL, webhookSecret: WEBHOOK_SECRET });
  const payloadJson = JSON.stringify(WEBHOOK_PAYLOAD);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha512=${hmacSha512Hex(WEBHOOK_SECRET, payloadJson)}`;

  const good = callbackRaw(payloadJson, { 'x-webhook-timestamp': ts, 'x-webhook-signature': sig });
  assert.deepEqual(provider.verifyCallback(good), { ok: true, method: 'hmac' });
  // Signature valid ≠ statement trusted: the parse is unchanged.
  const parsed = provider.parseCallback(good);
  assert.ok(parsed.ok);
  assert.equal(parsed.value.status, 'unknown');

  const tampered = callbackRaw(payloadJson, { 'x-webhook-timestamp': ts, 'x-webhook-signature': `sha512=${'0'.repeat(128)}` });
  assert.ok(!provider.verifyCallback(tampered).ok);

  const stale = callbackRaw(payloadJson, {
    'x-webhook-timestamp': String(Math.floor(Date.now() / 1000) - 3600),
    'x-webhook-signature': sig,
  });
  assert.ok(!provider.verifyCallback(stale).ok);

  const unsigned = callbackRaw(payloadJson, {});
  assert.ok(!provider.verifyCallback(unsigned).ok);
});

/* ------------------------------------------------------------------ *
 * Wallet + health
 * ------------------------------------------------------------------ */

test('the gateway balance is the payout float; other currencies are null', async () => {
  const { calls, restore } = stubChain({ '/blupay/balance': BALANCE_OK });
  try {
    const provider = makeProvider();
    assert.equal(await provider.getAvailableBalance('GHS'), 9.9);
    const full = await provider.getGatewayBalance();
    assert.equal(full?.availableBalanceMajor, 9.9);
    assert.equal(full?.currency, 'GHS');

    const before = calls.length;
    assert.equal(await provider.getAvailableBalance('NGN'), null);
    assert.equal(calls.length, before); // no chain call for a currency we cannot hold
  } finally {
    restore();
  }
});

test('health check is healthy when the balance answers', async () => {
  const { restore } = stubChain({ '/blupay/balance': BALANCE_OK });
  try {
    const provider = makeProvider();
    const health = await provider.healthCheck();
    assert.equal(health.state, 'healthy');
  } finally {
    restore();
  }
});
