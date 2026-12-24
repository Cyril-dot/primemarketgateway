/**
 * Yebeck webhook URL — the doubled-base bug (2026-11-23, Payteller-era).
 *
 * CALLBACK_BASE_URL is the ingress HOST, but it was set on Railway
 * to the FULL webhook URL (host + /provider/yebeck/callback/
 * <token>). Every builder appends that path itself, so the admin
 * page showed …/callback/<token>/provider/yebeck/callback/<token>
 * — and the callbackUrl sent to Yebeck at payment initiation
 * doubled the same way, so Yebeck webhooks would 404 at the
 * ingress. normalizeCallbackBaseUrl() collapses a full webhook URL
 * back to its host; every builder uses it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeCallbackBaseUrl, yebeckWebhookUrl } from '@primemarketpay/db';

const HOST = 'https://primemarketpay-production.up.railway.app';
const TOKEN = 'test-token-abc';

test('normalizeCallbackBaseUrl leaves a clean base unchanged', () => {
  assert.equal(normalizeCallbackBaseUrl(HOST), HOST);
  assert.equal(normalizeCallbackBaseUrl('http://localhost:3001'), 'http://localhost:3001');
});

test('normalizeCallbackBaseUrl strips trailing slashes', () => {
  assert.equal(normalizeCallbackBaseUrl(`${HOST}/`), HOST);
  assert.equal(normalizeCallbackBaseUrl(`${HOST}///`), HOST);
});

test('normalizeCallbackBaseUrl collapses a full webhook URL to its host', () => {
  assert.equal(
    normalizeCallbackBaseUrl(`${HOST}/provider/yebeck/callback/${TOKEN}`),
    HOST,
  );
  assert.equal(
    normalizeCallbackBaseUrl(`${HOST}/provider/yebeck/callback`),
    HOST,
  );
  assert.equal(
    normalizeCallbackBaseUrl(`${HOST}/provider/yebeck/callback/${TOKEN}/`),
    HOST,
  );
});

test('normalizeCallbackBaseUrl collapses another provider callback path too', () => {
  assert.equal(
    normalizeCallbackBaseUrl(`${HOST}/provider/blupay/callback/${TOKEN}`),
    HOST,
  );
});

test('yebeckWebhookUrl never doubles the path, even with a doubled base', async () => {
  const prev = process.env.YEBECK_CALLBACK_TOKEN;
  process.env.YEBECK_CALLBACK_TOKEN = TOKEN;
  try {
    // No settings row: fake sql returns no rows, vault null, so the
    // URL is built from the environment token — the live shape.
    const sql = (async () => []) as never;
    const url = await yebeckWebhookUrl(
      sql,
      null,
      `${HOST}/provider/yebeck/callback/${TOKEN}`,
    );
    assert.equal(url, `${HOST}/provider/yebeck/callback/${TOKEN}`);
  } finally {
    if (prev === undefined) delete process.env.YEBECK_CALLBACK_TOKEN;
    else process.env.YEBECK_CALLBACK_TOKEN = prev;
  }
});
