/**
 * Paystack not configured — plain refusal, never a 500, never a
 * substitute (Paystack-only, 2026-12-26).
 *
 * When no Paystack keys are saved the provider is not registered.
 * A payment attempt must refuse cleanly as 503 gateway_unavailable
 * (and release the idempotency key so the payment can be retried
 * once keys are saved) instead of crashing the request or silently
 * routing to another gateway — there is no other gateway.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { executeCreateIntent } from '@primemarketpay/api';

function harness() {
  let released = false;
  const cfg = {
    identity: {
      claimIdempotencyKey: async () => ({ outcome: 'proceed' }),
      releaseIdempotencyKey: async () => {
        released = true;
      },
      completeIdempotencyKey: async () => {},
    },
    // Empty providers map: Paystack keys not saved yet.
    providers: new Map(),
    defaultProviderKey: 'paystack',
    sql: undefined,
  } as unknown as Parameters<typeof executeCreateIntent>[0];
  const ctx = {
    merchantId: '00000000-0000-0000-0000-000000000000',
    merchantPublicId: 'mch_test',
    mode: 'live',
    apiKeyId: 'payment_link',
  } as Parameters<typeof executeCreateIntent>[1];
  return { cfg, ctx, wasReleased: () => released };
}

test('MoMo intent with Paystack not configured returns 503 gateway_unavailable, not a throw', async () => {
  const h = harness();
  const body = JSON.stringify({
    amount: 5000,
    currency: 'GHS',
    reference: 'plink_test-noconfig_abc123',
    description: 'test',
    method: 'mobile_money',
    network: 'MTN',
    customer: { phone: '0240000000' },
    metadata: { source: 'payment_link' },
  });

  const out = await executeCreateIntent(h.cfg, h.ctx, body, 'test-no-provider-001', () => {});

  assert.equal(out.status, 503);
  assert.equal(
    (out.payload as { error: { code: string } }).error.code,
    'gateway_unavailable',
  );
  assert.match(JSON.stringify(out.payload), /Paystack|not configured|keys/i);
  assert.equal(h.wasReleased(), true, 'idempotency key released so the payment can retry once configured');
});

test('card intent with Paystack not configured refuses the same plain way', async () => {
  const h = harness();
  const body = JSON.stringify({
    amount: 5000,
    currency: 'GHS',
    reference: 'card_test-noconfig_abc123',
    method: 'card',
    customer: { email: 'ama@example.com' },
  });

  const out = await executeCreateIntent(h.cfg, h.ctx, body, 'test-no-provider-002', () => {});

  assert.equal(out.status, 503);
  assert.equal(
    (out.payload as { error: { code: string } }).error.code,
    'gateway_unavailable',
  );
  assert.equal(h.wasReleased(), true);
});
