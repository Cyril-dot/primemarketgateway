/**
 * GET /v1/banks — selected = active, never substituted.
 *
 * The route used to read defaultProviderKey unconditionally, which
 * went stale when the admin flipped the gateway toggle after boot
 * and answered 501 not_supported live even with a bank-capable
 * gateway selected. These tests pin the routing: Paystack selected
 * for bank → Paystack's Ghana list (admin-set keys, via its
 * adapter's GET /bank?country=ghana); Paystack selected with no
 * keys → plain 503, no other gateway's list; no bank selection →
 * the active gateway's list; an active gateway that cannot list
 * banks → plain 501; Nigeria with no Nigeria gateway registered →
 * plain 501 not_supported, never a Ghana rail's error.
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
    resolveActiveGatewayKey: async () => opts.activeGateway ?? null,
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

test('GH: Paystack selected for bank returns Paystack list, default gateway never asked', async () => {
  const paystack = fakeProvider('paystack', [{ code: '230100', name: 'GCB Bank' }]);
  const yebeck = fakeProvider('yebeck', [{ code: '300304', name: 'GCB Bank Limited' }]);
  await withBanksApi(
    {
      providers: new Map([['paystack', paystack.provider], ['yebeck', yebeck.provider]]),
      defaultProviderKey: 'yebeck',
      sql: sqlWithBankGateway('paystack'),
      activeGateway: 'yebeck',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 200);
      const body = await res.json() as { data: Array<{ code: string; name: string }> };
      assert.deepEqual(body.data, [{ code: '230100', name: 'GCB Bank' }]);
      assert.deepEqual(paystack.calls, ['GH']);
      assert.deepEqual(yebeck.calls, [], 'selected = active: no substitution');
    },
  );
});

test('GH: Paystack selected but no keys saved refuses plainly, no substitution', async () => {
  const yebeck = fakeProvider('yebeck', [{ code: '300304', name: 'GCB Bank Limited' }]);
  const saved = process.env.PAYSTACK_SECRET_KEY;
  delete process.env.PAYSTACK_SECRET_KEY;
  try {
    await withBanksApi(
      {
        providers: new Map([['yebeck', yebeck.provider]]),
        defaultProviderKey: 'yebeck',
        sql: sqlWithBankGateway('paystack'),
        activeGateway: 'yebeck',
      },
      async (base) => {
        const res = await fetch(`${base}/v1/banks?country=GH`);
        assert.equal(res.status, 503);
        const body = await res.json() as { error: { code: string; message: string } };
        assert.equal(body.error.code, 'gateway_unavailable');
        assert.match(body.error.message, /Paystack is selected for bank payments but its keys are not saved/);
        assert.deepEqual(yebeck.calls, [], 'never another gateway\'s list');
      },
    );
  } finally {
    if (saved !== undefined) process.env.PAYSTACK_SECRET_KEY = saved;
  }
});

test('GH: no bank selection uses the active gateway list', async () => {
  const yebeck = fakeProvider('yebeck', [{ code: '300304', name: 'GCB Bank Limited' }]);
  const blupay = fakeProvider('blupay', null);
  await withBanksApi(
    {
      providers: new Map([['yebeck', yebeck.provider], ['blupay', blupay.provider]]),
      defaultProviderKey: 'blupay',
      sql: sqlWithBankGateway(null),
      activeGateway: 'yebeck',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 200);
      const body = await res.json() as { data: Array<{ code: string }> };
      assert.equal(body.data[0].code, '300304');
      assert.deepEqual(yebeck.calls, ['GH']);
    },
  );
});

test('GH: active gateway cannot list banks → plain not_supported, default not substituted', async () => {
  const blupay = fakeProvider('blupay', null);
  const yebeck = fakeProvider('yebeck', [{ code: '300304', name: 'GCB Bank Limited' }]);
  await withBanksApi(
    {
      providers: new Map([['blupay', blupay.provider], ['yebeck', yebeck.provider]]),
      defaultProviderKey: 'yebeck',
      sql: sqlWithBankGateway(null),
      activeGateway: 'blupay',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=GH`);
      assert.equal(res.status, 501);
      const body = await res.json() as { error: { code: string } };
      assert.equal(body.error.code, 'not_supported');
      assert.deepEqual(yebeck.calls, []);
    },
  );
});

test('NG: no Nigeria gateway registered → plain not_supported', async () => {
  const yebeck = fakeProvider('yebeck', [{ code: '300304', name: 'GCB Bank Limited' }]);
  await withBanksApi(
    {
      providers: new Map([['yebeck', yebeck.provider]]),
      defaultProviderKey: 'yebeck',
      sql: sqlWithBankGateway(null),
      activeGateway: 'yebeck',
    },
    async (base) => {
      const res = await fetch(`${base}/v1/banks?country=NG`);
      assert.equal(res.status, 501);
      const body = await res.json() as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'not_supported');
      assert.match(body.error.message, /no Nigeria gateway is live/);
      assert.deepEqual(yebeck.calls, [], 'a Ghana rail is never asked for Nigeria banks');
    },
  );
});

test('invalid country → 400 invalid_country', async () => {
  const yebeck = fakeProvider('yebeck', []);
  await withBanksApi(
    { providers: new Map([['yebeck', yebeck.provider]]), defaultProviderKey: 'yebeck' },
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
