/**
 * MojoPay adapter (owner order, 2026-10-19) — the second rail beside
 * BluPay, mirroring tests/blupay.test.ts in shape and discipline.
 *
 * Contracts pinned here:
 *   - OAuth client-credentials token is fetched once and cached
 *     until 60s before expiry; a short-lived token re-mints.
 *   - Provider codes resolve against the LIVE
 *     /v1/metadata/mobile_providers list (our TELECEL is their
 *     VODAFONE); the documented mapping is the fallback when the
 *     list cannot be fetched.
 *   - Collections are direct MoMo pushes only, keyed by OUR
 *     PRIMEMARKETPAY merchant_reference; the response's
 *     merchant_settlement_amount becomes providerFeeDeductionMinor
 *     (in fee_mode 'on_top': MojoPay's on-top fee — the pinned gross
 *     minus the grossed-down submission that settles in full; in
 *     'absorb': the real deduction from the amount).
 *   - Collections submit a grossed-down amount
 *     (mojoOnTopSubmitMinor) so the payer's total — submission plus
 *     MojoPay's 1.8% on-top fee — equals the charge's pinned gross.
 *   - A payout answering 'processing' is NOT a success.
 *   - Webhooks are signed doorbells: MojoPay-Signature
 *     HMAC-SHA256(t.body) ±300s when a secret is configured, and
 *     parseCallback asserts no status — settlement is by re-query.
 *   - MojoPayValidation: verified / no_account / unavailable
 *     (fail-open), exactly the BluPay checker's outcomes.
 *   - MojoPayCashout: ok / failed / pending (accepted-but-unsettled,
 *     NEVER auto-resent), exactly BluPayChainCashout's outcomes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  MojoPayProviderV1,
  MojoPayCashout,
  MojoPayValidation,
  mintMojoReference,
  type MojoPayCashoutConfig,
} from '@primemarketpay/provider-mojopay';
import {
  minorFromDecimalString,
  mojoOnTopFeeMinor,
  mojoOnTopSubmitMinor,
  networkForMsisdn,
  resolveProviderCode,
  settlementDeductionMinor,
  toCanonicalStatus,
  verifyMojoPaySignature,
} from '@primemarketpay/provider-mojopay/mapper.js';
import { money, type CollectionRequest, type PayoutRequest, type ProviderConfigRow, type ProviderContext } from '@primemarketpay/providers-contract';

const BASE = 'https://mojo.test/v1';
const WHSEC = 'test-webhook-signing-fixture';

interface CapturedCall { url: string; method: string; headers: Record<string, string>; body: string }

type RouteHandler = (call: CapturedCall) => { status: number; body: unknown };

function stubMojo(routes: Partial<Record<string, RouteHandler>>) {
  const calls: CapturedCall[] = [];
  const defaults: Record<string, RouteHandler> = {
    token: () => ({ status: 200, body: { access_token: 'tok_1', token_type: 'Bearer', expires_in: 1200 } }),
    providers: () => ({ status: 200, body: { data: [{ code: 'MTN' }, { code: 'VODAFONE' }, { code: 'AIRTELTIGO' }] } }),
    collection: () => ({
      status: 201,
      body: {
        id: 'CL_TEST1', status: 'processing', amount: '10.00', currency: 'GHS',
        fee_amount: '0.15', fee_mode: 'on_top', amount_payable: '10.15', merchant_settlement_amount: '10.00',
      },
    }),
    verify: () => ({ status: 200, body: { id: 'CL_TEST1', status: 'succeeded', amount: '10.00' } }),
    payout: () => ({ status: 201, body: { id: 'PO_TEST1', status: 'processing', fee_amount: '0.00', amount_debited: '10.00' } }),
    payoutStatus: () => ({ status: 200, body: { id: 'PO_TEST1', status: 'succeeded', fee_amount: '0.00', amount_debited: '10.00' } }),
    balance: () => ({ status: 200, body: { collection_wallet: '1.00', collection_wallet_actual: '11.00', collection_wallet_held: '10.00', payout_wallet: '0.90' } }),
    msisdn: () => ({ status: 200, body: { status: 'verified', profile: { first_name: 'Kwame', last_name: 'Mensah' } } }),
  };
  const fetchImpl = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const call: CapturedCall = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body ?? '' };
    calls.push(call);
    const route =
      url.endsWith('/oauth/token') ? 'token'
      : url.includes('/metadata/mobile_providers') ? 'providers'
      : url.endsWith('/collections') ? 'collection'
      : url.includes('/transactions/verify/') ? 'verify'
      : url.endsWith('/payouts') && call.method === 'POST' ? 'payout'
      : url.includes('/payouts/') ? 'payoutStatus'
      : url.endsWith('/balance') ? 'balance'
      : url.endsWith('/verifications/msisdn') ? 'msisdn'
      : 'unknown';
    const handler = routes[route] ?? defaults[route];
    if (!handler) throw new Error(`no stub route for ${url}`);
    const { status, body } = handler(call);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

function makeProvider(routes: Partial<Record<string, RouteHandler>> = {}, credentials: Record<string, string> = {}) {
  const stub = stubMojo(routes);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = stub.fetchImpl as typeof fetch;
  const cfg: ProviderConfigRow = {
    providerKey: 'mojopay',
    adapterVersion: 'v1',
    mode: 'live',
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: BASE,
    credentials: { clientId: 'test-client-id', clientSecret: 'test-client-fixture', ...credentials },
  };
  const provider = new MojoPayProviderV1(cfg);
  globalThis.fetch = prevFetch;
  return { provider, calls: stub.calls };
}

function makeCtx(): ProviderContext {
  return { correlationId: 'test-correlation', recordAttempt: () => {}, log: () => {} };
}

function collectionReq(overrides: Partial<CollectionRequest> = {}): CollectionRequest {
  return {
    chargeId: 'chg_mojo_1',
    reference: 'order-1001',
    amount: money(1000n),
    method: 'mobile_money',
    network: 'MTN',
    customer: { msisdn: '233244123456', email: 'ama@example.com' },
    description: 'Test payment',
    callbackUrl: 'https://example.test/provider/mojopay/callback',
    idempotencyKey: 'idem-mojo-1',
    ...overrides,
  };
}

function payoutReq(overrides: Partial<PayoutRequest> = {}): PayoutRequest {
  return {
    payoutId: 'po_mojo_1',
    reference: 'po_mojo_1',
    amount: money(1000n),
    destination: { kind: 'mobile_money', msisdn: '233244123456', network: 'MTN', accountName: 'Ama Serwaa' },
    narration: 'Test payout',
    idempotencyKey: 'payout:po_mojo_1',
    ...overrides,
  };
}

const jsonBody = (call: CapturedCall) => JSON.parse(call.body) as Record<string, unknown>;

/* ------------------------------------------------------------------ *
 * Mapper
 * ------------------------------------------------------------------ */

