/**
 * Vault and webhook sender tests.
 *
 * The sender is the only component that makes outbound requests to addresses a
 * merchant controls, so the tests lean on what it refuses to do as much as what
 * it delivers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { Vault, VaultError, checkWebhookUrl } from '@primemarketpay/db';
import { WebhookSender, nextRetrySeconds, paymentIntentEvent, webhookAmountMinor } from '@primemarketpay/worker';
import { verifyOutboundWebhookSignature } from '@primemarketpay/providers-shared';
import type { WebhookRepo, DueDelivery } from '@primemarketpay/db';

const KEY = randomBytes(32).toString('base64');

/* ------------------------------------------------------------------ *
 * Vault
 * ------------------------------------------------------------------ */

test('a sealed secret round-trips', () => {
  const v = new Vault(KEY);
  const sealed = v.seal('whsec_abc123');
  assert.equal(v.open(sealed.ciphertext, sealed.keyId), 'whsec_abc123');
});

test('the ciphertext does not contain the plaintext', () => {
  const v = new Vault(KEY);
  const sealed = v.seal('whsec_verysecret');
  assert.equal(sealed.ciphertext.toString('utf8').includes('verysecret'), false);
});

test('two seals of the same value differ', () => {
  // Random IV each time. Identical ciphertexts would leak which endpoints share
  // a secret.
  const v = new Vault(KEY);
  assert.notEqual(v.seal('same').ciphertext.toString('hex'), v.seal('same').ciphertext.toString('hex'));
});

test('a tampered ciphertext fails rather than decrypting to garbage', () => {
  const v = new Vault(KEY);
  const sealed = v.seal('whsec_abc');
  const tampered = Buffer.from(sealed.ciphertext);
  tampered[tampered.length - 1] ^= 0xff;

  // GCM authenticates. Without it you would sign webhooks with a corrupted
  // secret and every merchant's verification would silently start failing.
  assert.throws(() => v.open(tampered), VaultError);
});

test('the wrong key is refused loudly, not silently', () => {
  const a = new Vault(KEY);
  const b = new Vault(randomBytes(32).toString('base64'));
  const sealed = a.seal('whsec_abc');

  assert.throws(() => b.open(sealed.ciphertext, sealed.keyId), (e: VaultError) => /CREDENTIAL_VAULT_KEY changed/.test(e.message));
});

test('a malformed key is rejected at construction', () => {
  assert.throws(() => new Vault(''), VaultError);
  assert.throws(() => new Vault(randomBytes(16).toString('base64')), VaultError);
});

test('the key id is a fingerprint, not the key', () => {
  const v = new Vault(KEY);
  assert.equal(v.keyId.length, 16);
  assert.equal(KEY.includes(v.keyId), false);
});

/* ------------------------------------------------------------------ *
 * Retry schedule
 * ------------------------------------------------------------------ */

test('retries span roughly two days then give up', () => {
  assert.equal(nextRetrySeconds(0), 10);
  assert.equal(nextRetrySeconds(7), 86_400);
  // Long enough that a handler broken on Friday still gets the weekend's
  // payments on Monday.
  assert.equal(nextRetrySeconds(8), null);
  const total = [0, 1, 2, 3, 4, 5, 6, 7].reduce((s, i) => s + (nextRetrySeconds(i) ?? 0), 0);
  assert.ok(total > 36 * 3600, `total retry window was only ${total}s`);
});

/* ------------------------------------------------------------------ *
 * Sender
 * ------------------------------------------------------------------ */

function delivery(over: Partial<DueDelivery> = {}): DueDelivery {
  const v = new Vault(KEY);
  const sealed = v.seal('whsec_test_secret');
  return {
    id: 'del_1',
    eventId: 'evt_1',
    endpointId: 'ep_1',
    merchantId: 'mrc_1',
    mode: 'test',
    url: 'https://merchant.test/hooks',
    attempts: 0,
    eventType: 'payment_intent.succeeded',
    payload: { id: 'evt_1', type: 'payment_intent.succeeded', data: { amount: 5000 } },
    secretEncrypted: sealed.ciphertext,
    secretKeyId: sealed.keyId,
    ...over,
  };
}

