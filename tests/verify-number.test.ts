/**
 * POST /v1/verify-number — the explicit verify-first step (owner
 * order, 2026-10-31).
 *
 * A merchant verifies a customer's number BEFORE sending a prompt,
 * and shows the customer the amount they will pay. Only a
 * `verified: true` answer approves sending the prompt. This
 * endpoint never sends a prompt itself and never gates the prompt
 * endpoint: the 2026-10-30 removal of the automatic pre-prompt
 * gate stands — verification here is opt-in per payment, driven
 * by the merchant.
 *
 * Contracts pinned here:
 *   - verified: true carries account_name, can_prompt: true, and
 *     the amount block: requested + 3% customer fee = total the
 *     prompt will ask for, formatted as total_display.
 *   - no_account answers 200 with verified: false and
 *     can_prompt: false — do not send the prompt.
 *   - an unavailable checker answers 502, never an approval.
 *   - network is detected from the number's prefix when omitted.
 *   - bad phone / bad amount / unknown network → 400.
 *   - no checker configured → 501; no secret key → 401.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { mintApiKey } from '@primemarketpay/identity';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '22222222-2222-4222-8222-222222222222';

type CheckResult =
  | { ok: true; name: string }
  | { ok: false; reason: 'no_account' | 'unavailable'; error?: string };

function provider() {
  return new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
}

async function withApi(
  opts: { checker?: (input: { network: string; phone: string }) => Promise<CheckResult> },
  fn: (base: string, secret: string) => Promise<void>,
): Promise<void> {
  const secret = mintApiKey('test', 'secret');
  const keys = new Map([
    [secret.lookupPrefix, {
      key: { id: `key_${secret.lookupPrefix}`, merchantId: MERCHANT_ID, mode: secret.mode, keyType: secret.keyType, keyHash: secret.keyHash, revokedAt: null },
      merchant: { id: MERCHANT_ID, publicId: 'mch_test', status: 'active' },
    }],
  ]);
  const identity = {
    async findApiKeyByPrefix(prefix: string) {
      return keys.get(prefix) ?? null;
    },
    touchApiKey() {},
  } as unknown as IdentityRepo;
  const server = createApiServer({
    port: 0,
    identity,
    payments: {} as unknown as PaymentsRepo,
    providers: new Map([['mock', provider()]]),
    defaultProviderKey: 'mock',
    callbackBaseUrl: 'https://hooks.test',
    numberVerification: opts.checker as never,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, secret.plaintext);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function post(base: string, key: string | undefined, body: unknown) {
  return fetch(`${base}/v1/verify-number`, {
    method: 'POST',
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('verified number returns account name, can_prompt true, and the amount the customer will pay', async () => {
  await withApi({ checker: async () => ({ ok: true, name: 'AMA SERWAA' }) }, async (base, secret) => {
    const res = await post(base, secret, { phone: '0244123456', network: 'MTN', amount_minor: 5000, currency: 'GHS' });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.verified, true);
    assert.equal(body.account_name, 'AMA SERWAA');
    assert.equal(body.can_prompt, true);
    assert.equal(body.phone, '233244123456');
    assert.equal(body.network, 'MTN');
    assert.equal(body.amount.requested_minor, 5000);
    assert.equal(body.amount.customer_fee_minor, 150);
    assert.equal(body.amount.total_minor, 5150);
    assert.equal(body.amount.total_display, 'GH₵51.50');
    assert.equal(body.amount.currency, 'GHS');
  });
});

test('no_account answers 200 with verified false and can_prompt false', async () => {
  await withApi({ checker: async () => ({ ok: false, reason: 'no_account' }) }, async (base, secret) => {
    const res = await post(base, secret, { phone: '0244123456', network: 'MTN', amount_minor: 5000 });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.verified, false);
    assert.equal(body.reason, 'no_account');
    assert.equal(body.can_prompt, false);
  });
});

test('an unavailable checker answers 502, never an approval', async () => {
  await withApi({ checker: async () => ({ ok: false, reason: 'unavailable' }) }, async (base, secret) => {
    const res = await post(base, secret, { phone: '0244123456', network: 'MTN' });
    assert.equal(res.status, 502);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.error.code, 'verification_unavailable');
  });
});

test('network is detected from the number prefix when omitted', async () => {
  let seen: { network: string; phone: string } | null = null;
  await withApi({ checker: async (input) => { seen = input; return { ok: true, name: 'KWAME' }; } }, async (base, secret) => {
    const res = await post(base, secret, { phone: '0201234567', amount_minor: 1000 });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, any>;
    assert.equal(body.network, 'TELECEL');
    assert.equal(seen!.network, 'TELECEL');
  });
});

test('bad phone, bad amount and undetectable network are 400', async () => {
  await withApi({ checker: async () => ({ ok: true, name: 'X' }) }, async (base, secret) => {
    assert.equal((await post(base, secret, { phone: '123' })).status, 400);
    assert.equal((await post(base, secret, { phone: '0244123456', network: 'MTN', amount_minor: -5 })).status, 400);
    assert.equal((await post(base, secret, { phone: '0244123456', network: 'MTN', amount_minor: 10.5 })).status, 400);
    assert.equal((await post(base, secret, { phone: '9999999999' })).status, 400);
  });
});

test('no checker configured answers 501, and no secret key answers 401', async () => {
  await withApi({}, async (base, secret) => {
    assert.equal((await post(base, secret, { phone: '0244123456', network: 'MTN' })).status, 501);
    assert.equal((await post(base, undefined, { phone: '0244123456', network: 'MTN' })).status, 401);
  });
});