test('mapper: network mapping resolves against the live provider list', () => {
  const live = ['MTN', 'VODAFONE', 'AIRTELTIGO'];
  assert.equal(resolveProviderCode('MTN', live), 'MTN');
  assert.equal(resolveProviderCode('TELECEL', live), 'VODAFONE');
  assert.equal(resolveProviderCode('AIRTELTIGO', live), 'AIRTELTIGO');
  // The list is the authority: a code MojoPay no longer advertises is unsupported.
  assert.equal(resolveProviderCode('TELECEL', ['MTN', 'AIRTELTIGO']), null);
  // No list (metadata unreachable) → the documented mapping carries it.
  assert.equal(resolveProviderCode('TELECEL', null), 'VODAFONE');
  assert.equal(networkForMsisdn('233501234567'), 'TELECEL');
  assert.equal(networkForMsisdn('233271234567'), 'AIRTELTIGO');
  assert.equal(networkForMsisdn('233241234567'), 'MTN');
});

test('mapper: statuses — processing is never success, unknown stays unknown', () => {
  assert.equal(toCanonicalStatus('succeeded'), 'succeeded');
  assert.equal(toCanonicalStatus('processing'), 'processing');
  assert.equal(toCanonicalStatus('pending'), 'processing');
  assert.equal(toCanonicalStatus('failed'), 'failed');
  assert.equal(toCanonicalStatus('mysterious'), 'unknown');
  assert.equal(toCanonicalStatus(undefined), 'unknown');
});

