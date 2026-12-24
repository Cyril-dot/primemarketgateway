/**
 * Automatic Cloudflare overflow failover (owner order 2026-10-31):
 * a proven Cloudflare platform block (1015/1027) moves the call
 * to the other account's worker; a plain BluPay 429 must NOT.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCOUNT1_WORKER,
  ACCOUNT2_WORKER,
  BluPayChainValidation,
  isCloudflareBlock,
  resolveFallbackChainUrl,
} from '@primemarketpay/provider-blupay';

test('account-2 primary falls back to account 1, and vice versa', () => {
  assert.equal(resolveFallbackChainUrl('https://shinobi.shinobipay2.workers.dev'), ACCOUNT1_WORKER);
  assert.equal(resolveFallbackChainUrl('https://shinobi.activechuks19-207.workers.dev'), ACCOUNT2_WORKER);
  assert.equal(resolveFallbackChainUrl('https://shinobi2.activechuks19-207.workers.dev'), ACCOUNT2_WORKER);
  assert.equal(resolveFallbackChainUrl('https://example.com/chain'), null);
});

test('only proven Cloudflare blocks trigger failover', () => {
  assert.equal(isCloudflareBlock(1015, ''), true);
  assert.equal(isCloudflareBlock(1027, ''), true);
  assert.equal(isCloudflareBlock(200, 'Error 1015: rate limited'), true);
  assert.equal(isCloudflareBlock(429, ''), false);
  assert.equal(isCloudflareBlock(429, '{"error":"too many requests"}'), false);
  assert.equal(isCloudflareBlock(429, '<html>Error 1027: quota</html>'), true);
  assert.equal(isCloudflareBlock(500, 'hop failure'), false);
});

test('validation fails over to the other worker on a 1027, once', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (calls.length === 1) {
      return new Response('<html>Error 1027: daily quota</html>', { status: 1027, headers: { 'content-type': 'text/html' } });
    }
    return new Response(JSON.stringify({ name: 'EDWARD LARBI' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const v = new BluPayChainValidation({
    chainUrl: 'https://shinobi.shinobipay2.workers.dev',
    chainSeal: 'test-seal',
    fetchImpl,
  });
  const r = await v.validateAccountHolder('MTN', '0203348378');
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].startsWith('https://shinobi.shinobipay2.workers.dev/portal/validate'));
  assert.ok(calls[1].startsWith(ACCOUNT1_WORKER + '/portal/validate'));
});

test('validation does NOT fail over on a plain BluPay 429', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify({ error: 'too many requests' }), { status: 429, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  const v = new BluPayChainValidation({
    chainUrl: 'https://shinobi.shinobipay2.workers.dev',
    chainSeal: 'test-seal',
    fetchImpl,
  });
  const r = await v.validateAccountHolder('MTN', '0203348378');
  assert.equal(r.ok, false);
  assert.equal(calls.length, 1);
});
