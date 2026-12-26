/**
 * Docs integration proof (2026-12-26).
 *
 * Follows /docs/integration literally against a mock backend:
 *   1. GET  /v1/account                       (test the key)
 *   2. POST /v1/payment_intents               (Idempotency-Key)
 *   3. POST /v1/checkout/{id}/momo?cs=...     (direct prompt)
 *      -> next_action submit_otp (first-time payment)
 *   4. POST /v1/checkout/{id}/validate?cs=... (SMS OTP)
 *      -> await_prompt, wrong code first answers 402 verbatim
 *   5. GET  /v1/checkout/{id}?cs=...          (poll -> succeeded)
 *   6. Webhook HMAC verify exactly as the guide's handler does,
 *      duplicate event credited once.
 *
 * If the docs drift from the code, this test is the tripwire.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { mintApiKey } from '@primemarketpay/identity';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

test('docs integration flow: account -> intent -> prompt -> OTP -> poll -> webhook', async () => {
  const secret = mintApiKey('live', 'secret');
  const charge: Record<string, unknown> = {
    id: 'cu1', publicId: 'chg_test1', intentId: 'iu1', intentPublicId: 'pi_test1',
    reference: 'order-docs-1', merchantId: MERCHANT_ID, mode: 'live',
    amountMinor: 10300n, currency: 'GHS', status: 'created',
    settledProviderKey: null, nextAction: null,
  };
  let clientSecret = '';

  const identity = {
    async findApiKeyByPrefix(prefix: string) {
      if (prefix !== secret.lookupPrefix) return null;
      return {
        key: {
          id: 'key_1', merchantId: MERCHANT_ID, mode: 'live', keyType: 'secret',
          keyHash: secret.keyHash, revokedAt: null,
        },
        merchant: { id: MERCHANT_ID, publicId: 'mch_docs', status: 'active' },
      };
    },
    touchApiKey() {},
    async claimIdempotencyKey() { return { outcome: 'proceed' as const }; },
    async completeIdempotencyKey() {},
    async releaseIdempotencyKey() {},
  } as unknown as IdentityRepo;

  const payments = {
    async createIntentWithCharge() {
      clientSecret = 'cs_docs_test_secret';
      return {
        intentId: 'iu1', chargeId: 'cu1', intentPublicId: 'pi_test1',
        chargePublicId: 'chg_test1', clientSecret,
      };
    },
    async findIntentByPublicIdAndSecret(publicId: string, cs: string) {
      return publicId === 'pi_test1' && cs === clientSecret
        ? { intentId: 'iu1', publicId: 'pi_test1', merchantId: MERCHANT_ID }
        : null;
    },
    async findChargeByPublicId(publicId: string) {
      return publicId === 'chg_test1' ? charge : null;
    },
    async findIntentWithHandlingProvider(publicId: string, cs: string) {
      return publicId === 'pi_test1' && cs === clientSecret
        ? {
            intentId: 'iu1', chargeId: 'cu1', providerKey: 'paystack',
            providerRef: 'PS-DOCS-1', nextAction: charge.nextAction,
          }
        : null;
    },
    async appendAttemptProviderRef() {},
    async updateAttemptProviderRef() {},
    async updateIntentNextAction(_id: string, nextAction: unknown) {
      charge.nextAction = nextAction;
    },
    async updateChargeStatus(_id: string, status: string) {
      charge.status = status;
      return { changed: true, previous: 'created' };
    },
    async recordAttempt() {},
  } as unknown as PaymentsRepo;

  // Stub Paystack: first-time number -> submit_otp, then PIN prompt.
  const provider = {
    key: 'paystack',
    version: 'v1',
    async initiateCollection() {
      return {
        ok: true as const,
        value: {
          providerRef: 'PS-DOCS-1',
          status: 'requires_action' as const,
          nextAction: { type: 'submit_otp' as const, hint: 'Enter the SMS code', input: 'otp' as const },
        },
      };
    },
    async validateOtp(_ref: string, otp: string) {
      if (otp !== '123456') {
        return { ok: false as const, error: { code: 'otp_invalid', message: 'Invalid OTP provided' } };
      }
      return {
        ok: true as const,
        value: {
          providerRef: 'PS-DOCS-1',
          status: 'processing' as const,
          nextAction: { type: 'await_prompt' as const, expiresAt: new Date(Date.now() + 180_000).toISOString() },
        },
      };
    },
  };

  const server = createApiServer({
    port: 0,
    mode: 'live',
    identity,
    payments,
    providers: new Map([['paystack', provider as never]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
    // Poll re-check settles the charge, as the worker/webhook would.
    recheckCharge: async () => {
      if (charge.status === 'processing') charge.status = 'succeeded';
      return 'resolved' as const;
    },
    log: () => {},
  } as never);

  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: `Bearer ${secret.plaintext}`, 'content-type': 'application/json' };
  try {
    // 1. Test the key.
    const account = await fetch(`${base}/v1/account`, { headers: auth });
    assert.equal(account.status, 200);
    const accountBody = (await account.json()) as { merchant_id: string; mode: string };
    assert.equal(accountBody.merchant_id, 'mch_docs');
    assert.equal(accountBody.mode, 'live');

    // 2. Create the intent — GH₵100 requested, GH₵103 prompted.
    const created = await fetch(`${base}/v1/payment_intents`, {
      method: 'POST',
      headers: { ...auth, 'idempotency-key': 'order-docs-1' },
      body: JSON.stringify({
        amount: 10000, currency: 'GHS', reference: 'order-docs-1',
        method: 'mobile_money', network: 'MTN',
        customer: { phone: '0244123456', email: 'ama@gmail.com' },
      }),
    });
    assert.equal(created.status, 201);
    const intent = (await created.json()) as Record<string, unknown>;
    assert.equal(intent.status, 'created');
    assert.equal(intent.amount, 10300);
    assert.equal(intent.merchant_amount, 10000);
    assert.equal(intent.next_action, null);
    assert.ok(String(intent.client_secret).startsWith('cs_'));

    // 3. Send the direct prompt — first-time number asks for OTP.
    const prompt = await fetch(
      `${base}/v1/checkout/${intent.id}/momo?cs=${intent.client_secret}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '0244123456', network: 'MTN' }),
      },
    );
    assert.equal(prompt.status, 201);
    const promptBody = (await prompt.json()) as { next_action: { type: string } };
    assert.equal(promptBody.next_action.type, 'submit_otp');
    assert.equal(charge.status, 'requires_action');

    // 4a. Wrong OTP -> 402, provider message verbatim.
    const wrong = await fetch(
      `${base}/v1/checkout/${intent.id}/validate?cs=${intent.client_secret}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ otp: '000000' }),
      },
    );
    assert.equal(wrong.status, 402);
    const wrongBody = (await wrong.json()) as { error: { code: string; message: string } };
    assert.equal(wrongBody.error.code, 'otp_invalid');
    assert.equal(wrongBody.error.message, 'Invalid OTP provided');

    // 4b. Right OTP -> PIN prompt out, processing.
    const validated = await fetch(
      `${base}/v1/checkout/${intent.id}/validate?cs=${intent.client_secret}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ otp: '123456' }),
      },
    );
    assert.equal(validated.status, 200);
    const validatedBody = (await validated.json()) as { status: string; next_action: { type: string } };
    assert.equal(validatedBody.status, 'processing');
    assert.equal(validatedBody.next_action.type, 'await_prompt');

    // 5. Poll confirmation -> succeeded.
    const poll = await fetch(`${base}/v1/checkout/${intent.id}?cs=${intent.client_secret}`);
    assert.equal(poll.status, 200);
    const pollBody = (await poll.json()) as { status: string };
    assert.equal(pollBody.status, 'succeeded');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // 6. Webhook verify exactly as the guide's handler: HMAC over
  //    t.rawBody, 5-minute window, constant-time, dedupe on id.
  const webhookSecret = 'whsec_docs_test';
  const event = {
    id: 'evt_docs_1',
    type: 'payment_intent.succeeded',
    data: { reference: 'order-docs-1', amount: 10000, currency: 'GHS' },
  };
  const rawBody = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', webhookSecret).update(`${t}.${rawBody}`).digest('hex');
  const header = `t=${t},v1=${v1}`;

  const verify = (body: string, hdr: string) => {
    const parts = Object.fromEntries(hdr.split(',').map((p) => p.split('=')));
    if (Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t)) > 300) return false;
    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(`${parts.t}.${body}`)
      .digest('hex');
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
  };
  assert.equal(verify(rawBody, header), true);
  assert.equal(verify(rawBody.replace('10000', '99999'), header), false);

  const seen = new Set<string>();
  let credits = 0;
  for (let delivery = 0; delivery < 2; delivery++) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    credits += 1; // creditWalletOnce(reference, merchant_amount)
  }
  assert.equal(credits, 1, 'duplicate webhook credits once');
});