test('mapper: decimal strings parse to exact minor units', () => {
  assert.equal(minorFromDecimalString('10.00'), 1000n);
  assert.equal(minorFromDecimalString('0.15'), 15n);
  assert.equal(minorFromDecimalString('10'), 1000n);
  assert.equal(minorFromDecimalString('10.5'), 1050n);
  assert.equal(minorFromDecimalString(0.9), 90n);
  assert.equal(minorFromDecimalString('abc'), null);
  assert.equal(minorFromDecimalString(undefined), null);
});

test('mapper: settlement deduction — on_top is zero, absorb is the real figure', () => {
  assert.equal(settlementDeductionMinor({ merchant_settlement_amount: '10.00', fee_mode: 'on_top' }, 1000n), 0n);
  assert.equal(settlementDeductionMinor({ merchant_settlement_amount: '9.85', fee_mode: 'absorb' }, 1000n), 15n);
  assert.equal(settlementDeductionMinor({}, 1000n), null);
  assert.equal(settlementDeductionMinor({ merchant_settlement_amount: '10.50' }, 1000n), null, 'a settlement above the amount is not a deduction');
});

test('mapper: MojoPay on-top fee — 1.8% of the submission, floored (live-observed figures)', () => {
  assert.equal(mojoOnTopFeeMinor(1000n), 18n, '₵10.00 → ₵0.18 (live API confirmation, 2026-10-23)');
  assert.equal(mojoOnTopFeeMinor(5100n), 91n, '₵51.00 → ₵0.91 (captured live webhook)');
  assert.equal(mojoOnTopFeeMinor(5780n), 104n, '₵57.80 → ₵1.04');
  assert.equal(mojoOnTopFeeMinor(30600n), 550n, '₵306.00 → ₵5.50 (the ₵311.50 prompt)');
});

test('mapper: grossed-down submission lands the payer total exactly on the pinned gross', () => {
  // The ₵300 charge: pin ₵309.00; submit ₵303.54; MojoPay adds ₵5.46; payer pays ₵309.00.
  assert.equal(mojoOnTopSubmitMinor(30900n), 30354n);
  assert.equal(30354n + mojoOnTopFeeMinor(30354n), 30900n);
  // ₵100 charge: pin ₵103.00; submit ₵101.18 — the platform keeps
  // ₵1.18 of the ₵3.00 pin after MojoPay's ₵1.82.
  assert.equal(mojoOnTopSubmitMinor(10300n), 10118n);
  // ₵10 charge: pin ₵10.30; submit ₵10.12.
  assert.equal(mojoOnTopSubmitMinor(1030n), 1012n);
  // ₵1 charge: pin ₵1.03; submit ₵1.02.
  assert.equal(mojoOnTopSubmitMinor(103n), 102n);
  // The ₵10.00 fixture charge: submit ₵9.83.
  assert.equal(mojoOnTopSubmitMinor(1000n), 983n);
  // A gross the fee steps over (₵5.08): no exact submission exists — take the
  // largest that never overcharges the payer (they pay ₵5.07, 1p under the pin).
  assert.equal(mojoOnTopSubmitMinor(508n), 499n);
  assert.equal(499n + mojoOnTopFeeMinor(499n), 507n);
});

/* ------------------------------------------------------------------ *
 * Token handling
 * ------------------------------------------------------------------ */

