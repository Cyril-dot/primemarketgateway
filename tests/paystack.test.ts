/**
 * Paystack gateway option (owner order, 2026-12-25): direct MoMo
 * push, card/bank hosted checkout, webhook signature, native
 * refund, transfer payouts, admin payout readiness gate.
 * All Paystack HTTP is mocked — no real keys, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';

import { PaystackProviderV1, PaystackClient } from '@primemarketpay/provider-paystack';
import { money, type ProviderContext } from '@primemarketpay/providers-contract';
import { CallbackWorker, PayoutDispatcher } from '@primemarketpay/worker';
import { handleAuthRoutes, executeCreateIntent, ensurePaystackProvider, makePaystackRefundSender, type BuiltProviders } from '@primemarketpay/api';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';

const SECRET = 'sk_test_mocksecretkey1234';
const ctx: ProviderContext = {
  correlationId: 'test',
  log: () => {},
  recordAttempt: () => {},
};

interface MockCall { url: string; method: string; body: Record<string, unknown> | null; auth: string | null }

function mockFetch(handler: (call: MockCall) => { status?: number; json: unknown }) {
  const calls: MockCall[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const call: MockCall = {
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
      auth: (init?.headers as Record<string, string>)?.authorization ?? null,
    };
    calls.push(call);
    const out = handler(call);
    return new Response(JSON.stringify(out.json), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function provider(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return new PaystackProviderV1({
    providerKey: 'paystack',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: 'https://api.paystack.co',
    credentials: { secretKey: SECRET, publicKey: 'pk_test_mock', fetchImpl, ...extra } as never,
  });
}

const collection = (over: Record<string, unknown> = {}) => ({
  chargeId: 'chg_1',
  reference: 'order_123',
  amount: money(10300n),
  method: 'mobile_money' as const,
  network: 'MTN' as const,
  customer: { msisdn: '233551234987', email: 'ama@gmail.com' },
  description: 'Payment',
  callbackUrl: 'https://api.example.com/provider/paystack/callback',
  idempotencyKey: 'idem-1',
  ...over,
});

/* ---------------- collections ---------------- */

test('direct MoMo push: POST /charge, local phone, lowercase provider, pay_offline → await_prompt', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'Charge attempted', data: { reference: 'order-123', status: 'pay_offline', display_text: 'Please complete authorisation process on your phone' } },
  }));
  const ack = await provider(fetchImpl).initiateCollection(collection(), ctx);
  assert.equal(ack.ok, true);
  if (!ack.ok) return;
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/charge$/);
  assert.equal(calls[0].auth, `Bearer ${SECRET}`);
  assert.deepEqual(calls[0].body?.mobile_money, { phone: '0551234987', provider: 'mtn' });
  assert.equal(calls[0].body?.amount, 10300);
  assert.equal(calls[0].body?.currency, 'GHS');
  assert.equal(calls[0].body?.reference, 'order-123', 'underscore sanitised to Paystack charset');
  assert.equal(ack.value.status, 'requires_action');
  assert.equal(ack.value.nextAction.type, 'await_prompt');
  assert.equal(ack.value.providerRef, 'order-123');
});

test('MoMo provider codes: Telecel vod, AirtelTigo atl', async () => {
  for (const [network, code] of [['TELECEL', 'vod'], ['AIRTELTIGO', 'atl']] as const) {
    const { calls, fetchImpl } = mockFetch(() => ({
      json: { status: true, message: 'ok', data: { reference: 'r1', status: 'pay_offline' } },
    }));
    await provider(fetchImpl).initiateCollection(collection({ network }), ctx);
    assert.equal((calls[0].body?.mobile_money as Record<string, unknown>).provider, code);
  }
});

test('send_otp is handled defensively and validateOtp submits to /charge/submit_otp', async () => {
  const { calls, fetchImpl } = mockFetch((call) =>
    call.url.endsWith('/charge/submit_otp')
      ? { json: { status: true, message: 'ok', data: { reference: 'order-123', status: 'pay_offline' } } }
      : { json: { status: true, message: 'ok', data: { reference: 'order-123', status: 'send_otp', display_text: 'Enter OTP' } } });
  const p = provider(fetchImpl);
  const ack = await p.initiateCollection(collection(), ctx);
  assert.equal(ack.ok && ack.value.nextAction.type, 'submit_otp');
  const otp = await p.validateOtp('order-123', '123456', ctx);
  assert.equal(otp.ok, true);
  assert.deepEqual(calls[1].body, { otp: '123456', reference: 'order-123' });
});

