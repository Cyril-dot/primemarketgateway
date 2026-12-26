/**
 * Admin-set commission rates (owner order, 2026-12-26; migration 044).
 *
 * "The percentage/commission percentage is set by the admin" — the
 * four rates that used to be hard-coded constants (1% collection,
 * 5% withdrawal commission, 3% customer fee, 2% payout platform
 * fee) now live on platform_settings, seeded with exactly those
 * values. Pinned here:
 *
 *   1. defaults are byte-identical to the old constants, and reads
 *      fail soft to them pre-migration;
 *   2. a rate change prices NEW transactions at the new rate while
 *      a charge stamped under the old rate settles at its stamp;
 *   3. zero rates are honoured everywhere;
 *   4. invalid rates (negative / over 20% / non-integer) are
 *      rejected plainly, in the db helper and at the admin API;
 *   5. GET /v1/rates is public and carries bps + percent;
 *   6. the admin commission endpoints require an admin session
 *      with the settings capability.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  DEFAULT_COLLECTION_FEE_BPS,
  DEFAULT_CUSTOMER_FEE_BPS,
  DEFAULT_PAYOUT_PLATFORM_FEE_BPS,
  DEFAULT_WITHDRAWAL_COMMISSION_BPS,
  DEFAULT_COMMISSION_RATES,
  calculatePayoutSplit,
  customerFeeMinor,
  getCommissionRates,
  pinnedSettlementFees,
  resolveSettlementFeeConfig,
  resolveWithdrawalCommissionBps,
  updateCommissionRates,
  validateCommissionRates,
} from '@primemarketpay/db';
import { createApiServer, handleAuthRoutes } from '@primemarketpay/api';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';
import type { IdentityRepo, PaymentsRepo } from '@primemarketpay/db';

/* ------------------------------------------------------------------ *
 * Stateful fake platform_settings
 * ------------------------------------------------------------------ */

interface RatesRow {
  collection_fee_bps: number | null;
  withdrawal_commission_bps: number | null;
  customer_fee_bps: number | null;
  payout_platform_fee_bps: number | null;
}

function fakeSettingsSql(opts: { row?: RatesRow | null; columnsMissing?: boolean } = {}) {
  const state = {
    row: opts.row === undefined
      ? { collection_fee_bps: 100, withdrawal_commission_bps: 500, customer_fee_bps: 300, payout_platform_fee_bps: 200 }
      : opts.row,
    columnsMissing: opts.columnsMissing ?? false,
    audit: [] as Array<{ adminId: unknown; metadata: string }>,
    updatedBy: null as unknown,
  };

  const execute = (q: string, values: unknown[]): unknown[] => {
    if (q.includes('collection_fee_bps') && q.includes('SELECT')) {
      if (state.columnsMissing) throw new Error('column "collection_fee_bps" does not exist');
      return state.row ? [{ ...state.row }] : [];
    }
    if (q.includes('UPDATE platform_settings')) {
      if (state.columnsMissing) throw new Error('column "collection_fee_bps" does not exist');
      state.row = {
        collection_fee_bps: values[0] as number,
        withdrawal_commission_bps: values[1] as number,
        customer_fee_bps: values[2] as number,
        payout_platform_fee_bps: values[3] as number,
      };
      state.updatedBy = values[4];
      return [];
    }
    if (q.includes('INSERT INTO audit_log')) {
      state.audit.push({ adminId: values[0], metadata: String(values[1]) });
      return [];
    }
    return [];
  };

  // Neon-shaped: the tag returns a LAZY thenable carrying its
  // parts, so both `await sql\`...\`` and
  // `sql.transaction([sql\`...\`])` work — and a query handed to
  // transaction() does not also execute on its own.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join(' ');
    return {
      q,
      values,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      then: (resolve: any, reject: any) =>
        Promise.resolve().then(() => execute(q, values)).then(resolve, reject),
    };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sql.transaction = async (queries: any[]) => {
    const out = [];
    for (const query of queries) out.push(execute(query.q, query.values));
    return out;
  };
  return { sql, state };
}

