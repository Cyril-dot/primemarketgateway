/**
 * Merchant profile tests — PATCH /v1/me/profile and the profile
 * fields on GET /v1/me.
 *
 * A real HTTP server on an ephemeral port; the session repo and
 * the SQL layer are fakes, so no database is needed. The SQL fake
 * is a tagged-template stand-in that implements just the profile
 * statements the routes issue, against in-memory rows — enough to
 * prove routing, validation, role gating and persistence.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { handleMeRoutes } from '@primemarketpay/api';
import { hashToken } from '@primemarketpay/identity';

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'profile-test-token';

function fakes(role: string | null) {
  const merchant: Record<string, string | null> = {
    public_id: 'mch_test123',
    legal_name: 'Old Ventures Ltd',
    trading_name: null,
    business_reg_number: null,
    tin: null,
    country: 'GH',
    status: 'active',
    rolling_reserve_bps: '0',
    settlement_delay_days: '1',
    daily_cap: null,
    per_txn: null,
    kyb_reject_reason: null,
    suspended_reason: null,
  };
  const user: Record<string, string | null> = {
    email: 'owner@oldventures.example',
    full_name: 'Old Name',
    phone: null,
    role: role ?? 'owner',
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('UPDATE merchant_users SET full_name')) { user.full_name = values[0]; return []; }
    if (q.includes('UPDATE merchant_users SET phone')) { user.phone = values[0]; return []; }
    if (q.includes('UPDATE merchants SET legal_name')) { merchant.legal_name = values[0]; return []; }
    if (q.includes('UPDATE merchants SET trading_name')) { merchant.trading_name = values[0]; return []; }
    if (q.includes('UPDATE merchants SET business_reg_number')) { merchant.business_reg_number = values[0]; return []; }
    if (q.includes('UPDATE merchants SET tin')) { merchant.tin = values[0]; return []; }
    if (q.includes('FROM merchants WHERE id')) return [merchant];
    if (q.includes('FROM merchant_users WHERE id')) return [user];
    if (q.includes('FROM charges')) return [{ succeeded: '0', failed: '0', unresolved: '0', total: '0' }];
    return [];
  };

  const sessions = {
    async resolve(hash: string) {
      if (role === null) return null;
      if (hash !== hashToken(TOKEN)) return null;
      return { kind: 'merchant', userId: USER_ID, merchantId: MERCHANT_ID, role };
    },
    async touch() {},
  };

  return { merchant, user, sql, sessions };
}

async function withApi(
  role: string | null,
  fn: (base: string, f: ReturnType<typeof fakes>) => Promise<void>,
): Promise<void> {
  const f = fakes(role);
  const deps = {
    sessions: f.sessions,
    identity: {},
    sql: f.sql,
    log: () => {},
  } as unknown as Parameters<typeof handleMeRoutes>[3];

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleMeRoutes(req, res, path, deps)
      .then((handled) => {
        if (!handled) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{}');
        }
      })
      .catch((e) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e) }));
      });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, f);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const COOKIE = { cookie: `primemarketpay_session=${TOKEN}` };

function patchProfile(base: string, body: unknown, headers: Record<string, string> = COOKIE) {
  return fetch(`${base}/v1/me/profile`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('GET /v1/me carries the editable profile fields and the user block', async () => {
  await withApi('owner', async (base) => {
    const res = await fetch(`${base}/v1/me`, { headers: COOKIE });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      merchant: { name: string; tradingName: string | null; country: string };
      user: { email: string; fullName: string | null; role: string } | null;
    };
    assert.equal(body.merchant.name, 'Old Ventures Ltd');
    assert.equal(body.merchant.tradingName, null);
    assert.equal(body.merchant.country, 'GH');
    assert.equal(body.user?.email, 'owner@oldventures.example');
    assert.equal(body.user?.fullName, 'Old Name');
    assert.equal(body.user?.role, 'owner');
  });
});

test('owner can update every profile field and it persists', async () => {
  await withApi('owner', async (base, f) => {
    const res = await patchProfile(base, {
      full_name: 'Ama Serwaa',
      phone: '024 412 3456',
      legal_name: 'Serwaa Ventures Ltd',
      trading_name: 'Serwaa Mart',
      business_reg_number: 'CS123456789',
      tin: 'C0012345678',
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      merchant: { name: string; tradingName: string | null; businessRegNumber: string | null; tin: string | null };
      user: { fullName: string | null; phone: string | null } | null;
    };
    assert.equal(body.merchant.name, 'Serwaa Ventures Ltd');
    assert.equal(body.merchant.tradingName, 'Serwaa Mart');
    assert.equal(body.merchant.businessRegNumber, 'CS123456789');
    assert.equal(body.merchant.tin, 'C0012345678');
    assert.equal(body.user?.fullName, 'Ama Serwaa');
    assert.equal(body.user?.phone, '024 412 3456');
    assert.equal(f.merchant.legal_name, 'Serwaa Ventures Ltd');
    assert.equal(f.user.full_name, 'Ama Serwaa');

    const again = await fetch(`${base}/v1/me`, { headers: COOKIE });
    const view = (await again.json()) as { merchant: { name: string } };
    assert.equal(view.merchant.name, 'Serwaa Ventures Ltd');
  });
});

test('optional fields can be cleared with an empty string', async () => {
  await withApi('admin', async (base, f) => {
    f.merchant.trading_name = 'Old Trading';
    const res = await patchProfile(base, { trading_name: '' });
    assert.equal(res.status, 200);
    assert.equal(f.merchant.trading_name, null);
  });
});

test('non-owner roles can edit their own name but not business details', async () => {
  await withApi('finance', async (base) => {
    const own = await patchProfile(base, { full_name: 'Finance Person' });
    assert.equal(own.status, 200);

    const biz = await patchProfile(base, { legal_name: 'Hostile Takeover Ltd' });
    assert.equal(biz.status, 403);
    const err = (await biz.json()) as { error: { code: string } };
    assert.equal(err.error.code, 'profile_forbidden');
  });
});

test('validation: empty update, blank required field, bad phone, oversized value', async () => {
  await withApi('owner', async (base) => {
    const empty = await patchProfile(base, {});
    assert.equal(empty.status, 400);
    assert.equal(((await empty.json()) as { error: { code: string } }).error.code, 'empty_update');

    const blank = await patchProfile(base, { legal_name: '   ' });
    assert.equal(blank.status, 400);
    assert.equal(((await blank.json()) as { error: { code: string } }).error.code, 'invalid_profile');

    const phone = await patchProfile(base, { phone: 'not-a-number' });
    assert.equal(phone.status, 400);

    const huge = await patchProfile(base, { legal_name: 'x'.repeat(161) });
    assert.equal(huge.status, 400);

    const wrongType = await patchProfile(base, { legal_name: 42 });
    assert.equal(wrongType.status, 400);
  });
});

test('unauthenticated requests are refused', async () => {
  await withApi(null, async (base) => {
    const res = await patchProfile(base, { full_name: 'Nobody' }, {});
    assert.equal(res.status, 401);
  });
});