test('charge action statuses map to checkout steps; wrong OTP surfaces verbatim', async () => {
  for (const [ps, type, input] of [['send_phone','submit_otp','phone'],['send_birthday','submit_otp','birthday'],['pending','none',undefined]] as const) {
    const m = mockFetch(() => ({ json: { status: true, message: 'ok', data: { reference: 'r', status: ps, display_text: 'hint' } } }));
    const ack = await provider(m.fetchImpl).initiateCollection(collection(), ctx);
    assert.equal(ack.ok && ack.value.nextAction.type, type, ps);
    if (ack.ok && ack.value.nextAction.type === 'submit_otp') assert.equal(ack.value.nextAction.input, input);
  }
  const ou = mockFetch(() => ({ json: { status: true, message: 'ok', data: { reference: 'r', status: 'open_url', url: 'https://paystack.example/act' } } }));
  const ack2 = await provider(ou.fetchImpl).initiateCollection(collection(), ctx);
  assert.deepEqual(ack2.ok && ack2.value.nextAction, { type: 'redirect', url: 'https://paystack.example/act' });
  const wrong = mockFetch(() => ({ status: 400, json: { status: false, message: 'Invalid OTP' } }));
  const bad = await provider(wrong.fetchImpl).validateOtp('r', '000000', ctx);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.message, 'Invalid OTP');
  const again = mockFetch(() => ({ json: { status: true, message: 'ok', data: { reference: 'r', status: 'send_otp', display_text: 'again' } } }));
  const re = await provider(again.fetchImpl).validateOtp('r', '123456', ctx);
  assert.equal(re.ok && re.value.nextAction.type, 'submit_otp');
});

test('card hosted checkout: initialize pinned to card channel, redirect next action', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'Authorization URL created', data: { authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: 'order-123' } },
  }));
  const ack = await provider(fetchImpl).initiateCollection(
    collection({ method: 'card', network: undefined, returnUrl: 'https://shop.example.com/return' }), ctx);
  assert.equal(ack.ok, true);
  if (!ack.ok) return;
  assert.match(calls[0].url, /\/transaction\/initialize$/);
  assert.deepEqual(calls[0].body?.channels, ['card']);
  assert.equal(calls[0].body?.callback_url, 'https://shop.example.com/return');
  assert.deepEqual(ack.value.nextAction, { type: 'redirect', url: 'https://checkout.paystack.com/abc' });
});

test('bank hosted checkout: bank_transfer channel, never Nigeria-only bank', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/xyz', reference: 'order-123' } },
  }));
  const ack = await provider(fetchImpl).initiateCollection(
    collection({ method: 'bank_transfer', network: undefined }), ctx);
  assert.equal(ack.ok, true);
  assert.deepEqual(calls[0].body?.channels, ['bank_transfer']);
});

test('provider refusal surfaces Paystack message verbatim', async () => {
  const { fetchImpl } = mockFetch(() => ({
    status: 400,
    json: { status: false, message: 'Invalid amount sent' },
  }));
  const ack = await provider(fetchImpl).initiateCollection(collection(), ctx);
  assert.equal(ack.ok, false);
  if (ack.ok) return;
  assert.equal(ack.error.message, 'Invalid amount sent');
});

test('verify: success maps with amount + fee; failed/abandoned map honestly; unknown ref is unknown, not failed', async () => {
  const okMock = mockFetch(() => ({
    json: { status: true, message: 'Verification successful', data: { id: 99, status: 'success', reference: 'order-123', amount: 10300, fees: 195, channel: 'mobile_money', currency: 'GHS' } },
  }));
  const ok = await provider(okMock.fetchImpl).queryCollectionStatus('order-123', ctx);
  assert.equal(ok.ok && ok.value.status, 'succeeded');
  assert.equal(ok.ok && ok.value.amount?.amount, 10300n);
  assert.equal(ok.ok && ok.value.providerFeeMinor, 195n);

  for (const [ps, canonical] of [['failed', 'failed'], ['abandoned', 'expired'], ['ongoing', 'processing'], ['reversed', 'reversed']] as const) {
    const m = mockFetch(() => ({ json: { status: true, message: 'ok', data: { status: ps, reference: 'r', amount: 100 } } }));
    const r = await provider(m.fetchImpl).queryCollectionStatus('r', ctx);
    assert.equal(r.ok && r.value.status, canonical, ps);
  }
  const nf = mockFetch(() => ({ status: 404, json: { status: false, message: 'Transaction not found' } }));
  const missing = await provider(nf.fetchImpl).queryCollectionStatus('nope', ctx);
  assert.equal(missing.ok && missing.value.status, 'unknown');
});

