/**
 * BluPay account-holder validation through the sealed chain
 * (owner order, 2026-10-17). The direct portal route is unusable
 * from the platform's hosts — BluPay refuses portal logins from
 * unwhitelisted IPs — so the check rides the chain to Proxy 2,
 * which holds the portal session.
 *
 * Contract pinned here:
 *   - the call is a sealed POST to {chainUrl}/portal/validate with
 *     { telco, phone } in the portal's vocabulary (local 0… number)
 *   - 200 { name }       → ok; 200 { name: "" } → no_account
 *   - a BluPay 4xx refusal passed through with a not-found style
 *     message → no_account
 *   - chain-side shapes (401 bad signature, 404 old build, 502
 *     portal leg failure), 5xx and transport errors → unavailable
 *     (the gate fails open on those)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { BluPayChainValidation } from '@primemarketpay/provider-blupay';

const SEAL = ['gate', 'seal', 'for', 'tests'].join('-');
const CFG = { chainUrl: 'https://proxy1.test', chainSeal: SEAL };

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

test('a named answer is a verified account, sent sealed in portal vocabulary', async () => {
  const { calls, impl } = stubFetch(() => ({ status: 200, body: { name: 'JOYCE APRAKUA' } }));
  const client = new BluPayChainValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('TELECEL', '233505373589');

  assert.deepEqual(r, { ok: true, name: 'JOYCE APRAKUA' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://proxy1.test/portal/validate');
  const body = JSON.parse(calls[0]!.init.body);
  assert.deepEqual(body, { telco: 'telecel', phone: '0505373589' });
  // The seal: HMAC-SHA256 hex of `${ts}.${rawBody}`, the chain format.
  const ts = calls[0]!.init.headers['x-chain-ts'];
  const expected = createHmac('sha256', SEAL).update(`${ts}.${calls[0]!.init.body}`).digest('hex');
  assert.equal(calls[0]!.init.headers['x-chain-sig'], expected);
});

test('an empty name on a 200 is a definitive no_account', async () => {
  const { impl } = stubFetch(() => ({ status: 200, body: { name: '' } }));
  const client = new BluPayChainValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0555555555');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'no_account');
});

test('a BluPay not-found refusal passed through the chain is no_account', async () => {
  const { impl } = stubFetch(() => ({ status: 404, body: { message: 'Account not found for this phone number' } }));
  const client = new BluPayChainValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0555555555');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'no_account');
});

test('chain-side failures are unavailable, never no_account', async () => {
  const shapes: Array<{ status: number; body: unknown }> = [
    { status: 401, body: { error: 'bad signature' } },
    { status: 404, body: { error: 'not found' } },
    { status: 502, body: { error: 'portal leg failure', detail: 'login failed' } },
    { status: 500, body: { message: 'Internal server error' } },
    { status: 400, body: { message: 'telco is invalid' } },
  ];
  for (const shape of shapes) {
    const { impl } = stubFetch(() => shape);
    const client = new BluPayChainValidation({ ...CFG, fetchImpl: impl });
    const r = await client.validateAccountHolder('MTN', '0536064739');
    assert.equal(r.ok, false, `shape ${shape.status}`);
    assert.equal(r.ok === false && r.reason, 'unavailable', `shape ${shape.status}`);
  }
});

test('a transport failure is unavailable and never throws', async () => {
  const impl = (async () => { throw new Error('socket hang up'); }) as unknown as typeof fetch;
  const client = new BluPayChainValidation({ ...CFG, fetchImpl: impl });
  const r = await client.validateAccountHolder('MTN', '0536064739');
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, 'unavailable');
});

test('isConfigured needs the chain URL and the seal', () => {
  assert.equal(BluPayChainValidation.isConfigured(CFG), true);
  assert.equal(BluPayChainValidation.isConfigured({ ...CFG, chainSeal: '' }), false);
  assert.equal(BluPayChainValidation.isConfigured({}), false);
});
