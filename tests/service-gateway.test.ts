/**
 * Combined service (ingress + API + worker, one port) gateway tests.
 * Stub handlers stand in for API/ingress; routing, health, rate
 * limiting (webhooks exempt), body ceiling and headers are genuine.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createGatewayHandler, maskPath } from '@primemarketpay/service';
import { publicBaseUrl, workerJobsFromEnv } from '@primemarketpay/service';

async function withGateway(
  opts: { rateLimitPerMinute?: number; authRateLimitPerMinute?: number; maxBodyBytes?: number },
  fn: (base: string, seen: string[]) => Promise<void>,
): Promise<void> {
  const seen: string[] = [];
  const handler = createGatewayHandler({
    apiHandler: (req, res) => {
      seen.push(`api:${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ from: 'api' }));
    },
    ingressHandler: (req, res) => {
      seen.push(`ingress:${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    },
    ingressStats: () => ({ received: 3 }),
    readiness: async () => ({ db: 'ok', redis: 'ok', worker: 'on', ingressProviders: ['paystack'] }),
    log: () => {},
    ...opts,
  });
  const server: Server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('health + readiness + stats answer on the one port', async () => {
  await withGateway({}, async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { service: string }).service, 'primemarketpay');
    assert.ok(health.headers.get('x-request-id'));
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

    const ready = await fetch(`${base}/health/ready`);
    assert.equal(ready.status, 200);
    const body = (await ready.json()) as { db: string; ingressProviders: string[] };
    assert.equal(body.db, 'ok');
    assert.deepEqual(body.ingressProviders, ['paystack']);

    const stats = await fetch(`${base}/stats`);
    assert.deepEqual(await stats.json(), { received: 3 });
  });
});

test('webhooks route to ingress, everything else to the API', async () => {
  await withGateway({}, async (base, seen) => {
    await fetch(`${base}/provider/paystack/callback/secret-token`, { method: 'POST', body: '{}' });
    await fetch(`${base}/v1/payment_intents`, { method: 'POST', body: '{}' });
    await fetch(`${base}/version`);
    assert.deepEqual(seen, [
      'ingress:POST /provider/paystack/callback/secret-token',
      'api:POST /v1/payment_intents',
      'api:GET /version',
    ]);
  });
});

test('rate limit: API bursts 429, webhook bursts never throttled', async () => {
  await withGateway({ rateLimitPerMinute: 3 }, async (base) => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await fetch(`${base}/v1/account`)).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);

    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${base}/provider/paystack/callback/tok`, { method: 'POST', body: '{}' });
      assert.equal(res.status, 200);
    }
  });
});

test('auth routes get the stricter limit', async () => {
  await withGateway({ rateLimitPerMinute: 100, authRateLimitPerMinute: 2 }, async (base) => {
    assert.equal((await fetch(`${base}/v1/auth/login`, { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/v1/auth/login`, { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/v1/auth/login`, { method: 'POST', body: '{}' })).status, 429);
    // General API budget is separate.
    assert.equal((await fetch(`${base}/v1/account`)).status, 200);
  });
});

test('oversized declared body is refused before either handler', async () => {
  await withGateway({ maxBodyBytes: 10 }, async (base, seen) => {
    const res = await fetch(`${base}/v1/payment_intents`, { method: 'POST', body: 'x'.repeat(100) });
    assert.equal(res.status, 413);
    assert.deepEqual(seen, []);
  });
});

test('callback tokens are masked in paths; public origin resolves per host', () => {
  assert.equal(maskPath('/provider/paystack/callback/s3cret'), '/provider/paystack/callback/***');
  assert.equal(maskPath('/v1/account'), '/v1/account');
  assert.equal(publicBaseUrl(3000, {} as NodeJS.ProcessEnv), 'http://localhost:3000');
  assert.equal(
    publicBaseUrl(3000, { RAILWAY_PUBLIC_DOMAIN: 'pm.up.railway.app' } as NodeJS.ProcessEnv),
    'https://pm.up.railway.app',
  );
  assert.equal(
    publicBaseUrl(3000, { RENDER_EXTERNAL_URL: 'https://pm.onrender.com/' } as NodeJS.ProcessEnv),
    'https://pm.onrender.com',
  );
  assert.equal(
    publicBaseUrl(3000, { PUBLIC_BASE_URL: 'https://api.example.com/' } as NodeJS.ProcessEnv),
    'https://api.example.com',
  );
});

test('worker job toggles default on, false turns one off', () => {
  const jobs = workerJobsFromEnv({ WORKER_PAYOUT_DISPATCHER: 'false' } as NodeJS.ProcessEnv);
  assert.equal(jobs.payoutDispatcher, false);
  assert.equal(jobs.callbacks, true);
  assert.equal(jobs.autoWithdrawal, true);
});