/* ---------------- webhooks ---------------- */

test('webhook signature: legacy HMAC-SHA512 valid passes, invalid fails', () => {
  const p = provider(mockFetch(() => ({ json: {} })).fetchImpl);
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'order-123', amount: 10300, status: 'success' } });
  const sig = createHmac('sha512', SECRET).update(body).digest('hex');
  assert.equal(p.verifyCallback({ body, headers: { 'x-paystack-signature': sig }, receivedAt: new Date().toISOString() }).ok, true);
  assert.equal(p.verifyCallback({ body, headers: { 'x-paystack-signature': 'deadbeef' }, receivedAt: new Date().toISOString() }).ok, false);
  assert.equal(p.verifyCallback({ body, headers: {}, receivedAt: new Date().toISOString() }).ok, false);
});

test('webhook signature: new whsec_ timestamp form verifies and stale is rejected', () => {
  const p = provider(mockFetch(() => ({ json: {} })).fetchImpl, { webhookSecret: 'whsec_mocksigningsecret' });
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'r', amount: 100 } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha512', 'whsec_mocksigningsecret').update(`${t}.${body}`).digest('hex');
  const header = `t=${t},v1=whk_abc:${sig}`;
  assert.equal(p.verifyCallback({ body, headers: { 'paystack-signature': header }, receivedAt: new Date().toISOString() }).ok, true);
  const stale = t - 1000;
  const staleSig = createHmac('sha512', 'whsec_mocksigningsecret').update(`${stale}.${body}`).digest('hex');
  assert.equal(p.verifyCallback({ body, headers: { 'paystack-signature': `t=${stale},v1=whk_abc:${staleSig}` }, receivedAt: new Date().toISOString() }).ok, false);
});

test('parseCallback: charge.success is a doorbell; transfer/refund/unknown kinds branch', () => {
  const p = provider(mockFetch(() => ({ json: {} })).fetchImpl);
  const at = new Date().toISOString();
  const charge = p.parseCallback({ body: JSON.stringify({ event: 'charge.success', data: { reference: 'r1', amount: 500, channel: 'card' } }), headers: {}, receivedAt: at });
  assert.equal(charge.ok && charge.value.kind, 'collection');
  assert.equal(charge.ok && charge.value.requiresStatusQuery, true);
  const transfer = p.parseCallback({ body: JSON.stringify({ event: 'transfer.success', data: { reference: 'pm-payout-1', amount: 500, status: 'success' } }), headers: {}, receivedAt: at });
  assert.equal(transfer.ok && transfer.value.kind, 'payout');
  const refund = p.parseCallback({ body: JSON.stringify({ event: 'refund.processed', data: { amount: 500, status: 'processed', transaction: { reference: 'r1' } } }), headers: {}, receivedAt: at });
  assert.equal(refund.ok && refund.value.kind, 'refund');
  assert.equal(refund.ok && refund.value.providerRef, 'r1');
  const other = p.parseCallback({ body: JSON.stringify({ event: 'subscription.create', data: {} }), headers: {}, receivedAt: at });
  assert.equal(other.ok && other.value.kind, 'unknown');
});

test('duplicate charge.success webhook credits exactly once', async () => {
  const { fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'ok', data: { id: 7, status: 'success', reference: 'order-123', amount: 10300, fees: 195, currency: 'GHS' } },
  }));
  const p = provider(fetchImpl);
  const charge = {
    id: 'charge-uuid', publicId: 'chg_1', intentId: 'intent-uuid', intentPublicId: 'pi_1',
    merchantId: 'merchant-uuid', mode: 'live', status: 'processing',
    amountMinor: 10300n, primemarketpayFeeMinorPinned: 300n, currency: 'GHS',
    reference: 'order_123', nextAction: null,
  };
  const written = new Set<string>();
  let credits = 0;
  const payments = {
    recordRawCallback: async () => 'raw-1',
    markCallbackProcessed: async () => {},
    findChargeByProviderRef: async () => charge,
    updateChargeStatus: async (_id: string, status: string) => {
      const changed = charge.status !== status;
      charge.status = status;
      return { changed };
    },
    getFeeOverride: async () => null,
    recordAttempt: async () => {},
    openReviewItem: async () => {},
    updateIntentNextAction: async () => {},
  };
  const ledger = {
    writeEntry: async (entry: { idempotencyKey: string }) => {
      if (written.has(entry.idempotencyKey)) return { written: false };
      written.add(entry.idempotencyKey);
      credits += 1;
      return { written: true };
    },
  };
  const worker = new CallbackWorker({
    queue: {} as never,
    payments: payments as never,
    ledger: ledger as never,
    providers: new Map([['paystack', p]]),
    mode: 'live',
    feeConfig: { primemarketpayBps: 0, gatewayBps: 0, reserveBps: 0 },
    log: () => {},
  });
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'order-123', amount: 10300, status: 'success' } });
  const sig = createHmac('sha512', SECRET).update(body).digest('hex');
  const job = {
    id: 'job-1',
    payload: { providerKey: 'paystack', body, headers: { 'x-paystack-signature': sig }, receivedAt: new Date().toISOString() },
  } as never;
  const first = await worker.processOne(job);
  const second = await worker.processOne(job);
  assert.equal(first.kind, 'processed');
  assert.equal(second.kind, 'processed');
  assert.equal(credits, 1, 'ledger credited once across duplicate deliveries');
});

