/**
 * Ingress tests.
 *
 * These start a real HTTP server on an ephemeral port and make real requests.
 * The queue is faked so no Redis is needed, but everything else is genuine —
 * routing, raw body capture, token comparison, status codes.
 *
 * The cases that matter are the rejections. An ingress that accepts good
 * callbacks is easy; one that returns 500 when it could not durably record a
 * callback, rather than a cheerful 200, is the difference between a lost
 * payment and a retried one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createIngressServer, callbackTokensFromEnv } from '@primemarketpay/ingress';
import type { RedisQueue } from '@primemarketpay/queue';

const TOKEN = 'test-token-abcdefghijklmnop';

interface Enqueued {
  queueName: string;
  type: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
}

/** Stand-in for RedisQueue. `mode` drives the failure paths. */
function fakeQueue(mode: 'ok' | 'duplicate' | 'throw' = 'ok') {
  const calls: Enqueued[] = [];
  const queue = {
    async enqueue(queueName: string, type: string, payload: Record<string, unknown>, opts?: { dedupeKey?: string }) {
      calls.push({ queueName, type, payload, dedupeKey: opts?.dedupeKey });
      if (mode === 'throw') throw new Error('redis unreachable');
      return { enqueued: mode !== 'duplicate', jobId: 'job_1' };
    },
    async ping() {
      return 1;
    },
  } as unknown as RedisQueue;
  return { queue, calls };
}

async function withServer(
  mode: 'ok' | 'duplicate' | 'throw',
  fn: (base: string, calls: Enqueued[], stats: ReturnType<typeof createIngressServer>['stats']) => Promise<void>,
): Promise<void> {
  const { queue, calls } = fakeQueue(mode);
  const { server, stats } = createIngressServer({
    port: 0,
    queue,
    callbackTokens: { paystack: TOKEN },
    log: () => {}, // silence
  });

  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;

  try {
    await fn(`http://127.0.0.1:${port}`, calls, stats);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const BODY = '{"order_id":"ORD-1","status":"COMPLETED","amount":"50.00"}';

/* ------------------------------------------------------------------ *
 * Happy path
 * ------------------------------------------------------------------ */

test('a valid callback is accepted and enqueued', async () => {
  await withServer('ok', async (base, calls, stats) => {
    const res = await fetch(`${base}/provider/paystack/callback/${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY,
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true });
    assert.equal(calls.length, 1);
    assert.equal(stats.accepted, 1);
  });
});

test('the raw body is passed through byte-for-byte', async () => {
  // Signatures are computed over transmitted bytes. Parsing and re-serialising
  // reorders keys and drops whitespace, and the signature never matches again.
  const awkward = '{ "b":2,\n  "a":1 }';
  await withServer('ok', async (base, calls) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: awkward });
    assert.equal(calls[0].payload.body, awkward);
  });
});

test('form-encoded bodies survive too', async () => {
  const form = 'order_id=ORD-1&status=COMPLETED';
  await withServer('ok', async (base, calls) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    assert.equal(calls[0].payload.body, form);
    assert.equal((calls[0].payload.headers as Record<string, string>)['content-type'], 'application/x-www-form-urlencoded');
  });
});

test('the payload carries what the worker needs to verify later', async () => {
  await withServer('ok', async (base, calls) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });
    const p = calls[0].payload;
    assert.equal(p.providerKey, 'paystack');
    assert.ok(p.receivedAt);
    assert.ok(p.sourceIp);
    assert.deepEqual(p.pathParams, { token: TOKEN });
  });
});

/* ------------------------------------------------------------------ *
 * Rejections
 * ------------------------------------------------------------------ */

test('a wrong token is rejected as 404, not 403', async () => {
  await withServer('ok', async (base, calls, stats) => {
    const res = await fetch(`${base}/provider/paystack/callback/wrong-token-here`, { method: 'POST', body: BODY });
    // 403 would confirm the path exists and only the token was wrong.
    assert.equal(res.status, 404);
    assert.equal(calls.length, 0);
    assert.equal(stats.rejectedToken, 1);
  });
});

test('a token that is a prefix of the real one is rejected', async () => {
  await withServer('ok', async (base, calls) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN.slice(0, -1)}`, { method: 'POST', body: BODY });
    assert.equal(calls.length, 0);
  });
});

test('an unconfigured provider is rejected', async () => {
  await withServer('ok', async (base, calls, stats) => {
    const res = await fetch(`${base}/provider/unknown-gateway/callback/${TOKEN}`, { method: 'POST', body: BODY });
    assert.equal(res.status, 404);
    assert.equal(calls.length, 0);
    assert.equal(stats.rejectedUnknownProvider, 1);
  });
});

test('GET on the callback path is rejected', async () => {
  await withServer('ok', async (base, calls) => {
    const res = await fetch(`${base}/provider/paystack/callback/${TOKEN}`);
    assert.equal(res.status, 404);
    assert.equal(calls.length, 0);
  });
});

test('an oversized body is rejected with 413', async () => {
  await withServer('ok', async (base, calls, stats) => {
    const huge = 'x'.repeat(300 * 1024);
    const res = await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: huge }).catch(() => null);
    // The connection may be destroyed before the response lands; either way the
    // job must not be enqueued.
    if (res) assert.equal(res.status, 413);
    assert.equal(calls.length, 0);
    assert.equal(stats.rejectedTooLarge, 1);
  });
});

