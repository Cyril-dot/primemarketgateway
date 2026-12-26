/**
 * Payment link tests.
 *
 * A real HTTP server on an ephemeral port; repos, provider and the
 * SQL layer are fakes, so no database is needed. The SQL fake is a
 * tagged-template stand-in that implements just the payment_links
 * statements the routes issue, against an in-memory table — enough
 * to prove routing, validation, merchant scoping and that paying a
 * link runs the one true intent-creation path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { createApiServer } from '@primemarketpay/api';
import { MockProviderV1 } from '@primemarketpay/provider-mock';
import { hashToken } from '@primemarketpay/identity';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MERCHANT = '22222222-2222-4222-8222-222222222222';

interface LinkRow {
  id: string;
  merchant_id: string;
  slug: string;
  title: string;
  description: string | null;
  amount_minor: string | null;
  currency: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

function provider() {
  return new MockProviderV1({
    providerKey: 'mock',
    adapterVersion: 'v1',
    mode: 'test',
    enabled: true,
    priority: 1,
    weight: 1,
    baseUrl: 'https://mock.local',
    credentials: { callbackToken: 'tok' },
  });
}

function makeSql(links: LinkRow[], merchantStatus: string) {
  let seq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ? ').replace(/\s+/g, ' ');
    // This fake emulates a fully migrated database: existence probes
    // (platform pre-migration guards) answer yes.
    if (q.includes('information_schema')) return [{ ok: 1 }];
    if (q.includes('platform_settings')) return [];
    if (q.includes('FROM payment_links') && q.includes('JOIN merchants')) {
      const slug = values[0] as string;
      const row = links.find((l) => l.slug === slug);
      if (!row) return [];
      return [{
        ...row,
        merchant_public_id: 'mch_test',
        merchant_status: merchantStatus,
        merchant_name: 'Test Ventures',
      }];
    }
    if (q.includes('INSERT INTO payment_links')) {
      const [merchantId, slug, title, description, amount] = values as [string, string, string, string | null, number | null];
      if (links.some((l) => l.slug === slug)) throw new Error('duplicate key value violates unique constraint');
      const row: LinkRow = {
        id: `33333333-3333-4333-8333-${String(++seq).padStart(12, '0')}`,
        merchant_id: merchantId, slug, title, description,
        amount_minor: amount === null ? null : String(amount),
        currency: 'GHS', is_active: true,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      links.push(row);
      return [row];
    }
    if (q.includes('UPDATE payment_links') && q.includes('is_active = false')) {
      const [id, merchantId] = values as [string, string];
      const row = links.find((l) => l.id === id && l.merchant_id === merchantId);
      if (!row) return [];
      row.is_active = false;
      return [{ id: row.id }];
    }
    if (q.includes('UPDATE payment_links')) {
      const [title, descUndef, desc, amtUndef, amt, isActive, id, merchantId] =
        values as [string | null, boolean, string | null, boolean, number | null, boolean | null, string, string];
      const row = links.find((l) => l.id === id && l.merchant_id === merchantId);
      if (!row) return [];
      if (title !== null) row.title = title;
      if (!descUndef) row.description = desc;
      if (!amtUndef) row.amount_minor = amt === null ? null : String(amt);
      if (isActive !== null) row.is_active = isActive;
      return [row];
    }
    if (q.includes('FROM payment_links')) {
      const [merchantId] = values as [string];
      return links.filter((l) => l.merchant_id === merchantId);
    }
    return [];
  };
  return sql;
}

function fakes(merchantStatus = 'active') {
  const links: LinkRow[] = [
    {
      id: '44444444-4444-4444-8444-444444444444', merchant_id: MERCHANT_ID,
      slug: 'school-fees-abc123', title: 'School Fees', description: 'Term 1',
      amount_minor: '25000', currency: 'GHS', is_active: true,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
    {
      id: '55555555-5555-4555-8555-555555555555', merchant_id: MERCHANT_ID,
      slug: 'donations-def456', title: 'Donations', description: null,
      amount_minor: null, currency: 'GHS', is_active: true,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
    {
      id: '66666666-6666-4666-8666-666666666666', merchant_id: MERCHANT_ID,
      slug: 'old-link-ghi789', title: 'Old', description: null,
      amount_minor: '1000', currency: 'GHS', is_active: false,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
  ];
  const idem = new Map<string, { hash: string; status?: number; body?: unknown; done: boolean }>();
  const created: Array<Record<string, unknown>> = [];

  const identity = {
    async findApiKeyByPrefix() { return null; },
    touchApiKey() {},
    async claimIdempotencyKey(_m: string, key: string, _mode: string, hash: string) {
      const existing = idem.get(key);
      if (!existing) {
        idem.set(key, { hash, done: false });
        return { outcome: 'proceed' as const };
      }
      if (existing.hash !== hash) return { outcome: 'conflict' as const, reason: 'different body' };
      if (existing.done) return { outcome: 'replay' as const, status: existing.status!, body: existing.body };
      return { outcome: 'in_flight' as const };
    },
    async completeIdempotencyKey(_m: string, key: string, _mode: string, status: number, body: unknown) {
      const e = idem.get(key)!;
      idem.set(key, { ...e, status, body, done: true });
    },
    async releaseIdempotencyKey(_m: string, key: string) { idem.delete(key); },
  } as unknown as IdentityRepo;

  const payments = {
    async createIntentWithCharge(input: Record<string, unknown>) {
      created.push(input);
      const n = created.length;
      return {
        intentId: `iu${n}`, chargeId: `cu${n}`,
        intentPublicId: `pi_test${n}`, chargePublicId: `chg_test${n}`,
        clientSecret: 'cs_test_secret',
      };
    },
    async updateChargeStatus() { return { changed: true, previous: 'created' }; },
    async updateAttemptProviderRef() {},
    async updateIntentNextAction() {},
  } as unknown as PaymentsRepo;

  const sql = makeSql(links, merchantStatus);
  const otherHash = hashToken('other-token');
  const sessions = {
    async resolve(hash: string) {
      return hash === otherHash
        ? { kind: 'merchant', userId: 'u2', merchantId: OTHER_MERCHANT }
        : { kind: 'merchant', userId: 'u1', merchantId: MERCHANT_ID };
    },
    async touch() {},
  };

  return { identity, payments, sql, sessions, created, links };
}

async function withApi(
  merchantStatus: string,
  fn: (base: string, f: ReturnType<typeof fakes>) => Promise<void>,
): Promise<void> {
  const f = fakes(merchantStatus);
  const server = createApiServer({
    port: 0,
    identity: f.identity,
    payments: f.payments,
    sql: f.sql,
    providers: new Map([['paystack', provider()]]),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
    log: () => {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    meDeps: { sessions: f.sessions, identity: f.identity, sql: f.sql, log: () => {} } as any,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, f);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const COOKIE = { cookie: 'primemarketpay_session=test-token' };

function pay(base: string, slug: string, body: unknown, idem?: string) {
  return fetch(`${base}/v1/payment_links/${slug}/pay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(idem ? { 'idempotency-key': idem } : {}) },
    body: JSON.stringify(body),
  });
}

test('public info shows an active fixed link, hides inactive and unknown alike', async () => {
  await withApi('active', async (base) => {
    const ok = await fetch(`${base}/v1/payment_links/school-fees-abc123`);
    assert.equal(ok.status, 200);
    const view = (await ok.json()) as { merchant_name: string; amount_minor: number };
    assert.equal(view.merchant_name, 'Test Ventures');
    assert.equal(view.amount_minor, 25000);

    for (const slug of ['old-link-ghi789', 'never-existed-zzz']) {
      const res = await fetch(`${base}/v1/payment_links/${slug}`);
      assert.equal(res.status, 404, slug);
    }
  });
});

test('paying an open link creates an intent through the shared path, tagged as a link payment', async () => {
  await withApi('active', async (base, f) => {
    const res = await pay(base, 'donations-def456', { phone: '0536064739', network: 'MTN', amount_minor: 5000 }, 'link-idem-1');
    assert.equal(res.status, 201);
    const body = (await res.json()) as { id: string; client_secret: string };
    assert.equal(body.id, 'pi_test1');
    assert.equal(body.client_secret, 'cs_test_secret');
    assert.equal(f.created.length, 1);
    const input = f.created[0] as unknown as { amountMinor: bigint; pinnedPrimeMarketPayFeeMinor?: bigint; reference: string; customerMsisdn: string };
    // Stored GROSSED since the 2026-10-14 customer-fee model (rate
    // 3% by owner order 2026-11-27): a ₵50 link payment stores ₵51.50 with the
    // ₵1.50 customer fee pinned — the customer is charged 5150 (at
    // settlement the merchant is credited 4950: the request minus
    // the 1% settlement deduction).
    assert.equal(input.amountMinor, 5150n);
    assert.equal(input.pinnedPrimeMarketPayFeeMinor, 150n);
    assert.equal(input.customerMsisdn, '0536064739');
    // The reference prefix is the durable tag: it is what the charge
    // row carries, so link payments are identifiable in reporting.
    assert.match(input.reference, /^plink_donations-def456_/);
  });
});

test('a fixed link refuses a different amount and accepts its own', async () => {
  await withApi('active', async (base) => {
    const wrong = await pay(base, 'school-fees-abc123', { phone: '0244123456', network: 'MTN', amount_minor: 100 }, 'link-idem-2');
    assert.equal(wrong.status, 400);
    assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, 'amount_mismatch');

    const right = await pay(base, 'school-fees-abc123', { phone: '0244123456', network: 'TELECEL' }, 'link-idem-3');
    assert.equal(right.status, 201);
  });
});

test('pay validation: idempotency key, phone, network, minimum amount', async () => {
  await withApi('active', async (base) => {
    const noKey = await pay(base, 'donations-def456', { phone: '0244123456', network: 'MTN', amount_minor: 500 });
    assert.equal(noKey.status, 400);
    assert.equal(((await noKey.json()) as { error: { code: string } }).error.code, 'idempotency_key_required');

    const badPhone = await pay(base, 'donations-def456', { phone: '123', network: 'MTN', amount_minor: 500 }, 'k1');
    assert.equal(badPhone.status, 400);

    const badNet = await pay(base, 'donations-def456', { phone: '0244123456', network: 'VODAFONE', amount_minor: 500 }, 'k2');
    assert.equal(badNet.status, 400);

    const tooSmall = await pay(base, 'donations-def456', { phone: '0244123456', network: 'MTN', amount_minor: 50 }, 'k3');
    assert.equal(tooSmall.status, 400);
    assert.equal(((await tooSmall.json()) as { error: { code: string } }).error.code, 'invalid_amount');

    const atAlias = await pay(base, 'donations-def456', { phone: '0261234567', network: 'AT', amount_minor: 500 }, 'k4');
    assert.equal(atAlias.status, 201);
  });
});

test('a suspended merchant link answers 503, not a charge', async () => {
  await withApi('suspended', async (base, f) => {
    const res = await pay(base, 'donations-def456', { phone: '0244123456', network: 'MTN', amount_minor: 500 }, 'k9');
    assert.equal(res.status, 503);
    assert.equal(f.created.length, 0);
  });
});

test('dashboard CRUD: create, list, patch, deactivate — scoped to the session merchant', async () => {
  await withApi('active', async (base, f) => {
    const createdRes = await fetch(`${base}/v1/me/payment_links`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({ title: 'New Product', amount_minor: 12000 }),
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as { id: string; slug: string; amount_minor: number };
    assert.match(created.slug, /^new-product-[a-z0-9]{6}$/);
    assert.equal(created.amount_minor, 12000);

    const list = (await (await fetch(`${base}/v1/me/payment_links`, { headers: COOKIE })).json()) as { data: unknown[] };
    assert.equal(list.data.length, 4);

    const patched = (await (await fetch(`${base}/v1/me/payment_links/${created.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({ amount_minor: 15000 }),
    })).json()) as { amount_minor: number };
    assert.equal(patched.amount_minor, 15000);

    // Another merchant's session cannot touch this link: the queries
    // scope by the session's merchant, so the row is simply not found
    // and its title survives the attempt untouched.
    const foreign = await fetch(`${base}/v1/me/payment_links/${created.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', cookie: 'primemarketpay_session=other-token' },
      body: JSON.stringify({ title: 'Hijack' }),
    });
    assert.equal(foreign.status, 404);
    assert.equal(f.links.find((l) => l.id === created.id)?.title, 'New Product');

    const del = await fetch(`${base}/v1/me/payment_links/${created.id}`, { method: 'DELETE', headers: COOKIE });
    assert.equal(del.status, 200);
    const gone = await fetch(`${base}/v1/payment_links/${created.slug}`);
    assert.equal(gone.status, 404);
    assert.equal(f.links.find((l) => l.id === created.id)?.is_active, false);
  });
});
