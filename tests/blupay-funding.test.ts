/**
 * BluPay portal self-funding client (payout-wallet funding at the
 * merchant's payout-account move, owner order 2026-10-15).
 *
 * The endpoint facts are staging-proven (2026-10-14): funding is
 * a portal-JWT operation (the public API key gets a 401), the JWT
 * is UA-bound so login + funding share one fixed User-Agent, and
 * the DTO is merchantId + amount + processor + customer{} +
 * currency + clientTransactionRef (+ payeeName / category).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BluPayPortalFunding, processorForMsisdn } from '@primemarketpay/provider-blupay';

interface RecordedCall { url: string; init: any }

function stubFetch(handler: (url: string, init: any) => { status: number; body: unknown }) {
  const calls: RecordedCall[] = [];
  const impl = (async (url: string, init: any) => {
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return { status, text: async () => JSON.stringify(body) } as Response;
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const CFG = {
  email: 'merchant@example.com',
  password: 'portal-password',
  merchantCode: 'BLU000000003719',
  fundingMsisdn: '233536064739',
};

test('fundWallet logs in and posts the self-funding DTO with the portal JWT', async () => {
  const { calls, impl } = stubFetch((url) => {
    if (url.includes('/v1/auth/login/merchant')) {
      return { status: 200, body: { data: { token: 'jwt-123', user: {} } } };
    }
    if (url.includes('/transactions/merchant/self-funding')) {
      return { status: 200, body: { data: { transactionReference: 'BP0RFUND1', status: 'pending' } } };
    }
    throw new Error(`unexpected url ${url}`);
  });

  const client = new BluPayPortalFunding({ ...CFG, fetchImpl: impl });
  const r = await client.fundWallet(285_000n, 'PRIMEMARKETPAYFUNDABC123');

  assert.equal(r.ok, true);
  assert.equal(r.reference, 'BP0RFUND1');
  assert.equal(calls.length, 2);

  const loginBody = JSON.parse(calls[0].init.body);
  assert.equal(loginBody.email, CFG.email);
  assert.equal(loginBody.userType, 'merchant');
  assert.equal(loginBody.merchantCode, CFG.merchantCode);
  assert.equal(calls[0].init.headers.Authorization, undefined);

  const fundInit = calls[1].init;
  assert.equal(fundInit.headers.Authorization, 'Bearer jwt-123');
  assert.ok(fundInit.headers['x-idempotency-key']);
  // The JWT is UA-bound: login and funding must carry the SAME UA.
  assert.equal(fundInit.headers['User-Agent'], calls[0].init.headers['User-Agent']);

  const body = JSON.parse(fundInit.body);
  assert.equal(body.merchantId, 'BLU000000003719');
  assert.equal(body.amount, '2850.00');
  assert.equal(body.processor, 'mtn');
  assert.equal(body.customer.mobileNumber, '233536064739');
  assert.equal(body.currency, 'GHS');
  assert.equal(body.clientTransactionRef, 'PRIMEMARKETPAYFUNDABC123');
});

test('fundWallet stops at a failed login and never attempts the funding call', async () => {
  const { calls, impl } = stubFetch(() => ({ status: 401, body: { message: 'invalid credentials' } }));
  const client = new BluPayPortalFunding({ ...CFG, fetchImpl: impl });
  const r = await client.fundWallet(100_00n, 'PRIMEMARKETPAYFUNDX');
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /login failed/);
  assert.equal(calls.length, 1);
});

test('fundWallet surfaces a BluPay rejection without throwing', async () => {
  const { impl } = stubFetch((url) => {
    if (url.includes('/auth/login')) return { status: 200, body: { data: { token: 'jwt' } } };
    return { status: 400, body: { message: 'Insufficient funds on funding wallet' } };
  });
  const client = new BluPayPortalFunding({ ...CFG, fetchImpl: impl });
  const r = await client.fundWallet(100_00n, 'PRIMEMARKETPAYFUNDY');
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /Insufficient funds/);
});

test('processorForMsisdn maps Ghana prefixes to BluPay processors', () => {
  assert.equal(processorForMsisdn('233536064739'), 'mtn');
  assert.equal(processorForMsisdn('233244000000'), 'mtn');
  assert.equal(processorForMsisdn('233501234567'), 'telecel');
  assert.equal(processorForMsisdn('233201234567'), 'telecel');
  assert.equal(processorForMsisdn('233261234567'), 'airtel');
  assert.equal(processorForMsisdn('233571234567'), 'airtel');
});

test('isConfigured requires the full portal env set', () => {
  assert.equal(BluPayPortalFunding.isConfigured(CFG), true);
  assert.equal(BluPayPortalFunding.isConfigured({ ...CFG, password: '' }), false);
  assert.equal(BluPayPortalFunding.isConfigured({}), false);
});