/* ------------------------------------------------------------------ *
 * The one that matters most
 * ------------------------------------------------------------------ */

test('a queue failure returns 500 so the gateway retries', async () => {
  await withServer('throw', async (base, _calls, stats) => {
    const res = await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });

    // Returning 200 here would tell the gateway we recorded a callback we did
    // not record. The payment then surfaces days later in reconciliation, if
    // at all. 500 makes them retry, which is exactly what we want.
    assert.equal(res.status, 500);
    assert.equal(stats.accepted, 0);
    assert.equal(stats.queueFailures, 1);
  });
});

test('a duplicate delivery is acknowledged but counted separately', async () => {
  await withServer('duplicate', async (base, _calls, stats) => {
    const res = await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });
    // Still 200 — the gateway should stop retrying, we simply did no new work.
    assert.equal(res.status, 200);
    assert.equal(stats.duplicates, 1);
    assert.equal(stats.accepted, 0);
  });
});

test('identical bodies produce the same dedupe key, different bodies do not', async () => {
  await withServer('ok', async (base, calls) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: '{"order_id":"ORD-2"}' });

    assert.equal(calls[0].dedupeKey, calls[1].dedupeKey);
    assert.notEqual(calls[0].dedupeKey, calls[2].dedupeKey);
  });
});

/* ------------------------------------------------------------------ *
 * Health
 * ------------------------------------------------------------------ */

test('health check does not touch the queue', async () => {
  // A health check that wakes Neon defeats scale-to-zero; one that fails
  // because a dependency is slow removes ingress from the load balancer
  // exactly when callbacks are arriving.
  await withServer('throw', async (base, calls) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { status: string }).status, 'ok');
    assert.equal(calls.length, 0);
  });
});

test('stats endpoint reports counters', async () => {
  await withServer('ok', async (base) => {
    await fetch(`${base}/provider/paystack/callback/${TOKEN}`, { method: 'POST', body: BODY });
    const stats = (await (await fetch(`${base}/stats`)).json()) as { accepted: number; received: number };
    assert.equal(stats.accepted, 1);
    assert.equal(stats.received, 1);
  });
});

test('unknown paths are 404', async () => {
  await withServer('ok', async (base) => {
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/provider/paystack`)).status, 404);
  });
});

/* ------------------------------------------------------------------ *
 * Config
 * ------------------------------------------------------------------ */

test('only the Paystack callback token is read from env', () => {
  assert.deepEqual(
    callbackTokensFromEnv({ PAYSTACK_CALLBACK_TOKEN: 'ps-secret' } as NodeJS.ProcessEnv),
    { paystack: 'ps-secret' },
  );
  assert.deepEqual(callbackTokensFromEnv({} as NodeJS.ProcessEnv), {});
  // Unset (or empty) means the callback route stays unconfigured.
  assert.deepEqual(callbackTokensFromEnv({ PAYSTACK_CALLBACK_TOKEN: '' } as NodeJS.ProcessEnv), {});
});

test('legacy callback tokens for removed gateways are ignored', () => {
  // A stale env block from before the Paystack-only removal must
  // not resurrect a removed gateway's callback route.
  assert.deepEqual(
    callbackTokensFromEnv({ BLUPAY_CALLBACK_TOKEN: 'stale', YEBECK_CALLBACK_TOKEN: 'stale' } as NodeJS.ProcessEnv),
    {},
  );
});