test('token: fetched once and cached across calls (metadata list cached too)', async () => {
  const { provider, calls } = makeProvider();
  await provider.initiateCollection(collectionReq(), makeCtx());
  await provider.initiateCollection(collectionReq({ chargeId: 'chg_mojo_2', idempotencyKey: 'idem-mojo-2' }), makeCtx());
  assert.equal(calls.filter((c) => c.url.endsWith('/oauth/token')).length, 1, 'one token mint for two collections');
  assert.equal(calls.filter((c) => c.url.includes('/metadata/mobile_providers')).length, 1, 'provider list fetched once');
  const collectionCalls = calls.filter((c) => c.url.endsWith('/collections'));
  assert.equal(collectionCalls[0]?.headers['authorization'], 'Bearer tok_1');
});

test('token: a token expiring inside the refresh margin is never trusted from cache', async () => {
  const { provider, calls } = makeProvider({
    token: () => ({ status: 200, body: { access_token: 'tok_short', token_type: 'Bearer', expires_in: 30 } }),
  });
  await provider.initiateCollection(collectionReq(), makeCtx());
  await provider.initiateCollection(collectionReq({ chargeId: 'chg_mojo_2', idempotencyKey: 'idem-mojo-2' }), makeCtx());
  const mints = calls.filter((c) => c.url.endsWith('/oauth/token')).length;
  assert.ok(mints > 1, `expires_in 30 < 60s margin → the token is re-minted rather than cached (saw ${mints} mints)`);
});

/* ------------------------------------------------------------------ *
 * Collections
 * ------------------------------------------------------------------ */

test('collection: direct MoMo push body, our reference is the key, grossed-down submission, on-top fee recorded', async () => {
  const { provider, calls } = makeProvider({
    // MojoPay's real on_top answer to the grossed-down submission below:
    // we submit ₵9.83, the payer is charged ₵10.00 (the pinned gross),
    // and ₵9.83 settles to us in full.
    collection: () => ({
      status: 201,
      body: { id: 'CL_TEST1', status: 'processing', amount: '9.83', fee_amount: '0.17', fee_mode: 'on_top', amount_payable: '10.00', merchant_settlement_amount: '9.83' },
    }),
  });
  const res = await provider.initiateCollection(collectionReq(), makeCtx());
  assert.ok(res.ok);
  if (!res.ok) return;

  const call = calls.find((c) => c.url.endsWith('/collections'));
  assert.ok(call);
  const body = jsonBody(call!);
  assert.equal(body.mobile, '233244123456');
  assert.equal(body.provider, 'MTN');
  assert.equal(body.amount, '9.83', "grossed down: submission + MojoPay's 1.8% on-top fee = the ₵10.00 pinned gross the payer is charged");
  assert.equal(body.currency, 'GHS');
  assert.equal(body.merchant_reference, mintMojoReference('chg_mojo_1|idem-mojo-1'));
  assert.match(String(body.merchant_reference), /^PRIMEMARKETPAY[A-Z0-9]{12}$/);
  assert.match(call!.headers['idempotency-key'] ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'a fresh Idempotency-Key UUID rides the money POST');

  assert.equal(res.value.providerRef, body.merchant_reference, 'the persisted ref is OUR merchant_reference — status + webhooks resolve by it');
  assert.equal(res.value.status, 'requires_action', 'an accepted prompt is not a settled payment');
  assert.equal(res.value.nextAction.type, 'await_prompt');
  assert.equal(res.value.providerFeeDeductionMinor, 17n, "fee_mode on_top: the recorded deduction is MojoPay's on-top fee — pinned gross minus the settlement that reaches us");
});