/* ---------------- payouts ---------------- */

test('payout: recipient (uppercase bank_code) then transfer with deterministic reference + GHS', async () => {
  const { calls, fetchImpl } = mockFetch((call) =>
    call.url.endsWith('/transferrecipient')
      ? { json: { status: true, message: 'ok', data: { recipient_code: 'RCP_abc' } } }
      : { json: { status: true, message: 'Transfer has been queued', data: { transfer_code: 'TRF_abc', reference: 'po-1234567890abcdef', amount: 5000, status: 'pending' } } });
  const ack = await provider(fetchImpl).initiatePayout({
    payoutId: 'po_1', reference: 'po_1234567890abcdef', amount: money(5000n),
    destination: { kind: 'mobile_money', msisdn: '233551234987', network: 'MTN', accountName: 'Ama Serwaa' },
    narration: 'Payout', idempotencyKey: 'po_1',
  }, ctx);
  assert.equal(ack.ok, true);
  assert.deepEqual(calls[0].body, {
    type: 'mobile_money', name: 'Ama Serwaa', account_number: '0551234987', bank_code: 'MTN', currency: 'GHS',
  });
  assert.equal(calls[1].body?.source, 'balance');
  assert.equal(calls[1].body?.currency, 'GHS');
  assert.equal(calls[1].body?.recipient, 'RCP_abc');
  assert.equal(ack.ok && ack.value.status, 'processing');
});

test('payout OTP status is processing with transfer_code, never failed', async () => {
  const { fetchImpl } = mockFetch((call) =>
    call.url.endsWith('/transferrecipient')
      ? { json: { status: true, message: 'ok', data: { recipient_code: 'RCP_abc' } } }
      : { json: { status: true, message: 'Transfer requires OTP to continue', data: { transfer_code: 'TRF_otp', status: 'otp' } } });
  const ack = await provider(fetchImpl).initiatePayout({
    payoutId: 'po_2', reference: 'po_1234567890abcdef', amount: money(5000n),
    destination: { kind: 'bank', accountNumber: '1234567890', bankCode: '230100', accountName: 'Ama Serwaa' },
    narration: 'Payout', idempotencyKey: 'po_2',
  }, ctx);
  assert.equal(ack.ok && ack.value.status, 'processing');
  assert.equal(ack.ok && (ack.value.raw as Record<string, unknown>).otp_required, true);
  assert.equal(ack.ok && (ack.value.raw as Record<string, unknown>).transfer_code, 'TRF_otp');
});

test('payout duplicate reference queries the original instead of paying twice', async () => {
  let transfers = 0;
  const { fetchImpl } = mockFetch((call) => {
    if (call.url.endsWith('/transferrecipient')) return { json: { status: true, message: 'ok', data: { recipient_code: 'RCP_abc' } } };
    if (call.url.includes('/transfer/verify/')) return { json: { status: true, message: 'ok', data: { reference: 'po-1234567890abcdef', status: 'success', amount: 5000, transfer_code: 'TRF_abc' } } };
    transfers += 1;
    return { status: 409, json: { status: false, message: 'Duplicate transfer reference' } };
  });
  const ack = await provider(fetchImpl).initiatePayout({
    payoutId: 'po_3', reference: 'po_1234567890abcdef', amount: money(5000n),
    destination: { kind: 'mobile_money', msisdn: '233551234987', network: 'MTN', accountName: 'Ama' },
    narration: 'Payout', idempotencyKey: 'po_3',
  }, ctx);
  assert.equal(transfers, 1, 'one transfer POST only');
  assert.equal(ack.ok && ack.value.status, 'succeeded');
});