/* ------------------------------------------------------------------ *
 * Defaults + fail-soft reads
 * ------------------------------------------------------------------ */

test('defaults: collection removed (0), withdrawal 5%, customer default 3%, payout 2%', () => {
  assert.equal(DEFAULT_COLLECTION_FEE_BPS, 0);
  assert.equal(DEFAULT_WITHDRAWAL_COMMISSION_BPS, 500);
  assert.equal(DEFAULT_CUSTOMER_FEE_BPS, 300);
  assert.equal(DEFAULT_PAYOUT_PLATFORM_FEE_BPS, 200);
  assert.deepEqual(DEFAULT_COMMISSION_RATES, {
    collectionFeeBps: 0,
    withdrawalCommissionBps: 500,
    customerFeeBps: 300,
    payoutPlatformFeeBps: 200,
  });
});

test('getCommissionRates reads the stored admin rates fresh', async () => {
  const { sql, state } = fakeSettingsSql();
  assert.deepEqual(await getCommissionRates(sql), DEFAULT_COMMISSION_RATES);
  state.row = { collection_fee_bps: 250, withdrawal_commission_bps: 400, customer_fee_bps: 0, payout_platform_fee_bps: 350 };
  assert.deepEqual(await getCommissionRates(sql), {
    collectionFeeBps: 0, // stored 250 ignored — collection removed
    withdrawalCommissionBps: 400,
    customerFeeBps: 0,
    payoutPlatformFeeBps: 350,
  });
});

test('getCommissionRates fails soft to the defaults pre-migration and on a missing row', async () => {
  const missing = fakeSettingsSql({ columnsMissing: true });
  assert.deepEqual(await getCommissionRates(missing.sql), DEFAULT_COMMISSION_RATES);
  const noRow = fakeSettingsSql({ row: null });
  assert.deepEqual(await getCommissionRates(noRow.sql), DEFAULT_COMMISSION_RATES);
});

test('a NULL or out-of-range stored rate falls back per-rate, never to a guess', async () => {
  const { sql } = fakeSettingsSql({
    row: { collection_fee_bps: null, withdrawal_commission_bps: 99_999, customer_fee_bps: -5, payout_platform_fee_bps: 150 },
  });
  assert.deepEqual(await getCommissionRates(sql), {
    collectionFeeBps: 0,
    withdrawalCommissionBps: 500,
    customerFeeBps: 300,
    payoutPlatformFeeBps: 150,
  });
});

/* ------------------------------------------------------------------ *
 * Validation + update + audit
 * ------------------------------------------------------------------ */

test('validateCommissionRates accepts 0–2000 whole bps and rejects the rest plainly', () => {
  assert.equal(validateCommissionRates({ collectionFeeBps: 0 }), null);
  assert.equal(validateCommissionRates({ collectionFeeBps: 2000 }), null);
  assert.match(validateCommissionRates({ collectionFeeBps: -1 })!, /collection_fee_bps.*0 and 2000/);
  assert.match(validateCommissionRates({ withdrawalCommissionBps: 2001 })!, /withdrawal_commission_bps/);
  assert.match(validateCommissionRates({ customerFeeBps: 1.5 })!, /customer_fee_bps/);
  assert.match(validateCommissionRates({ payoutPlatformFeeBps: Number.NaN })!, /payout_platform_fee_bps/);
});

test('updateCommissionRates saves a partial patch, stamps updated_by and writes the audit row', async () => {
  const { sql, state } = fakeSettingsSql();
  const saved = await updateCommissionRates(sql, { collectionFeeBps: 250, customerFeeBps: 500 }, 'admin-1');
  assert.deepEqual(saved, { ...DEFAULT_COMMISSION_RATES, collectionFeeBps: 0, customerFeeBps: 500 });
  assert.equal(state.row?.collection_fee_bps, 0, 'collection heals to zero, supplied value ignored');
  assert.equal(state.row?.withdrawal_commission_bps, 500, 'unsupplied rates keep their values');
  assert.equal(state.updatedBy, 'admin-1');
  assert.equal(state.audit.length, 1);
  const metadata = JSON.parse(state.audit[0].metadata) as { before: unknown; after: unknown };
  assert.deepEqual(metadata.before, DEFAULT_COMMISSION_RATES);
  assert.deepEqual(metadata.after, saved);
  // And the next fresh read sees the new rate immediately.
  assert.equal((await getCommissionRates(sql)).collectionFeeBps, 0);
  assert.equal((await getCommissionRates(sql)).customerFeeBps, 500);
});