test('collection: Gabi carries GABI-prefixed references; everyone else keeps PRIMEMARKETPAY', async () => {
  // Owner order 2026-10-21: the transaction reference sent to MojoPay
  // for Gabi is "GABI…", not the platform's "PRIMEMARKETPAY…". The signal is
  // the resolved payeeName ('Gabi'); the deterministic suffix — the
  // dedupe anchor — is identical either way.
  const { provider, calls } = makeProvider();
  const res = await provider.initiateCollection(collectionReq({ payeeName: 'Gabi' }), makeCtx());
  assert.ok(res.ok);
  if (!res.ok) return;
  const body = jsonBody(calls.find((c) => c.url.endsWith('/collections'))!);
  assert.equal(body.merchant_reference, mintMojoReference('chg_mojo_1|idem-mojo-1', 'GABI'));
  assert.match(String(body.merchant_reference), /^GABI[A-Z0-9]{12}$/);
  assert.equal(mintMojoReference('chg_mojo_1|idem-mojo-1', 'GABI').slice(4), mintMojoReference('chg_mojo_1|idem-mojo-1').slice(14), 'same seed, same suffix — only the prefix differs');
  assert.equal(res.value.providerRef, body.merchant_reference);
});

test('collection: TELECEL is sent as VODAFONE; absorb mode records the real deduction', async () => {
  const { provider, calls } = makeProvider({
    collection: () => ({
      status: 201,
      body: { id: 'CL_TEST2', status: 'processing', amount: '10.00', fee_amount: '0.15', fee_mode: 'absorb', amount_payable: '10.00', merchant_settlement_amount: '9.85' },
    }),
  });
  const res = await provider.initiateCollection(collectionReq({ network: 'TELECEL', customer: { msisdn: '233501234567' } }), makeCtx());
  assert.ok(res.ok);
  if (!res.ok) return;
  const body = jsonBody(calls.find((c) => c.url.endsWith('/collections'))!);
  assert.equal(body.provider, 'VODAFONE');
  assert.equal(res.value.providerFeeDeductionMinor, 15n, 'absorb: amount − merchant_settlement_amount is the deduction reporting must net');
});

test('collection: a 400 validation rejection maps to VALIDATION_REJECTED; insufficient maps to INSUFFICIENT_FUNDS', async () => {
  const bad = makeProvider({
    collection: () => ({ status: 400, body: { error: { code: 'validation_error', message: 'mobile is invalid', request_id: 'req_1' } } }),
  });
  const r1 = await bad.provider.initiateCollection(collectionReq(), makeCtx());
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.error.code, 'VALIDATION_REJECTED');

  const broke = makeProvider({
    collection: () => ({ status: 400, body: { error: { code: 'insufficient_funds', message: 'Insufficient balance' } } }),
  });
  const r2 = await broke.provider.initiateCollection(collectionReq(), makeCtx());
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error.code, 'INSUFFICIENT_FUNDS');
});

test('collection status: verify by merchant_reference; 404 is unknown, never failed', async () => {
  const { provider } = makeProvider();
  const ok = await provider.queryCollectionStatus('PRIMEMARKETPAYABCDEFGH', makeCtx());
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.equal(ok.value.status, 'succeeded');
    assert.equal(ok.value.providerTransactionId, 'CL_TEST1');
    assert.equal(ok.value.amount, undefined, 'status amounts are never trusted for settlement');
  }

  const missing = makeProvider({ verify: () => ({ status: 404, body: { error: { message: 'transaction not found' } } }) });
  const r = await missing.provider.queryCollectionStatus('PRIMEMARKETPAYABCDEFGH', makeCtx());
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.value.status, 'unknown');
});

/* ------------------------------------------------------------------ *
 * Payouts
 * ------------------------------------------------------------------ */

test('payout: processing is NOT success, and the stated fee rides the ack', async () => {
  const { provider, calls } = makeProvider();
  const res = await provider.initiatePayout(payoutReq(), makeCtx());
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.value.status, 'processing');
  assert.equal(res.value.providerFeeMinor, 0n, 'MojoPay stated fee_amount ₵0.00 — the figure proven live');
  assert.equal(res.value.providerRef, mintMojoReference('po_mojo_1|payout:po_mojo_1'));

  const body = jsonBody(calls.find((c) => c.url.endsWith('/payouts'))!);
  assert.equal(body.type, 'mobile_money');
  assert.equal(body.amount, '10.00');
  assert.equal(body.provider, 'MTN');

  const status = await provider.queryPayoutStatus(res.value.providerRef, makeCtx());
  assert.ok(status.ok);
  if (status.ok) {
    assert.equal(status.value.status, 'succeeded');
    assert.equal(status.value.providerTransactionId, 'PO_TEST1');
  }
});