test('dispatcher holds Paystack payout when payouts toggle is off — no reroute, nothing recorded', async () => {
  let attempts = 0;
  const dispatcher = new PayoutDispatcher({
    payouts: { recordDispatchAttemptFailed: async () => { attempts += 1; } } as never,
    ledger: {} as never,
    providers: new Map(),
    mode: 'all',
    defaultProviderKey: 'paystack',
    paystackPayoutsEnabled: async () => false,
    log: () => {},
  });
  const outcome = await dispatcher.dispatchOne({
    id: 'p1', publicId: 'po_1', merchantId: 'm1', mode: 'live',
    amountMinor: 5000n, netMinor: 5000n, currency: 'GHS', source: 'payout_account',
    status: 'approved', providerRef: null,
    destination: { kind: 'mobile_money', accountNumber: '233551234987', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: 'paystack', providerFeeMinor: null, dispatchAttempts: 0,
  } as never);
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'paystack_payouts_disabled' });
  assert.equal(attempts, 0);
});

/* ---------------- refund + balance ---------------- */

test('native refund posts original transaction + amount; duplicate is ok, never resent', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'Refund has been queued for processing', data: { id: 42, status: 'pending' } },
  }));
  const sender = makePaystackRefundSender(async () => new PaystackClient({ secretKey: SECRET, fetchImpl }));
  const out = await sender.sendRefund({
    amountMinor: 10000n, msisdn: '233551234987', recipientName: 'Customer',
    description: 'Refund', reference: 'PRIMEMARKETPAYABC', providerRef: 'order-123', providerKey: 'paystack',
  });
  assert.equal(out.ok, true);
  assert.match(calls[0].url, /\/refund$/);
  assert.equal(calls[0].body?.transaction, 'order-123');
  assert.equal(calls[0].body?.amount, 10000);
  assert.equal(calls[0].body?.currency, 'GHS');
});

test('test connection: balance call returns Paystack message verbatim on refusal', async () => {
  const { fetchImpl } = mockFetch(() => ({ status: 401, json: { status: false, message: 'Invalid key' } }));
  const client = new PaystackClient({ secretKey: 'sk_test_bad', fetchImpl });
  const res = await client.getBalances();
  assert.equal(res.ok, false);
  assert.equal(res.message, 'Invalid key');
});

/* ---------------- registration + routing ---------------- */

test('ensurePaystackProvider: no keys → not registered; env keys + token → registered test mode', async () => {
  const built: BuiltProviders = { providers: new Map(), defaultProviderKey: 'mock', summary: [] };
  const none = await ensurePaystackProvider(built, { env: {} });
  assert.equal(none.registered, false);
  assert.equal(built.providers.has('paystack'), false);
  const noToken = await ensurePaystackProvider(built, { env: { PAYSTACK_SECRET_KEY: SECRET } });
  assert.equal(noToken.registered, false, 'fail closed without callback token');
  const ok = await ensurePaystackProvider(built, {
    env: { PAYSTACK_SECRET_KEY: SECRET, PAYSTACK_CALLBACK_TOKEN: 'tok' },
  });
  assert.equal(ok.registered, true);
  assert.equal(ok.mode, 'test');
  assert.equal(built.providers.get('paystack')?.capabilities.directMomoPrompt, true);
});

test('card intent with no card gateway selected refuses plainly, no substitution', async () => {
  const sql = async (strings: TemplateStringsArray) => {
    const q = strings.join(' ');
    if (q.includes('payments_enabled')) return [{ payments_enabled: true, gateway_message: null }];
    if (q.includes('card_gateway')) return [{ card_gateway: null, bank_gateway: null }];
    return [];
  };
  const cfg = {
    providers: new Map([['mock', { key: 'mock' }]]),
    defaultProviderKey: 'mock',
    callbackBaseUrl: 'http://localhost:3001',
    sql,
    identity: {
      claimIdempotencyKey: async () => ({ outcome: 'claimed' }),
      releaseIdempotencyKey: async () => {},
      completeIdempotencyKey: async () => {},
    },
    payments: {},
  } as never;
  const out = await executeCreateIntent(cfg,
    { merchantId: 'm1', merchantPublicId: 'mch_1', mode: 'test', apiKeyId: 'k1' } as never,
    JSON.stringify({ amount: 10000, currency: 'GHS', reference: 'r1', method: 'card', customer: { email: 'a@b.com' } }),
    'idem-card-1', () => {});
  assert.equal(out.status, 503);
  assert.match(JSON.stringify(out.payload), /Paystack is not configured/);
});