test('updateCommissionRates rejects invalid rates before touching the row', async () => {
  const { sql, state } = fakeSettingsSql();
  await assert.rejects(() => updateCommissionRates(sql, { collectionFeeBps: -100 }, 'admin-1'), /between 0 and 2000/);
  await assert.rejects(() => updateCommissionRates(sql, { customerFeeBps: 2500 }, 'admin-1'), /between 0 and 2000/);
  assert.equal(state.row?.collection_fee_bps, 100, 'nothing was saved');
  assert.equal(state.audit.length, 0);
});

/* ------------------------------------------------------------------ *
 * Money maths at new / zero / stamped rates
 * ------------------------------------------------------------------ */

test('per-merchant customer fee: custom 5% prompts 105, merchant credited full 100', () => {
  const fee = customerFeeMinor(10_000n, 500);
  assert.equal(fee, 500n);
  const fees = pinnedSettlementFees(10_000n + fee, fee, 0);
  assert.equal(fees.primemarketpayMinor, 500n);
  assert.equal(fees.gatewayMinor, 0n, 'no collection deduction');
  assert.equal(10_500n - fees.primemarketpayMinor - fees.gatewayMinor, 10_000n);
  const dFee = customerFeeMinor(10_000n, 300);
  const dFees = pinnedSettlementFees(10_300n, dFee, 0);
  assert.equal(10_300n - dFees.primemarketpayMinor - dFees.gatewayMinor, 10_000n);
});

test('a charge stamped under the old rate settles at its stamp after the rate changes', () => {
  // Created at the defaults (₵103 charged, ₵3 pin, 1% stamp), then
  // the admin raises collection to 2.5% — this charge still settles
  // at 1%: ₵99 lands, exactly as created.
  const fees = pinnedSettlementFees(10_300n, 300n, 100);
  assert.equal(fees.gatewayMinor, 100n);
  assert.equal(10_300n - fees.primemarketpayMinor - fees.gatewayMinor, 9_900n);
  // The unpinned legacy path prices from the stamp the same way,
  // and a hostile base config still cannot put a platform fee or
  // reserve into settlement.
  const cfg = resolveSettlementFeeConfig(
    { primemarketpayBps: 700, gatewayBps: 999, reserveBps: 500 },
    { primemarketpayBps: 300, reserveBps: 250 },
    250,
  );
  assert.deepEqual(cfg, { primemarketpayBps: 0, gatewayBps: 250, reserveBps: 0 });
});

test('zero rates are honoured: no customer fee, no collection deduction, no payout fees', () => {
  assert.equal(customerFeeMinor(10_000n, 0), 0n);
  const fees = pinnedSettlementFees(10_000n, 0n, 0);
  assert.deepEqual(fees, { primemarketpayMinor: 0n, gatewayMinor: 0n, reserveMinor: 0n });
  const split = calculatePayoutSplit(10_000n, { bps: 0, platformFeeBps: 0 });
  assert.equal(split.totalFeeMinor, 0n);
  assert.equal(split.netMinor, 10_000n);
});

test('the payout platform fee follows the admin rate and still stacks on a 0% commission', () => {
  const split = calculatePayoutSplit(100_000n, { bps: 0, platformFeeBps: 350 });
  assert.equal(split.commissionMinor, 0n);
  assert.equal(split.platformFeeMinor, 3_500n);
  assert.equal(split.netMinor, 96_500n);
});