test('payout: an empty payout wallet maps to INSUFFICIENT_FUNDS', async () => {
  const { provider } = makeProvider({
    payout: () => ({ status: 400, body: { error: { code: 'insufficient_balance', message: 'Insufficient balance in payout wallet' } } }),
  });
  const res = await provider.initiatePayout(payoutReq(), makeCtx());
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, 'INSUFFICIENT_FUNDS');
});

test('balance: the payout wallet is the headline float', async () => {
  const { provider } = makeProvider();
  const bal = await provider.getGatewayBalance();
  assert.ok(bal);
  assert.equal(bal?.availableBalanceMajor, 0.9);
  assert.equal(bal?.accountType, 'payout wallet');
  assert.equal(await provider.getAvailableBalance('GHS'), 0.9);
  assert.equal(await provider.getAvailableBalance('NGN'), null);
});

/* ------------------------------------------------------------------ *
 * Callbacks — signed doorbells only
 * ------------------------------------------------------------------ */

function signedRaw(body: string, secret: string, atSeconds: number) {
  const v1 = createHmac('sha256', secret).update(`${atSeconds}.${body}`).digest('hex');
  return {
    body,
    headers: { 'mojopay-signature': `t=${atSeconds},v1=${v1}` },
    receivedAt: new Date(atSeconds * 1000).toISOString(),
  };
}

test('webhook signature: HMAC-SHA256 over "t.body", ±300s', () => {
  const body = '{"id":"EVT_1","type":"collection.succeeded"}';
  const now = Math.floor(Date.now() / 1000);
  const t = now - 10;
  const v1 = createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex');
  assert.equal(verifyMojoPaySignature(WHSEC, body, `t=${t},v1=${v1}`, now), true);
  assert.equal(verifyMojoPaySignature(WHSEC, `${body} `, `t=${t},v1=${v1}`, now), false, 'a tampered body fails');
  const stale = now - 301;
  const staleV1 = createHmac('sha256', WHSEC).update(`${stale}.${body}`).digest('hex');
  assert.equal(verifyMojoPaySignature(WHSEC, body, `t=${stale},v1=${staleV1}`, now), false, 'outside the tolerance fails');
  assert.equal(verifyMojoPaySignature(WHSEC, body, 'garbage', now), false);
});

test('verifyCallback: signed when a secret is configured; doorbell-shaped when not', async () => {
  const body = JSON.stringify({ id: 'EVT_9', type: 'collection.succeeded', data: { id: 'CL_9', merchant_reference: 'PRIMEMARKETPAYXXXXXXXXXX', status: 'succeeded' } });
  const now = Math.floor(Date.now() / 1000);

  const signed = makeProvider({}, { webhookSecret: WHSEC }).provider;
  const good = signed.verifyCallback(signedRaw(body, WHSEC, now));
  assert.deepEqual(good, { ok: true, method: 'hmac' });
  const bad = signed.verifyCallback(signedRaw(body, 'the-wrong-secret', now));
  assert.equal(bad.ok, false);

  const unsigned = makeProvider().provider;
  assert.deepEqual(unsigned.verifyCallback({ body, headers: {}, receivedAt: new Date().toISOString() }), { ok: true, method: 'none' });
  assert.equal(unsigned.verifyCallback({ body: 'not json', headers: {}, receivedAt: new Date().toISOString() }).ok, false);
});