test('card intent with Paystack selected but no keys refuses — mock never substituted', async () => {
  const saved = process.env.PAYSTACK_SECRET_KEY;
  delete process.env.PAYSTACK_SECRET_KEY;
  try {
    const sql = async (strings: TemplateStringsArray) => {
      const q = strings.join(' ');
      if (q.includes('payments_enabled')) return [{ payments_enabled: true, gateway_message: null }];
      if (q.includes('card_gateway')) return [{ card_gateway: 'paystack', bank_gateway: null }];
      return [];
    };
    const cfg = {
      providers: new Map([['mock', { key: 'mock' }]]),
      defaultProviderKey: 'mock',
      callbackBaseUrl: 'http://localhost:3001',
      sql,
      identity: {
        claimIdempotencyKey: async () => ({ outcome: 'claimed' }),
        releaseIdempotencyKey: async () => {},
        completeIdempotencyKey: async () => {},
      },
      payments: {},
    } as never;
    const out = await executeCreateIntent(cfg,
      { merchantId: 'm1', merchantPublicId: 'mch_1', mode: 'test', apiKeyId: 'k1' } as never,
      JSON.stringify({ amount: 10000, currency: 'GHS', reference: 'r2', method: 'card', customer: { email: 'a@b.com' } }),
      'idem-card-2', () => {});
    assert.equal(out.status, 503);
    assert.match(JSON.stringify(out.payload), /Paystack is not configured/);
  } finally {
    if (saved !== undefined) process.env.PAYSTACK_SECRET_KEY = saved;
  }
});

/* ---------------- admin payout readiness gate ---------------- */

const ADMIN_TOKEN = 'admin-token-paystack-test';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MERCHANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function adminPayoutHarness(opts: {
  readyMinor?: bigint;
  pendingMinor?: bigint;
  payableMinor?: bigint;
  paystackBalanceMinor?: number;
  payoutsEnabled?: boolean;
}) {
  const state = {
    ready: opts.readyMinor ?? 0n,
    pending: opts.pendingMinor ?? 0n,
    payable: opts.payableMinor ?? 0n,
    inserts: 0,
    dispatches: [] as Array<Record<string, unknown>>,
    rows: new Map<string, { status: string; providerRef: string | null }>(),
  };
  // Mock Paystack API for GET /balance.
  const paystackServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      status: true, message: 'Balances retrieved',
      data: [{ currency: 'GHS', balance: opts.paystackBalanceMinor ?? 1_000_000 }],
    }));
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('FROM merchants WHERE public_id')) {
      return [{ id: MERCHANT_ID, public_id: 'mch_test', legal_name: 'Test Shop', trading_name: 'Test Shop', status: 'active' }];
    }
    if (q.includes('account_balances')) {
      const code = String(values[1]);
      const balance = code === 'merchant_payout' ? state.ready
        : code === 'merchant_payable' ? state.payable : 0n;
      return [{ balance: balance.toString() }];
    }
    if (q.includes('FROM payouts') && q.includes('reserved')) return [{ reserved: '0' }];
    if (q.includes('FROM charges')) return [{ pending: state.pending.toString() }];
    if (q.includes('paystack_settings')) {
      // readRow: no stored keys (env supplies them), toggles as set.
      return [{
        secret_key_encrypted: null, secret_key_last_four: null, secret_key_key_id: null,
        public_key_encrypted: null, public_key_last_four: null, public_key_key_id: null,
        webhook_secret_encrypted: null, webhook_secret_last_four: null, webhook_secret_key_id: null,
        callback_token_encrypted: null, callback_token_last_four: null, callback_token_key_id: null,
        momo_enabled: true, card_enabled: true, bank_enabled: true,
        payouts_enabled: opts.payoutsEnabled ?? true, updated_at: null,
      }];
    }
    if (q.includes('INSERT INTO payouts')) {
      state.inserts += 1;
      state.rows.set(String(values[0]), { status: 'approved', providerRef: null });
      return [];
    }
    if (q.includes('FROM payouts WHERE id =')) {
      const row = state.rows.get(String(values[0]));
      return row ? [{ status: row.status, provider_ref: row.providerRef, failure_reason: null }] : [];
    }
    return [];
  };
  const sessions = {
    async resolve(hash: string) {
      if (hash !== hashToken(ADMIN_TOKEN)) return null;
      return { kind: 'admin', userId: ADMIN_ID, merchantId: null, role: 'owner' };
    },
    async touch() {},
  };
  const deps = {
    admin: {} as never,
    sessions: sessions as never,
    identity: {} as never,
    sql,
    secure: false,
    providers: new Map([['paystack', { key: 'paystack', capabilities: { payouts: true } }]]),
    dispatchPayoutNow: (async (payout: Record<string, unknown>) => {
      state.dispatches.push(payout);
      const row = state.rows.get(String(payout.id));
      if (row) { row.status = 'paid'; row.providerRef = 'po-transfer-ref'; }
      // Debit once: ready balance drops by the dispatched amount.
      state.ready -= payout.amountMinor as bigint;
    }) as never,
    log: () => {},
  } as unknown as Parameters<typeof handleAuthRoutes>[3];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleAuthRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  return { server, paystackServer, state };
}