function fakeRepo() {
  const calls = { delivered: [] as unknown[], failed: [] as Array<{ retryInSeconds: number | null; error: string }> };
  const repo = {
    async markDelivered(id: string, status: number, latencyMs: number) {
      calls.delivered.push({ id, status, latencyMs });
    },
    async markFailed(_id: string, input: { retryInSeconds: number | null; error: string }) {
      calls.failed.push(input);
    },
  } as unknown as WebhookRepo;
  return { repo, calls };
}

function sender(fetchImpl: typeof fetch) {
  const { repo, calls } = fakeRepo();
  const s = new WebhookSender({ webhooks: repo, vault: new Vault(KEY), mode: 'test', fetchImpl, log: () => {} });
  return { s, calls };
}

test('a 2xx marks the delivery done', async () => {
  const { s, calls } = sender(async () => new Response('ok', { status: 200 }));
  const out = await s.deliver(delivery());

  assert.equal(out.kind, 'delivered');
  assert.equal(calls.delivered.length, 1);
});

test('the merchant can verify the signature we send', async () => {
  interface Captured { body: string; sig: string }
  let captured: Captured | null = null;

  const { s } = sender(async (_url, init) => {
    const headers = new Headers(init?.headers);
    captured = { body: String(init?.body), sig: headers.get('x-primemarketpay-signature') ?? '' };
    return new Response('', { status: 200 });
  });

  await s.deliver(delivery());
  const c = captured as Captured | null;
  assert.ok(c);
  // The whole point. If this fails, every merchant's verification fails.
  assert.equal(verifyOutboundWebhookSignature('whsec_test_secret', c.body, c.sig), true);
  assert.equal(verifyOutboundWebhookSignature('whsec_wrong', c.body, c.sig), false);
});

test('the signed bytes are exactly the bytes sent', async () => {
  let captured: { body: string; sig: string } | null = null;
  const { s } = sender(async (_url: unknown, init) => {
    const headers = new Headers(init?.headers);
    captured = { body: String(init?.body), sig: headers.get('x-primemarketpay-signature') ?? '' };
    return new Response('', { status: 200 });
  });

  await s.deliver(delivery());
  const c2 = captured as { body: string; sig: string } | null;
  assert.ok(c2);
  // Re-serialising between signing and sending would reorder keys and break
  // every signature. Appending a byte must invalidate it.
  assert.equal(verifyOutboundWebhookSignature('whsec_test_secret', c2.body + ' ', c2.sig), false);
});

test('a 500 schedules a retry', async () => {
  const { s, calls } = sender(async () => new Response('boom', { status: 500 }));
  const out = await s.deliver(delivery({ attempts: 2 }));

  assert.equal(out.kind, 'retrying');
  if (out.kind === 'retrying') assert.equal(out.nextInSeconds, 300);
  assert.equal(calls.failed[0].retryInSeconds, 300);
});

test('a 3xx is a failure, not a success', async () => {
  // A redirecting webhook URL is misconfigured or an SSRF attempt. We neither
  // follow it nor treat it as delivered.
  const { s } = sender(async () => new Response('', { status: 302 }));
  const out = await s.deliver(delivery());
  assert.equal(out.kind, 'retrying');
});

test('a 4xx still retries, because merchants deploy fixes', async () => {
  const { s } = sender(async () => new Response('not found', { status: 404 }));
  const out = await s.deliver(delivery());
  assert.equal(out.kind, 'retrying');
});

test('exhausted retries dead-letter rather than disappearing', async () => {
  const { s, calls } = sender(async () => new Response('', { status: 500 }));
  const out = await s.deliver(delivery({ attempts: 8 }));

  assert.equal(out.kind, 'dead');
  assert.equal(calls.failed[0].retryInSeconds, null);
});

test('a network error is treated as a retryable failure', async () => {
  const { s } = sender(async () => {
    throw new Error('ECONNREFUSED');
  });
  const out = await s.deliver(delivery());
  assert.equal(out.kind, 'retrying');
});

test('an endpoint with no secret is never delivered to', async () => {
  let called = false;
  const { s } = sender(async () => {
    called = true;
    return new Response('', { status: 200 });
  });

  const out = await s.deliver(delivery({ secretEncrypted: null }));
  // Delivering unsigned is worse than not delivering: the merchant could not
  // tell our event from a forged one.
  assert.equal(out.kind, 'skipped');
  assert.equal(called, false);
});