test('parseCallback: the REAL live envelope — resource nested under data.object', async () => {
  // Verbatim production payload (raw_callbacks, 2026-10-21): MojoPay
  // nests the collection under data.object. The parser originally read
  // data.merchant_reference, found nothing, and every real callback
  // died in the worker ("carried no merchant_reference to resolve") —
  // Mojo deposits then settled only via polling, late or never while
  // the worker slept. This fixture keeps that from regressing.
  const { provider } = makeProvider();
  const body = '{"id":"EVT_ZAUWRISOIK0668B1TLOSPY6N","type":"collection.succeeded","api_version":"2026-04-15","created":"2026-10-21T16:00:19+00:00","data":{"object":{"id":"CL_AD74BCCF91","object":"collection","status":"succeeded","currency":"GHS","amount":"51.00","fee_amount":"0.91","fee_mode":"on_top","amount_payable":"51.91","merchant_settlement_amount":"51.00","merchant_reference":"PRIMEMARKETPAY13YLDZW0CQVY","payment_rail":"mobile_money","mobile":"233592200910","provider":"MTN"}}}';
  const parsed = provider.parseCallback({ body, headers: {}, receivedAt: new Date().toISOString() });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.value.providerRef, 'PRIMEMARKETPAY13YLDZW0CQVY');
  assert.equal(parsed.value.kind, 'collection');
  assert.equal(parsed.value.status, 'unknown', 'still a doorbell — settlement is by re-query');
  assert.equal(parsed.value.requiresStatusQuery, true);
});

test('parseCallback: asserts NO status — a doorbell that only routes the re-query', async () => {
  const { provider } = makeProvider();
  const body = JSON.stringify({ id: 'EVT_9', type: 'collection.succeeded', data: { id: 'CL_9', merchant_reference: 'PRIMEMARKETPAYXXXXXXXXXX', status: 'succeeded', amount: '999.00' } });
  const parsed = provider.parseCallback({ body, headers: {}, receivedAt: new Date().toISOString() });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.value.providerRef, 'PRIMEMARKETPAYXXXXXXXXXX');
  assert.equal(parsed.value.status, 'unknown', 'the payload status is never trusted — settlement is by status re-query');
  assert.equal(parsed.value.amount, undefined);
  assert.equal(parsed.value.requiresStatusQuery, true);
  assert.equal(parsed.value.kind, 'collection');

  const payoutBody = JSON.stringify({ id: 'EVT_10', type: 'payout.failed', data: { id: 'PO_9', merchant_reference: 'PRIMEMARKETPAYYYYYYYYYYY', status: 'failed' } });
  const payoutParsed = provider.parseCallback({ body: payoutBody, headers: {}, receivedAt: new Date().toISOString() });
  assert.ok(payoutParsed.ok);
  if (payoutParsed.ok) assert.equal(payoutParsed.value.kind, 'payout');
});

/* ------------------------------------------------------------------ *
 * Validation — the pre-prompt account check
 * ------------------------------------------------------------------ */

function stubClientFetch(handler: (url: string, body: Record<string, unknown>) => { status: number; body: unknown }) {
  return (async (url: string, init?: { method?: string; body?: string }) => {
    if (url.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'tok_c', expires_in: 1200 }), { status: 200 });
    }
    const parsed = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const { status, body } = handler(url, parsed);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

test('validation: verified returns the holder name; 404 is no_account; trouble fails open', async () => {
  const cfg = { clientId: 'test-client-id', clientSecret: 'test-client-fixture' };

  const verified = new MojoPayValidation({
    ...cfg,
    fetchImpl: stubClientFetch(() => ({ status: 200, body: { status: 'verified', profile: { first_name: 'Kwame', last_name: 'Mensah' } } })),
  });
  assert.deepEqual(await verified.validateAccountHolder('MTN', '0244123456'), { ok: true, name: 'Kwame Mensah' });

  const missing = new MojoPayValidation({
    ...cfg,
    fetchImpl: stubClientFetch(() => ({ status: 404, body: { error: { code: 'not_found', message: 'MSISDN not found' } } })),
  });
  const miss = await missing.validateAccountHolder('MTN', '233244123456');
  assert.equal(miss.ok, false);
  if (!miss.ok) assert.equal(miss.reason, 'no_account');

  const down = new MojoPayValidation({
    ...cfg,
    fetchImpl: stubClientFetch(() => ({ status: 500, body: { error: { message: 'boom' } } })),
  });
  const degraded = await down.validateAccountHolder('MTN', '233244123456');
  assert.equal(degraded.ok, false);
  if (!degraded.ok) assert.equal(degraded.reason, 'unavailable', 'a gateway hiccup is unavailable — the gate fails open, never strikes');
});

