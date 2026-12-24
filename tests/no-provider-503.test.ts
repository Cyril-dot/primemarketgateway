/**
 * No provider configured — the payment-link 500 (2026-11-23).
 *
 * The live backend had NO gateway provider registered at all: the
 * active gateway is Payteller but its keys were never saved, and
 * BluPay/MojoPay have no credentials in the environment. A payment
 * attempt then hit `throw new Error('No provider configured')` in
 * executeCreateIntent and came back as a bare 500 internal_error.
 * It must refuse cleanly as 503 gateway_unavailable (and release
 * the idempotency key so the payment can be retried once a gateway
 * is live) instead of crashing the request.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { executeCreateIntent } from '@primemarketpay/api';

test('executeCreateIntent with no provider registered returns 503 gateway_unavailable, not a throw', async () => {
  let released = false;
  const cfg = {
    identity: {
      claimIdempotencyKey: async () => ({ outcome: 'proceed' }),
      releaseIdempotencyKey: async () => {
        released = true;
      },
      completeIdempotencyKey: async () => {},
    },
    // Empty providers map: no BluPay seal, no MojoPay creds, no
    // Yebeck registration — the live shape on 2026-11-27.
    providers: new Map(),
    defaultProviderKey: 'blupay',
    resolveActiveGatewayKey: async () => 'yebeck',
    sql: undefined,
    accountHolderCheckForGateway: undefined,
    accountHolderCheck: undefined,
  } as unknown as Parameters<typeof executeCreateIntent>[0];
  const ctx = {
    merchantId: '00000000-0000-0000-0000-000000000000',
    merchantPublicId: 'mch_test',
    mode: 'live',
    apiKeyId: 'payment_link',
  } as Parameters<typeof executeCreateIntent>[1];
  const body = JSON.stringify({
    amount: 5000,
    currency: 'GHS',
    reference: 'plink_test-mqp0sd_abc123',
    description: 'test',
    method: 'mobile_money',
    network: 'MTN',
    customer: { phone: '0240000000' },
    metadata: { source: 'payment_link' },
  });

  const out = await executeCreateIntent(cfg, ctx, body, 'test-no-provider-001', () => {});

  assert.equal(out.status, 503);
  assert.equal(
    (out.payload as { error: { code: string } }).error.code,
    'gateway_unavailable',
  );
  assert.equal(released, true);
});