test('an undecryptable secret is not delivered with', async () => {
  const other = new Vault(randomBytes(32).toString('base64')).seal('whsec_x');
  const { s } = sender(async () => new Response('', { status: 200 }));
  const out = await s.deliver(delivery({ secretEncrypted: other.ciphertext, secretKeyId: other.keyId }));
  assert.equal(out.kind, 'skipped');
});

/* ------------------------------------------------------------------ *
 * Payload
 * ------------------------------------------------------------------ */

test('the event payload never names the gateway', () => {
  const payload = JSON.stringify(
    paymentIntentEvent({
      eventType: 'payment_intent.succeeded',
      intentPublicId: 'pi_1',
      chargePublicId: 'chg_1',
      amountMinor: 5000n,
      currency: 'GHS',
      reference: 'order-1',
      sequence: 1,
    }),
  ).toLowerCase();

  for (const leak of ['nalo', 'flutterwave', 'expresspay', 'mock', 'provider']) {
    assert.equal(payload.includes(leak), false, `payload leaked "${leak}"`);
  }
});

test('webhook amount is the requested amount, not the grossed prompt total (2026-10-31 over-credit bug)', () => {
  // A GHS 150 deposit prompts for 154.50 (150 + 3% pinned fee).
  // Merchants credit data.amount, so it must be 15000, with the
  // grossed total and fee kept alongside for transparency.
  assert.equal(webhookAmountMinor(15450n, 450n), 15000n);
  // Unpinned legacy charges pass through unchanged.
  assert.equal(webhookAmountMinor(15000n, null), 15000n);
  const e = paymentIntentEvent({
    eventType: 'payment_intent.succeeded',
    intentPublicId: 'pi_1',
    chargePublicId: 'chg_1',
    amountMinor: webhookAmountMinor(15450n, 450n),
    chargedMinor: 15450n,
    customerFeeMinor: 450n,
    currency: 'GHS',
    reference: 'order-1',
    sequence: 1,
  });
  const data = e.data as Record<string, unknown>;
  assert.equal(data.amount, 15000);
  assert.equal(data.amount_charged, 15450);
  assert.equal(data.customer_fee, 450);
});

test('the payload carries a sequence so merchants can discard stale events', () => {
  const e = paymentIntentEvent({
    eventType: 'payment_intent.succeeded',
    intentPublicId: 'pi_1',
    chargePublicId: 'chg_1',
    amountMinor: 5000n,
    currency: 'GHS',
    reference: 'order-1',
    sequence: 3,
  });
  // Delivery is unordered, so without this a late 'processing' could overwrite
  // a 'succeeded' the merchant already handled.
  assert.equal(e.sequence, 3);
});


/* ------------------------------------------------------------------ *
 * URL policy
 * ------------------------------------------------------------------ */

test('live mode requires HTTPS', () => {
  assert.equal(checkWebhookUrl('https://shop.com/hooks', 'live').ok, true);
  assert.equal(checkWebhookUrl('http://shop.com/hooks', 'live').ok, false);
  assert.equal(checkWebhookUrl('http://localhost:4000', 'live').ok, false);
});

test('test mode additionally allows loopback http', () => {
  // A developer cannot reasonably be asked to obtain a certificate before
  // receiving their first test webhook.
  assert.equal(checkWebhookUrl('http://localhost:4000', 'test').ok, true);
  assert.equal(checkWebhookUrl('http://127.0.0.1:4000', 'test').ok, true);
  assert.equal(checkWebhookUrl('https://shop.com/hooks', 'test').ok, true);
});

test('test mode does not allow arbitrary plaintext hosts', () => {
  // "localhost" as a prefix of another host must not slip through.
  assert.equal(checkWebhookUrl('http://shop.com', 'test').ok, false);
  assert.equal(checkWebhookUrl('http://localhost.evil.com', 'test').ok, false);
  assert.equal(checkWebhookUrl('http://127.0.0.1.evil.com', 'test').ok, false);
});

test('the rejection message tells you what is allowed in this mode', () => {
  const live = checkWebhookUrl('http://x.com', 'live');
  const test_ = checkWebhookUrl('http://x.com', 'test');
  assert.ok(!live.ok && !test_.ok);
  if (!live.ok) assert.doesNotMatch(live.reason, /localhost/);
  if (!test_.ok) assert.match(test_.reason, /localhost/);
});