/* ------------------------------------------------------------------ *
 * Cashout — refund sends with BluPayChainCashout's outcome contract
 * ------------------------------------------------------------------ */

function cashoutCfg(handler: (url: string, body: Record<string, unknown>) => { status: number; body: unknown }, extra: Partial<MojoPayCashoutConfig> = {}): MojoPayCashoutConfig {
  return {
    clientId: 'test-client-id',
    clientSecret: 'test-client-fixture',
    fetchImpl: stubClientFetch(handler),
    pollAttempts: 3,
    pollIntervalMs: 0,
    ...extra,
  };
}

test('cashout: an immediately-succeeded payout returns ok with MojoPay’s PO ref', async () => {
  const cashout = new MojoPayCashout(cashoutCfg((url) =>
    url.endsWith('/payouts')
      ? { status: 201, body: { id: 'PO_REFUND1', status: 'succeeded', fee_amount: '0.00' } }
      : { status: 200, body: {} },
  ));
  const r = await cashout.sendRefund({ amountMinor: 30_000n, msisdn: '233540884587', recipientName: 'Senyo Fiagbadu', description: 'Refund' });
  assert.deepEqual(r, { ok: true, providerRef: 'PO_REFUND1' });
});

test('cashout: processing then succeeded on the poll returns ok; failed is definitive', async () => {
  let polls = 0;
  const cashout = new MojoPayCashout(cashoutCfg((url) => {
    if (url.endsWith('/payouts')) return { status: 201, body: { id: 'PO_REFUND2', status: 'processing' } };
    polls += 1;
    return { status: 200, body: { id: 'PO_REFUND2', status: polls < 2 ? 'processing' : 'succeeded' } };
  }));
  const r = await cashout.sendRefund({ amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' });
  assert.deepEqual(r, { ok: true, providerRef: 'PO_REFUND2' });

  const failing = new MojoPayCashout(cashoutCfg((url) =>
    url.endsWith('/payouts')
      ? { status: 201, body: { id: 'PO_REFUND3', status: 'processing' } }
      : { status: 200, body: { id: 'PO_REFUND3', status: 'failed' } },
  ));
  const f = await failing.sendRefund({ amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' });
  assert.equal(f.ok, false);
  if (!f.ok) assert.equal(f.pending, false);
});

test('cashout: accepted-but-unsettled is pending — and a lost request is pending too, never resent', async () => {
  const stuck = new MojoPayCashout(cashoutCfg((url) =>
    url.endsWith('/payouts')
      ? { status: 201, body: { id: 'PO_REFUND4', status: 'processing' } }
      : { status: 200, body: { id: 'PO_REFUND4', status: 'processing' } },
  ));
  const r = await stuck.sendRefund({ amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.pending, true, 'unsettled after the poll window stays approved for a human — never blindly re-sent');

  const lost = new MojoPayCashout({
    clientId: 'test-client-id',
    clientSecret: 'test-client-fixture',
    fetchImpl: (async (url: string) => {
      if (url.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok_c', expires_in: 1200 }), { status: 200 });
      throw new Error('socket hang up');
    }) as typeof fetch,
    pollAttempts: 1,
    pollIntervalMs: 0,
  });
  const l = await lost.sendRefund({ amountMinor: 1000n, msisdn: '233244123456', recipientName: 'Ama', description: 'Refund' });
  assert.equal(l.ok, false);
  if (!l.ok) assert.equal(l.pending, true, 'a request whose outcome is unknown is pending — it may have reached MojoPay');
});