async function withAdminPayout(
  opts: Parameters<typeof adminPayoutHarness>[0],
  fn: (base: string, h: ReturnType<typeof adminPayoutHarness>) => Promise<void>,
) {
  const h = adminPayoutHarness(opts);
  await new Promise<void>((r) => h.paystackServer.listen(0, r));
  const psPort = (h.paystackServer.address() as AddressInfo).port;
  const saved = {
    key: process.env.PAYSTACK_SECRET_KEY,
    base: process.env.PAYSTACK_BASE_URL,
  };
  process.env.PAYSTACK_SECRET_KEY = SECRET;
  process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${psPort}`;
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    if (saved.key === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = saved.key;
    if (saved.base === undefined) delete process.env.PAYSTACK_BASE_URL; else process.env.PAYSTACK_BASE_URL = saved.base;
    await new Promise<void>((r) => h.server.close(() => r()));
    await new Promise<void>((r) => h.paystackServer.close(() => r()));
  }
}

const ADMIN_HEADERS = {
  'content-type': 'application/json',
  cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}`,
};

test('admin payout blocked when money is only pending — plain reason, nothing sent', async () => {
  await withAdminPayout({ readyMinor: 0n, pendingMinor: 50000n }, async (base, h) => {
    const res = await fetch(`${base}/v1/admin/payouts/paystack`, {
      method: 'POST', headers: ADMIN_HEADERS,
      body: JSON.stringify({
        merchant_id: 'mch_test', amount_minor: 10000, destination_kind: 'mobile_money',
        account: '0551234987', account_name: 'Ama Serwaa', network: 'MTN',
      }),
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 400);
    assert.equal((body.error as Record<string, unknown>).code, 'funds_not_ready');
    assert.match(String((body.error as Record<string, unknown>).message), /pending settlement/);
    assert.equal(h.state.inserts, 0);
    assert.equal(h.state.dispatches.length, 0);
  });
});

test('admin payout allowed when ready — created awaiting authorization, nothing dispatched', async () => {
  await withAdminPayout({ readyMinor: 50000n, pendingMinor: 20000n }, async (base, h) => {
    const ready = await fetch(`${base}/v1/admin/payouts/readiness?merchant_id=mch_test`, { headers: ADMIN_HEADERS });
    const readiness = await ready.json() as Record<string, unknown>;
    assert.equal(readiness.ready_minor, 50000);
    assert.equal(readiness.pending_minor, 20000);
    assert.equal(readiness.open, true);

    const res = await fetch(`${base}/v1/admin/payouts/paystack`, {
      method: 'POST', headers: ADMIN_HEADERS,
      body: JSON.stringify({
        merchant_id: 'mch_test', amount_minor: 30000, destination_kind: 'mobile_money',
        account: '0551234987', account_name: 'Ama Serwaa', network: 'MTN',
      }),
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.provider, 'paystack');
    assert.equal(body.status, 'awaiting_authorization');
    assert.equal(h.state.inserts, 1);
    assert.equal(h.state.dispatches.length, 0, 'admin authorize sends it, creation does not');
  });
});

test('admin payout blocked when Paystack balance cannot cover it', async () => {
  await withAdminPayout({ readyMinor: 50000n, paystackBalanceMinor: 1000 }, async (base, h) => {
    const res = await fetch(`${base}/v1/admin/payouts/paystack`, {
      method: 'POST', headers: ADMIN_HEADERS,
      body: JSON.stringify({
        merchant_id: 'mch_test', amount_minor: 30000, destination_kind: 'bank',
        account: '1234567890', account_name: 'Ama Serwaa', bank_code: '230100',
      }),
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 400);
    assert.equal((body.error as Record<string, unknown>).code, 'insufficient_paystack_balance');
    assert.equal(h.state.inserts, 0);
  });
});

test('admin payout blocked when payouts toggle off — no substitution', async () => {
  await withAdminPayout({ readyMinor: 50000n, payoutsEnabled: false }, async (base, h) => {
    const res = await fetch(`${base}/v1/admin/payouts/paystack`, {
      method: 'POST', headers: ADMIN_HEADERS,
      body: JSON.stringify({
        merchant_id: 'mch_test', amount_minor: 10000, destination_kind: 'mobile_money',
        account: '0551234987', account_name: 'Ama Serwaa', network: 'MTN',
      }),
    });
    const body = await res.json() as Record<string, unknown>;
    assert.equal(res.status, 503);
    assert.equal((body.error as Record<string, unknown>).code, 'gateway_disabled');
    assert.equal(h.state.inserts, 0);
  });
});

/* ---------------- sample-mail pool (live fix 2026-12-26) ---------------- */

const POOL = ['omegasite313@gmail.com', 'royalgolld@gmail.com', 'gabrieltuguu@gmail.com', 'megasupport3@gmail.com'];
const okCharge = () => ({ json: { status: true, message: 'ok', data: { reference: 'r', status: 'pay_offline' } } });

test('email-less MoMo charge uses live sample pool, never example/test/localhost', async () => {
  const { calls, fetchImpl } = mockFetch(okCharge);
  await provider(fetchImpl).initiateCollection(collection({ customer: { msisdn: '233551234987' } }), ctx);
  assert.ok(POOL.includes(String(calls[0].body?.email)), `pool email, got ${calls[0].body?.email}`);
});

test('sample email stable per phone across attempts, never rotated per reference', async () => {
  // Live 2026-12-27: same number charged under a different pool
  // email every retry -> Paystack fraud hotlist, no prompt.
  const seen = new Set<string>();
  for (let i = 0; i < 40; i++) {
    const { calls, fetchImpl } = mockFetch(okCharge);
    await provider(fetchImpl).initiateCollection(
      collection({ reference: `order_${i}`, customer: { msisdn: '233551234987' } }), ctx);
    seen.add(String(calls[0].body?.email));
  }
  assert.equal(seen.size, 1, `one number, one email, saw ${[...seen].join(',')}`);
  // Local and +233 forms of the same number agree.
  const a = mockFetch(okCharge);
  await provider(a.fetchImpl).initiateCollection(collection({ customer: { msisdn: '0551234987' } }), ctx);
  assert.equal(a.calls[0].body?.email, [...seen][0]);
  // Charge payload matches Paystack Ghana docs exactly.
  assert.equal(a.calls[0].body?.currency, 'GHS');
  assert.equal(typeof a.calls[0].body?.amount, 'number');
  assert.deepEqual(a.calls[0].body?.mobile_money, { phone: '0551234987', provider: 'mtn' });
});

test('unprocessed_transaction refusal gives plain customer message, provider code kept', async () => {
  const { fetchImpl } = mockFetch(() => ({
    status: 400,
    json: {
      status: false, message: 'Charge attempted', type: 'api_error', code: 'unprocessed_transaction',
      data: { reference: 'r', status: 'failed', message: 'Unable to process transaction' },
    },
  }));
  const result = await provider(fetchImpl).initiateCollection(
    collection({ customer: { msisdn: '233551234987' } }), ctx);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error.message, /No money was taken/);
    assert.doesNotMatch(result.error.message, /Charge attempted/);
    assert.equal(result.error.providerCode, 'unprocessed_transaction');
    assert.equal(result.error.httpStatus, 400);
  }
});

test('real customer email wins; sample-domain customer email falls back to pool', async () => {
  const a = mockFetch(okCharge);
  await provider(a.fetchImpl).initiateCollection(collection(), ctx);
  assert.equal(a.calls[0].body?.email, 'ama@gmail.com');
  const b = mockFetch(okCharge);
  await provider(b.fetchImpl).initiateCollection(
    collection({ customer: { msisdn: '233551234987', email: 'x@example.com' } }), ctx);
  assert.ok(POOL.includes(String(b.calls[0].body?.email)));
});

test('card initialize email-less also uses pool; env pool override respected', async () => {
  const { calls, fetchImpl } = mockFetch(() => ({
    json: { status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/a', reference: 'r' } },
  }));
  await provider(fetchImpl, { fallbackEmails: ['custom@gmail.com'] }).initiateCollection(
    collection({ method: 'card', network: undefined, customer: {} }), ctx);
  assert.equal(calls[0].body?.email, 'custom@gmail.com');
});
