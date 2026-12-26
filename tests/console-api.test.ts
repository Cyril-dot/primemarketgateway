/**
 * Integration-console API tests (API-key surface).
 *
 * Real HTTP server, fake repos, fake tagged-template SQL with
 * in-memory tables — no database. Covers the console endpoints:
 * extended GET /v1/account, exact-path /v1/payment_links create +
 * list (public slug route intact), webhook endpoint/delivery
 * lists scoped to the key's merchant+mode, and payout requests
 * that reserve and wait for admin authorization (never send).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { mintApiKey } from '@primemarketpay/identity';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MERCHANT = '22222222-2222-4222-8222-222222222222';

interface PayoutRow {
  public_id: string; merchant_id: string; mode: string;
  amount_minor: string; currency: string; status: string; source: string;
  destination_account: string; destination_name: string;
  provider_key: string | null; requested_by: string | null;
  eligible_at: string | null; requested_at: string;
}

interface State {
  merchantStatus: string;
  payableMinor: number;
  payoutMinor: number;
  todayCollectedMinor: number;
  payouts: PayoutRow[];
  links: Array<Record<string, unknown>>;
  endpoints: Array<Record<string, unknown>>;
  deliveries: Array<Record<string, unknown>>;
}

function seedPayout(partial: Partial<PayoutRow>): PayoutRow {
  return {
    public_id: 'po_seed', merchant_id: MERCHANT_ID, mode: 'test',
    amount_minor: '0', currency: 'GHS', status: 'requested',
    source: 'payout_account', destination_account: '0244000000',
    destination_name: 'Seed', provider_key: 'paystack', requested_by: null,
    eligible_at: null, requested_at: new Date().toISOString(),
    ...partial,
  };
}

function makeState(over: Partial<State> = {}): State {
  const now = new Date().toISOString();
  return {
    merchantStatus: 'active',
    payableMinor: 20000,
    payoutMinor: 50000,
    todayCollectedMinor: 30000,
    payouts: [],
    links: [
      {
        id: '44444444-4444-4444-8444-444444444444', merchant_id: MERCHANT_ID,
        slug: 'school-fees-abc123', title: 'School Fees', description: null,
        amount_minor: '25000', currency: 'GHS', is_active: true,
        created_at: now, updated_at: now,
      },
      {
        id: '55555555-5555-4555-8555-555555555555', merchant_id: OTHER_MERCHANT,
        slug: 'other-shop-xyz789', title: 'Other Shop', description: null,
        amount_minor: '1000', currency: 'GHS', is_active: true,
        created_at: now, updated_at: now,
      },
    ],
    endpoints: [
      {
        id: 'ep-own', merchant_id: MERCHANT_ID, mode: 'test',
        url: 'https://shop.example/hooks', enabled_events: ['payment_intent.succeeded'],
        disabled_at: null, created_at: now, secret_last_four: 'ab12',
      },
      {
        id: 'ep-disabled', merchant_id: MERCHANT_ID, mode: 'test',
        url: 'https://old.example/hooks', enabled_events: ['*'],
        disabled_at: now, created_at: now, secret_last_four: 'cd34',
      },
      {
        id: 'ep-other', merchant_id: OTHER_MERCHANT, mode: 'test',
        url: 'https://other.example/hooks', enabled_events: ['*'],
        disabled_at: null, created_at: now, secret_last_four: 'ef56',
      },
      {
        id: 'ep-live', merchant_id: MERCHANT_ID, mode: 'live',
        url: 'https://live.example/hooks', enabled_events: ['*'],
        disabled_at: null, created_at: now, secret_last_four: 'gh78',
      },
    ],
    deliveries: [
      {
        id: 'dl-own', merchant_id: MERCHANT_ID, mode: 'test',
        event_type: 'payment_intent.succeeded', url: 'https://shop.example/hooks',
        attempts: 1, delivered_at: now, last_status: 200, dead_at: null, created_at: now,
      },
      {
        id: 'dl-other', merchant_id: OTHER_MERCHANT, mode: 'test',
        event_type: 'payment_intent.failed', url: 'https://other.example/hooks',
        attempts: 3, delivered_at: null, last_status: 500, dead_at: null, created_at: now,
      },
    ],
    ...over,
  };
}

function makeSql(state: State) {
  let linkSeq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ? ').replace(/\s+/g, ' ');
    if (q.includes('information_schema')) return [{ ok: 1 }];
    if (q.includes('collection_succeeded')) return [{ total: String(state.todayCollectedMinor) }];
    if (q.includes('INSERT INTO payouts')) {
      const [, publicId, merchantId, mode, amount, currency, account, name, , , , eligibleAt] = values;
      state.payouts.unshift(seedPayout({
        public_id: publicId, merchant_id: merchantId, mode,
        amount_minor: amount, currency, status: 'requested',
        source: 'payout_account', destination_account: account,
        destination_name: name, eligible_at: eligibleAt,
      }));
      return [];
    }
    if (q.includes('INSERT INTO payment_links')) {
      const [merchantId, slug, title, description, amount] = values;
      const now = new Date().toISOString();
      const row = {
        id: `33333333-3333-4333-8333-${String(++linkSeq).padStart(12, '0')}`,
        merchant_id: merchantId, slug, title, description,
        amount_minor: amount === null || amount === undefined ? null : String(amount),
        currency: 'GHS', is_active: true, created_at: now, updated_at: now,
      };
      state.links.push(row);
      return [row];
    }
    if (q.includes('FROM payment_links') && q.includes('JOIN merchants')) {
      const row = state.links.find((l) => l.slug === values[0]);
      if (!row) return [];
      return [{ ...row, merchant_public_id: 'mch_test', merchant_status: state.merchantStatus, merchant_name: 'Test Ventures' }];
    }
    if (q.includes('FROM payment_links')) {
      return state.links.filter((l) => l.merchant_id === values[0]);
    }
    if (q.includes('FROM webhook_endpoints')) {
      return state.endpoints.filter((e) => e.merchant_id === values[0] && e.mode === values[1]);
    }
    if (q.includes('FROM webhook_deliveries')) {
      return state.deliveries.filter((d) => d.merchant_id === values[0] && d.mode === values[1]);
    }
    if (q.includes('max_withdrawal')) return [{ max_withdrawal: '1000000' }];
    if (q.includes('account_balances')) {
      const code = values[1] as string;
      return [{ balance: String(code === 'merchant_payable' ? state.payableMinor : state.payoutMinor) }];
    }
    if (q.includes('FROM payouts') && q.includes('awaiting_authorization')) {
      const rows = state.payouts.filter((p) => p.merchant_id === values[0] && p.mode === values[1]);
      const sum = (statuses: string[]) => String(
        rows.filter((p) => statuses.includes(p.status))
          .reduce((acc, p) => acc + Number(p.amount_minor), 0),
      );
      return [{
        reserved: sum(['awaiting_code', 'requested', 'pending_approval', 'approved']),
        awaiting_authorization: sum(['requested', 'pending_approval']),
        processing: sum(['approved', 'processing', 'unknown']),
      }];
    }
    if (q.includes('FROM payouts') && q.includes("source = 'payout_account'")) {
      const reserved = state.payouts
        .filter((p) => p.merchant_id === values[0] && p.mode === values[1]
          && p.source === 'payout_account'
          && ['awaiting_code', 'approved', 'requested', 'pending_approval'].includes(p.status))
        .reduce((acc, p) => acc + Number(p.amount_minor), 0);
      return [{ reserved: String(reserved) }];
    }
    if (q.includes('FROM payouts')) {
      return state.payouts.filter((p) => p.merchant_id === values[0] && p.mode === values[1]);
    }
    if (q.includes('legal_name')) return [{ legal_name: 'Test Ventures Ltd', trading_name: 'Test Ventures' }];
    if (q.includes('FROM merchants')) return [{ status: state.merchantStatus }];
    return [];
  };
  return sql;
}

function provider() {
  return new MockProviderV1({
    providerKey: 'mock', adapterVersion: 'v1', mode: 'test', enabled: true,
    priority: 1, weight: 1, baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
}

async function withApi(
  state: State | null,
  fn: (base: string, keys: { secret: string; publishable: string }, state: State | null) => Promise<void>,
  opts: { sqlThrows?: boolean } = {},
): Promise<void> {
  const secret = mintApiKey('test', 'secret');
  const publishable = mintApiKey('test', 'publishable');
  const keys = new Map([secret, publishable].map((k) => [k.lookupPrefix, {
    key: {
      id: `key_${k.lookupPrefix}`, merchantId: MERCHANT_ID, mode: k.mode,
      keyType: k.keyType, keyHash: k.keyHash, revokedAt: null,
    },
    merchant: { id: MERCHANT_ID, publicId: 'mch_test', status: 'active' },
  }]));
  const identity = {
    async findApiKeyByPrefix(prefix: string) { return keys.get(prefix) ?? null; },
    touchApiKey() {},
  } as unknown as IdentityRepo;
  const payments = {
    async updateChargeStatus() { return { changed: true, previous: 'created' }; },
    async updateAttemptProviderRef() {},
    async updateIntentNextAction() {},
  } as unknown as PaymentsRepo;
  const server = createApiServer({
    port: 0,
    identity,
    payments,
    providers: new Map([['paystack', provider()]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sql: opts.sqlThrows ? (async () => { throw new Error('db down'); }) as any
      : state ? makeSql(state) : undefined,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, { secret: secret.plaintext, publishable: publishable.plaintext }, state);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const auth = (key: string) => ({ authorization: `Bearer ${key}` });

test('GET /v1/account without sql still proves the key, balances null', async () => {
  await withApi(null, async (base, keys) => {
    const res = await fetch(`${base}/v1/account`, { headers: auth(keys.secret) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      merchant_id: 'mch_test', mode: 'test',
      merchant_name: null, balances: null, payout: null,
    });
    // Console writes/reads that need the database refuse plainly.
    for (const [method, path] of [
      ['GET', '/v1/payment_links'], ['GET', '/v1/webhook_endpoints'],
      ['GET', '/v1/webhook_deliveries'], ['GET', '/v1/payout_requests'],
    ] as const) {
      const r = await fetch(`${base}${path}`, { method, headers: auth(keys.secret) });
      assert.equal(r.status, 501, path);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'not_configured');
    }
  });
});

test('GET /v1/account fail-soft when sql errors', async () => {
  await withApi(makeState(), async (base, keys) => {
    const res = await fetch(`${base}/v1/account`, { headers: auth(keys.secret) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { balances: unknown; payout: unknown };
    assert.equal(body.balances, null);
    assert.equal(body.payout, null);
  }, { sqlThrows: true });
});

test('GET /v1/account returns name, balances and payout buckets', async () => {
  const state = makeState({
    payouts: [
      seedPayout({ public_id: 'po_req', amount_minor: '5000', status: 'requested' }),
      seedPayout({ public_id: 'po_app', amount_minor: '7000', status: 'approved' }),
      seedPayout({ public_id: 'po_proc', amount_minor: '3000', status: 'processing' }),
    ],
  });
  await withApi(state, async (base, keys) => {
    const res = await fetch(`${base}/v1/account`, { headers: auth(keys.publishable) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.merchant_id, 'mch_test');
    assert.equal(body.mode, 'test');
    assert.equal(body.merchant_name, 'Test Ventures');
    assert.deepEqual(body.balances, { payable_minor: 20000, payout_minor: 50000, currency: 'GHS' });
    // reserved 12000 (requested+approved); today's 30000 locks
    // 10000 of the payout account (20000 still in payable);
    // available = 50000 - 12000 - 10000.
    const payout = body.payout as Record<string, unknown>;
    assert.equal(payout.available_minor, 28000);
    assert.equal(payout.pending_opens_tomorrow_minor, 30000);
    assert.equal(payout.processing_minor, 10000);
    assert.equal(payout.awaiting_authorization_minor, 5000);
    assert.equal(payout.rule, 'Payouts are next day and need admin authorization.');
    const opens = new Date(payout.opens_at as string);
    assert.equal(opens.getUTCHours(), 0);
    assert.ok(opens.getTime() > Date.now());
  });
});

test('exact /v1/payment_links is API-key authed; slug stays public', async () => {
  await withApi(makeState(), async (base, keys) => {
    const noKey = await fetch(`${base}/v1/payment_links`);
    assert.equal(noKey.status, 401);

    const createdRes = await fetch(`${base}/v1/payment_links`, {
      method: 'POST',
      headers: { ...auth(keys.secret), 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Console Product', amount_minor: 12000 }),
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as { slug: string; title: string; amount_minor: number };
    assert.match(created.slug, /^console-product-[a-z0-9]{6}$/);
    assert.equal(created.amount_minor, 12000);

    const listRes = await fetch(`${base}/v1/payment_links`, { headers: auth(keys.secret) });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as { data: Array<{ slug: string }> };
    assert.deepEqual(
      list.data.map((l) => l.slug).sort(),
      [created.slug, 'school-fees-abc123'].sort(),
    );

    // Publishable key cannot create.
    const pkCreate = await fetch(`${base}/v1/payment_links`, {
      method: 'POST',
      headers: { ...auth(keys.publishable), 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' }),
    });
    assert.equal(pkCreate.status, 401);

    // Public slug route untouched, no key.
    const pub = await fetch(`${base}/v1/payment_links/school-fees-abc123`);
    assert.equal(pub.status, 200);
    assert.equal(((await pub.json()) as { merchant_name: string }).merchant_name, 'Test Ventures');
  });
});

test('webhook endpoints and deliveries list only own merchant+mode', async () => {
  await withApi(makeState(), async (base, keys) => {
    const epRes = await fetch(`${base}/v1/webhook_endpoints`, { headers: auth(keys.secret) });
    assert.equal(epRes.status, 200);
    const eps = (await epRes.json()) as { data: Array<Record<string, unknown>> };
    assert.deepEqual(eps.data.map((e) => e.id), ['ep-own', 'ep-disabled']);
    assert.equal(eps.data[0].active, true);
    assert.equal(eps.data[1].active, false);
    assert.deepEqual(eps.data[0].events, ['payment_intent.succeeded']);
    assert.equal(eps.data[0].secret_last_four, 'ab12');
    assert.ok(!('secret' in eps.data[0]));

    const dlRes = await fetch(`${base}/v1/webhook_deliveries`, { headers: auth(keys.secret) });
    assert.equal(dlRes.status, 200);
    const dls = (await dlRes.json()) as { data: Array<Record<string, unknown>> };
    assert.equal(dls.data.length, 1);
    assert.equal(dls.data[0].id, 'dl-own');
    assert.equal(dls.data[0].event_type, 'payment_intent.succeeded');
    assert.equal(dls.data[0].attempts, 1);
    assert.equal(dls.data[0].last_status, 200);
    assert.equal(dls.data[0].dead_at, null);
  });
});

test('payout request reserves as awaiting_authorization, never sends', async () => {
  const state = makeState({ payableMinor: 0, payoutMinor: 50000, todayCollectedMinor: 0 });
  await withApi(state, async (base, keys) => {
    const res = await fetch(`${base}/v1/payout_requests`, {
      method: 'POST',
      headers: { ...auth(keys.secret), 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 10000, account: '0244123456', account_name: 'Ama Serwaa', network: 'MTN' }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.match(body.id as string, /^po_/);
    assert.equal(body.status, 'awaiting_authorization');
    assert.equal(body.amount_minor, 10000);
    assert.equal(body.currency, 'GHS');
    assert.ok(Math.abs(Date.now() - new Date(body.eligible_at as string).getTime()) < 60_000);
    assert.match(body.message as string, /awaiting admin authorization/);

    assert.equal(state.payouts.length, 1);
    const row = state.payouts[0];
    assert.equal(row.status, 'requested');
    assert.equal(row.source, 'payout_account');
    assert.equal(row.provider_key, 'paystack');
    assert.equal(row.requested_by, null);

    // The reservation now counts: only 40000 more can be requested.
    const tooMuch = await fetch(`${base}/v1/payout_requests`, {
      method: 'POST',
      headers: { ...auth(keys.secret), 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 50000, account: '0244123456', network: 'MTN' }),
    });
    assert.equal(tooMuch.status, 400);
    assert.equal(((await tooMuch.json()) as { error: { code: string } }).error.code, 'insufficient_payout_balance');
    assert.equal(state.payouts.length, 1);

    // Validation gates.
    for (const bad of [
      { amount_minor: 0, account: '0244123456', network: 'MTN' },
      { amount_minor: 100, account: '0244123456', network: 'VODAFONE' },
      { amount_minor: 100, network: 'MTN' },
      { amount_minor: 100, account: '0244123456', network: 'MTN', currency: 'NGN' },
    ]) {
      const r = await fetch(`${base}/v1/payout_requests`, {
        method: 'POST',
        headers: { ...auth(keys.secret), 'content-type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    // Publishable key cannot request.
    const pk = await fetch(`${base}/v1/payout_requests`, {
      method: 'POST',
      headers: { ...auth(keys.publishable), 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 100, account: '0244123456', network: 'MTN' }),
    });
    assert.equal(pk.status, 401);

    const listRes = await fetch(`${base}/v1/payout_requests`, { headers: auth(keys.secret) });
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as { data: Array<Record<string, unknown>> };
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].status, 'awaiting_authorization');
    assert.equal(list.data[0].destination_account, '••••56');
    assert.equal(list.data[0].destination_name, 'Ama Serwaa');
    assert.equal(list.data[0].amount_minor, 10000);
  });
});

test('payout request needing today\'s money is eligible tomorrow', async () => {
  const state = makeState({ payableMinor: 0, payoutMinor: 50000, todayCollectedMinor: 50000 });
  await withApi(state, async (base, keys) => {
    const res = await fetch(`${base}/v1/payout_requests`, {
      method: 'POST',
      headers: { ...auth(keys.secret), 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 10000, account: '0244123456', network: 'TELECEL' }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { eligible_at: string; message: string; status: string };
    assert.equal(body.status, 'awaiting_authorization');
    const eligible = new Date(body.eligible_at);
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    tomorrow.setUTCHours(0, 0, 0, 0);
    assert.equal(eligible.toISOString(), tomorrow.toISOString());
    assert.match(body.message, /opens for payout/);
  });
});

test('payout request refused for a non-active merchant', async () => {
  const state = makeState({ merchantStatus: 'suspended', payableMinor: 0, todayCollectedMinor: 0 });
  await withApi(state, async (base, keys) => {
    const res = await fetch(`${base}/v1/payout_requests`, {
      method: 'POST',
      headers: { ...auth(keys.secret), 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 100, account: '0244123456', network: 'MTN' }),
    });
    assert.equal(res.status, 403);
    assert.equal(state.payouts.length, 0);
  });
});