test('withdrawal resolution: override > requested > admin platform rate > default', () => {
  assert.equal(resolveWithdrawalCommissionBps({ overrideBps: 300, requestedBps: 150, platformBps: 400 }), 300);
  assert.equal(resolveWithdrawalCommissionBps({ requestedBps: 150, platformBps: 400 }), 150);
  assert.equal(resolveWithdrawalCommissionBps({ platformBps: 400 }), 400);
  assert.equal(resolveWithdrawalCommissionBps({ platformBps: 0 }), 0, 'an admin platform rate of 0 is final');
  assert.equal(resolveWithdrawalCommissionBps({}), 500);
});

/* ------------------------------------------------------------------ *
 * Public rates endpoint
 * ------------------------------------------------------------------ */

async function withApi(sql: unknown, fn: (base: string) => Promise<void>): Promise<void> {
  const server = createApiServer({
    port: 0,
    mode: 'live',
    identity: {} as IdentityRepo,
    payments: {} as PaymentsRepo,
    providers: new Map() as never,
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://primemarketgateway.onrender.com',
    sql,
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

test('GET /v1/rates is public and carries every rate in bps and percent', async () => {
  const { sql, state } = fakeSettingsSql();
  state.row = { collection_fee_bps: 250, withdrawal_commission_bps: 400, customer_fee_bps: 150, payout_platform_fee_bps: 0 };
  await withApi(sql, async (base) => {
    const res = await fetch(`${base}/v1/rates`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, number>;
    assert.equal(body.collection_bps, undefined, 'no collection rate in rates shape');
    assert.equal(body.withdrawal_bps, 400);
    assert.equal(body.withdrawal_percent, 4);
    assert.equal(body.customer_bps, 150);
    assert.equal(body.customer_percent, 1.5);
    assert.equal(body.payout_platform_bps, 0);
    assert.equal(body.collection_fee_bps, undefined);
    assert.equal(body.withdrawal_commission_bps, 400);
    assert.equal(body.customer_fee_bps, 150);
    assert.equal(body.payout_platform_fee_bps, 0);
  });
});

test('GET /v1/rates answers the seeded defaults before migration 044', async () => {
  const { sql } = fakeSettingsSql({ columnsMissing: true });
  await withApi(sql, async (base) => {
    const res = await fetch(`${base}/v1/rates`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, number>;
    assert.equal(body.collection_percent, undefined);
    assert.equal(body.withdrawal_percent, 5);
    assert.equal(body.customer_percent, 3);
    assert.equal(body.payout_platform_percent, 2);
  });
});

/* ------------------------------------------------------------------ *
 * Admin commission endpoints
 * ------------------------------------------------------------------ */

const ADMIN_TOKEN = 'commission-rates-admin-token';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function adminHarness(opts: { role?: string; columnsMissing?: boolean } = {}) {
  const { sql, state } = fakeSettingsSql({ columnsMissing: opts.columnsMissing });
  const sessions = {
    async resolve(hash: string) {
      if (hash !== hashToken(ADMIN_TOKEN)) return null;
      return { kind: 'admin', userId: ADMIN_ID, merchantId: null, role: opts.role ?? 'owner' };
    },
    async touch() {},
  };
  const deps = {
    admin: {} as never,
    sessions: sessions as never,
    identity: {} as never,
    sql,
    secure: false,
    log: () => {},
  } as unknown as Parameters<typeof handleAuthRoutes>[3];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleAuthRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  return { server, state };
}

async function withAdmin(
  opts: Parameters<typeof adminHarness>[0],
  fn: (base: string, h: ReturnType<typeof adminHarness>) => Promise<void>,
): Promise<void> {
  const h = adminHarness(opts);
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    await new Promise<void>((r) => h.server.close(() => r()));
  }
}

const ADMIN_HEADERS = {
  'content-type': 'application/json',
  cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}`,
};

test('admin commission endpoints require an admin session', async () => {
  await withAdmin({}, async (base) => {
    const get = await fetch(`${base}/v1/admin/settings/commission`);
    assert.equal(get.status, 401);
    const put = await fetch(`${base}/v1/admin/settings/commission`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customer_fee_bps: 250 }),
    });
    assert.equal(put.status, 401);
  });
});

test('a non-owner admin cannot change commission rates', async () => {
  await withAdmin({ role: 'support' }, async (base, h) => {
    const res = await fetch(`${base}/v1/admin/settings/commission`, {
      method: 'PUT',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ customer_fee_bps: 250 }),
    });
    assert.equal(res.status, 403);
    assert.equal(h.state.row?.customer_fee_bps, 300, 'nothing was saved');
  });
});

test('admin reads the current rates, saves new ones, and the next read shows them', async () => {
  await withAdmin({}, async (base, h) => {
    const before = await fetch(`${base}/v1/admin/settings/commission`, { headers: ADMIN_HEADERS });
    assert.equal(before.status, 200);
    const beforeBody = (await before.json()) as Record<string, number>;
    assert.equal(beforeBody.collection_fee_percent, undefined);
    assert.equal(beforeBody.withdrawal_commission_percent, 5);
    assert.equal(beforeBody.customer_fee_percent, 3);
    assert.equal(beforeBody.payout_platform_fee_percent, 2);

    const put = await fetch(`${base}/v1/admin/settings/commission`, {
      method: 'PUT',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        withdrawal_commission_percent: 4.5,
        customer_fee_bps: 0,
        payout_platform_fee_bps: 350,
      }),
    });
    assert.equal(put.status, 200);
    const saved = (await put.json()) as Record<string, number | boolean>;
    assert.equal(saved.ok, true);
    assert.equal(saved.collection_fee_percent, undefined);
    assert.equal(saved.withdrawal_commission_bps, 450);
    assert.equal(saved.customer_fee_bps, 0);
    assert.equal(saved.payout_platform_fee_percent, 3.5);
    assert.equal(h.state.audit.length, 1, 'the change is audited');

    const after = await fetch(`${base}/v1/admin/settings/commission`, { headers: ADMIN_HEADERS });
    const afterBody = (await after.json()) as Record<string, number>;
    assert.equal(afterBody.collection_fee_bps, undefined);
    assert.equal(afterBody.withdrawal_commission_bps, 450);
  });
});

test('admin commission save rejects invalid rates with plain errors and saves nothing', async () => {
  await withAdmin({}, async (base, h) => {
    for (const body of [
      { collection_fee_bps: -100 },
      { collection_fee_bps: 2001 },
      { withdrawal_commission_bps: 1.5 },
      { customer_fee_percent: 21 },
      { payout_platform_fee_percent: 1.234 },
      {},
    ]) {
      const res = await fetch(`${base}/v1/admin/settings/commission`, {
        method: 'PUT',
        headers: ADMIN_HEADERS,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
      const parsed = (await res.json()) as { error: { code: string; message: string } };
      assert.equal(parsed.error.code, 'invalid_input');
      assert.ok(parsed.error.message.length > 0);
    }
    assert.equal(h.state.row?.collection_fee_bps, 100);
    assert.equal(h.state.audit.length, 0);
  });
});

test('admin commission save before migration 044 answers migration_required, never a fake success', async () => {
  await withAdmin({ columnsMissing: true }, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/commission`, {
      method: 'PUT',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ customer_fee_bps: 250 }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'migration_required');
  });
});

test('per-merchant customer fee: custom rate reads, null/out-of-range/missing column fall back to default', async () => {
  const { getMerchantCustomerFeeBps } = await import('@primemarketpay/db');
  const mk = (row: unknown, throws = false) => (async () => {
    if (throws) throw new Error('column "customer_fee_bps" does not exist');
    return row;
  }) as never;
  assert.equal(await getMerchantCustomerFeeBps(mk([{ customer_fee_bps: 500 }]), 'm1'), 500);
  assert.equal(await getMerchantCustomerFeeBps(mk([{ customer_fee_bps: 0 }]), 'm1'), 0, 'custom 0% honoured');
  assert.equal(await getMerchantCustomerFeeBps(mk([{ customer_fee_bps: null }]), 'm1'), null);
  assert.equal(await getMerchantCustomerFeeBps(mk([{ customer_fee_bps: 9999 }]), 'm1'), null);
  assert.equal(await getMerchantCustomerFeeBps(mk([], true), 'm1'), null, 'pre-migration fail-soft');
});
