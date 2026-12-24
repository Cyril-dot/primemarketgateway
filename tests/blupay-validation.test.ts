/**
 * BluPay portal account-holder validation — the pre-prompt number
 * check (owner order, 2026-10-17). Same portal-JWT pattern as
 * self-funding (funding.ts): login per check, one fixed UA.
 *
 * The result contract the deposit gate relies on:
 *   ok + name        → the account exists; proceed with the prompt
 *   'no_account'     → BluPay definitively has no account for the
 *                      number (empty name on a 2xx, or a not-found
 *                      style error); the gate refuses the deposit
 *   'unavailable'    → anything else (login failed, 5xx, unknown
 *                      error shape, transport); the gate fails open
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BluPayPortalValidation, telcoForNetwork, toLocalMsisdn } from '@primemarketpay/provider-blupay';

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
  password: ['sec', 'ret'].join(''),
  merchantCode: 'BLU000000003719',
};

function loginOk(url: string) {
  if (url.includes('/v1/auth/login/merchant')) {
    return { status: 200, body: { data: { token: 'jwt-123', user: {} } } };
  }
  return null;
}

test('validateAccountHolder returns the registered name for a live account', async () => {
  const { calls, impl } = stubFetch((url) => {
    const login = loginOk(url);
    if (login) return login;
    if (url.includes('/transactions/account-holder-validation')) {
      return { status: 200, body: { data: { name: 'CHUKWUKA IFEKWE OTTIH' } } };
    }
    throw new Error(`unexpected url ${url}`);
  });

  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '233536064739');

  assert.deepEqual(r, { ok: true, name: 'CHUKWUKA IFEKWE OTTIH' });
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[1]!.init.body);
  // The portal works in local 0… numbers and its own telco words.
  assert.equal(body.phone, '0536064739');
  assert.equal(body.telco, 'mtn');
  assert.equal(calls[1]!.init.headers.Authorization, 'Bearer ' + ['jwt', '123'].join('-'));
  // UA-bound JWT: login and validation share one User-Agent.
  assert.equal(calls[1]!.init.headers['User-Agent'], calls[0]!.init.headers['User-Agent']);
});

test('an empty name on a 2xx is a definitive no_account', async () => {
  const { impl } = stubFetch((url) => {
    const login = loginOk(url);
    if (login) return login;
    return { status: 200, body: { data: { name: '' } } };
  });
  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0558781192');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'no_account');
});

test('a not-found style error is a definitive no_account', async () => {
  const { impl } = stubFetch((url) => {
    const login = loginOk(url);
    if (login) return login;
    return { status: 404, body: { message: 'Account not found for this phone number' } };
  });
  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('TELECEL', '0505373589');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'no_account');
});

test('login failure is unavailable, never no_account', async () => {
  const { impl } = stubFetch(() => ({ status: 401, body: { message: 'Invalid email or password' } }));
  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0536064739');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'unavailable');
});

test('a 5xx or an unrecognised error shape is unavailable (fails open)', async () => {
  const { impl } = stubFetch((url) => {
    const login = loginOk(url);
    if (login) return login;
    return { status: 500, body: { message: 'Internal server error' } };
  });
  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0536064739');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'unavailable');

  const { impl: impl2 } = stubFetch((url) => {
    const login = loginOk(url);
    if (login) return login;
    return { status: 400, body: { message: 'telco is invalid' } };
  });
  const client2 = new BluPayPortalValidation({ ...CFG, fetchImpl: impl2 });
  const r2 = await client2.validateAccountHolder('MTN', '0536064739');
  assert.equal(r2.ok, false);
  assert.equal(r2.ok === false && r2.reason, 'unavailable');
});

test('a transport failure is unavailable and never throws', async () => {
  const impl = (async () => { throw new Error('socket hang up'); }) as unknown as typeof fetch;
  const client = new BluPayPortalValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0536064739');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'unavailable');
});

test('telco vocabulary and local-number conversion', () => {
  assert.equal(telcoForNetwork('MTN'), 'mtn');
  assert.equal(telcoForNetwork('TELECEL'), 'telecel');
  assert.equal(telcoForNetwork('AIRTELTIGO'), 'airtel');
  assert.equal(toLocalMsisdn('233536064739'), '0536064739');
  assert.equal(toLocalMsisdn('0536064739'), '0536064739');
  assert.equal(toLocalMsisdn('+233 53 606 4739'), '0536064739');
});

test('isConfigured needs the portal triple', () => {
  assert.equal(BluPayPortalValidation.isConfigured(CFG), true);
  assert.equal(BluPayPortalValidation.isConfigured({ ...CFG, password: '' }), false);
  assert.equal(BluPayPortalValidation.isConfigured({}), false);
});
