/**
 * Embedded worker wiring tests.
 *
 * Regression covered here: the worker loop used to return entirely when
 * Redis was not configured, which silently disabled the STATUS POLLER
 * (and webhook delivery and payout dispatch) along with the callback
 * consumer — leaving the webhook as the only path that could confirm a
 * payment. Only the callback consumer needs Redis; the poller works
 * straight off the database and the provider adapters.
 *
 * This test boots the real loop with NO Upstash env, a fake database
 * holding one still-pending charge, and a stub provider, and proves the
 * poller still sweeps: it looks the charge up and reschedules its next
 * poll. Before the fix, neither happened.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { startEmbeddedWorker } from '@primemarketpay/worker';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

test('the status poller runs even when Redis is not configured', async () => {
  const savedUrl = process.env.UPSTASH_REDIS_REST_URL;
  const savedToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;

  const seen = { pollLookup: 0, pollScheduled: 0 };

  const chargeRow = {
    id: 'chg-uuid',
    public_id: 'chg_embed1',
    intent_id: 'int-uuid',
    merchant_id: MERCHANT,
    mode: 'test',
    amount: '10000',
    currency: 'GHS',
    status: 'processing',
    settled_provider_key: null,
    poll_attempts: 0,
    created_at: new Date().toISOString(),
    intent_public_id: 'pi_embed1',
    reference: 'embed-1',
    provider_key: 'mock',
    provider_ref: 'MOCK-embed-1',
  };

  // A recording fake for the neon tagged-template client. Only two queries
  // matter: the poller's due-charge lookup (the JOIN) and its reschedule
  // write (last_polled_at). Everything else resolves empty.
  const sql = (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const text = strings.join(' ');
    if (text.includes('JOIN payment_intents')) {
      seen.pollLookup++;
      return Promise.resolve([chargeRow]);
    }
    if (text.includes('last_polled_at')) {
      seen.pollScheduled++;
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };
  (sql as unknown as { transaction: unknown }).transaction = async () => [];

  const provider = {
    key: 'mock',
    version: 'v1',
    async queryCollectionStatus(providerRef: string) {
      return { ok: true, value: { status: 'processing', providerRef } };
    },
  };

  const stop = startEmbeddedWorker({
    sql: sql as never,
    providers: new Map([['mock', provider]]) as never,
    mode: 'test',
  });

  try {
    const deadline = Date.now() + 5_000;
    while (seen.pollScheduled === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(seen.pollLookup > 0, 'poller looked for due charges without Redis');
    assert.ok(seen.pollScheduled > 0, 'poller rescheduled the still-pending charge — automatic polling ran without Redis');
  } finally {
    stop();
    if (savedUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = savedUrl;
    if (savedToken !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = savedToken;
  }
});
