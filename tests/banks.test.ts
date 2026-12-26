/**
 * GET /v1/banks — Paystack only (2026-12-26).
 *
 * Paystack is the only gateway: the Ghana list is Paystack's
 * (admin-set keys, via its adapter's GET /bank?country=ghana).
 * A saved bank selection naming a removed gateway heals to
 * Paystack. Paystack not configured (no keys saved) → plain 503
 * gateway_unavailable, never another list and never a made-up
 * one. Nigeria → plain 501 not_supported (no Nigeria gateway).
 * All provider HTTP is mocked — no real keys, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { PaystackProviderV1 } from '@primemarketpay/provider-paystack';
import type { ProviderContext } from '@primemarketpay/providers-contract';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const ctx: ProviderContext = { correlationId: 'test', log: () => {}, recordAttempt: () => {} };

/** A fake adapter that records listBanks calls. */
function fakeProvider(key: string, banks: Array<{ code: string; name: string }> | null) {
  const calls: string[] = [];
  const provider: Record<string, unknown> = { providerKey: key, mode: 'live' };
  if (banks) {
    provider.listBanks = async (country: string) => {
      calls.push(country);
      return { ok: true, value: banks };
    };
  }
  return { provider: provider as never, calls };
}

/** Fake sql answering only the method-gateways read. */
function sqlWithBankGateway(bankGateway: string | null) {
  return async (strings: TemplateStringsArray) => {
    const q = strings.join(' ');
    if (q.includes('card_gateway')) return [{ card_gateway: null, bank_gateway: bankGateway }];
    throw new Error(`unexpected query: ${q}`);
  };
}

async function withBanksApi(
  opts: {
    providers: Map<string, never>;
    defaultProviderKey: string;
    sql?: unknown;
    activeGateway?: string | null;
  },
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createApiServer({
    port: 0,
    mode: 'live',
    identity: {} as IdentityRepo,
    payments: {} as PaymentsRepo,
    providers: opts.providers as never,
    defaultProviderKey: opts.defaultProviderKey,
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
    sql: opts.sql,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('GH: returns the Paystack Ghana bank list', async () => {
  const paystack = fakeProvider('paystack', [{ code: '230100', name: 'GCB Bank' }]);
  await withBanksApi(
    {
      providers: new Map([['paystack', paystack.provider]]),
      defaultProviderKey: 'paystack',
      sql: sqlWithBankGateway('paystack'),
      activeGateway: 'paystack',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 200);
      const body = await res.json() as { data: Array<{ code: string; name: string }> };
      assert.deepEqual(body.data, [{ code: '230100', name: 'GCB Bank' }]);
      assert.deepEqual(paystack.calls, ['GH']);
    },
  );
});

test('GH: a saved legacy bank selection heals to Paystack', async () => {
  const paystack = fakeProvider('paystack', [{ code: '230100', name: 'GCB Bank' }]);
  await withBanksApi(
    {
      providers: new Map([['paystack', paystack.provider]]),
      defaultProviderKey: 'paystack',
      // The removed gateway a saved production selection may name.
      sql: sqlWithBankGateway('blupay'),
      activeGateway: 'paystack',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 200, 'the healed selection serves the Paystack list, not a refusal');
      const body = await res.json() as { data: Array<{ code: string }> };
      assert.equal(body.data[0].code, '230100');
      assert.deepEqual(paystack.calls, ['GH']);
    },
  );
});

test('GH: no bank selection still serves Paystack — it is the only gateway', async () => {
  const paystack = fakeProvider('paystack', [{ code: '230100', name: 'GCB Bank' }]);
  await withBanksApi(
    {
      providers: new Map([['paystack', paystack.provider]]),
      defaultProviderKey: 'paystack',
      sql: sqlWithBankGateway(null),
      activeGateway: null,
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 200);
      const body = await res.json() as { data: Array<{ code: string }> };
      assert.equal(body.data[0].code, '230100');
      assert.deepEqual(paystack.calls, ['GH']);
    },
  );
});

test('GH: Paystack not configured refuses plainly — no substitute list', async () => {
  const saved = process.env.PAYSTACK_SECRET_KEY;
  delete process.env.PAYSTACK_SECRET_KEY;
  try {
    await withBanksApi(
      {
        providers: new Map<string, never>(),
        defaultProviderKey: 'paystack',
        sql: sqlWithBankGateway('paystack'),
        activeGateway: 'paystack',
      },
      async (base) => {
        const res = await fetch(`${base}/v1/banks?country=GH`);
        assert.equal(res.status, 503);
        const body = await res.json() as { error: { code: string; message: string } };
        assert.equal(body.error.code, 'gateway_unavailable');
        assert.match(body.error.message, /Paystack/);
      },
    );
  } finally {
    if (saved !== undefined) process.env.PAYSTACK_SECRET_KEY = saved;
  }
});

test('NG: no Nigeria gateway → plain not_supported', async () => {
  const paystack = fakeProvider('paystack', [{ code: '230100', name: 'GCB Bank' }]);
  await withBanksApi(
    {
      providers: new Map([['paystack', paystack.provider]]),
      defaultProviderKey: 'paystack',
      sql: sqlWithBankGateway('paystack'),
      activeGateway: 'paystack',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=NG`);
      assert.equal(res.status, 501);
      const body = await res.json() as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'not_supported');
      assert.deepEqual(paystack.calls, [], 'the Ghana list is never served for Nigeria');
    },
  );
});

test('invalid country → 400 invalid_country', async () => {
  const paystack = fakeProvider('paystack', []);
  await withBanksApi(
    { providers: new Map([['paystack', paystack.provider]]), defaultProviderKey: 'paystack' },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=XX`);
      assert.equal(res.status, 400);
      const body = await res.json() as { error: { code: string } };
      assert.equal(body.error.code, 'invalid_country');
    },
  );
});

/* ---------------- Paystack adapter listBanks ---------------- */

test('Paystack adapter: GET /bank?country=ghana&type=ghipps with the secret key, maps code/name', async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      auth: (init?.headers as Record<string, string>)?.authorization ?? null,
    });
    return new Response(JSON.stringify({
      status: true,
      message: 'Banks retrieved',
      data: [
        { code: '230100', name: 'GCB Bank', slug: 'gcb' },
        { code: '', name: 'No code — dropped' },
        { code: '300100', name: 'Ecobank Ghana' },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const provider = new PaystackProviderV1({
    providerKey: 'paystack',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 0,
    weight: 1,
    baseUrl: 'https://api.paystack.co',
    credentials: { secretKey: 'sk_test_mocksecretkey1234', fetchImpl } as never,
  });
  const result = await provider.listBanks('GH', ctx);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.value, [
    { code: '230100', name: 'GCB Bank' },
    { code: '300100', name: 'Ecobank Ghana' },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.paystack.co/bank?country=ghana&type=ghipps');
  assert.equal(calls[0].auth, 'Bearer sk_test_mocksecretkey1234');

  const ng = await provider.listBanks('NG', ctx);
  assert.equal(ng.ok, false, 'Ghana adapter lists Ghana banks only');
});
