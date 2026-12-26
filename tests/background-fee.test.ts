/**
 * Background-3% tests (owner order, 2026-11-27 — PrimeMarket Pay only).
 *
 * The money math, pinned exactly as the owner restated it:
 *
 *   GH₵100 requested → customer pays GH₵103 (3% on top)
 *     → merchant credited GH₵100 → GH₵99 lands after the 1%
 *
 * And the presentation rule: the 3% is BACKGROUND. It is never
 * added to any amount shown or credited on the admin/merchant side.
 * Every merchant/admin total is the REQUESTED amount (the total
 * amount made); the grossed total exists only on the payer-facing
 * side (prompt, checkout receipt, create-response `amount`,
 * webhook `amount_charged` / `customer_fee`).
 *
 * The commission audit (same build, rates untouched) is pinned
 * here too: the Overview hero's "5% commission earned" is the sum
 * of payout_moves.commission_minor — commission taken at the move
 * into the payout account — and nothing else.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

import { pinnedSettlementFees, AdminRepo } from '@primemarketpay/db';
import { collectionSucceeded } from '@primemarketpay/ledger';
import { createApiServer, type MeDeps } from '@primemarketpay/api';

const MERCHANT = '11111111-1111-4111-8111-111111111111';

/* ------------------------------------------------------------------ *
 * The money math: 100 → 103 paid → 100 credited → 99 lands.
 * ------------------------------------------------------------------ */

test('GH₵100 requested: the customer pays GH₵103, the merchant is credited GH₵100, GH₵99 lands after the 1%', () => {
  // Creation grosses up by the 3% and pins it: 10_000 requested,
  // 10_300 charged, 300 pinned (covered in api.test.ts too — the
  // settlement half is pinned here).
  const fees = pinnedSettlementFees(10_300n, 300n);
  assert.equal(fees.primemarketpayMinor, 300n, 'the pinned 3% comes off the grossed total');
  assert.equal(fees.gatewayMinor, 100n, 'the 1% comes off the REQUESTED 100, not the grossed 103');
  assert.equal(fees.reserveMinor, 0n);

  // The ledger entry credits the merchant the requested amount less
  // the 1%: 10_300 − 300 − 100 = 9_900. Never 10_300.
  const entry = collectionSucceeded({
    merchantId: MERCHANT,
    currency: 'GHS',
    mode: 'live',
    occurredAt: new Date('2026-11-27T09:00:00.000Z'),
    chargeId: 'chg_fee1',
    grossMinor: 10_300n,
    primemarketpayFeeMinor: fees.primemarketpayMinor,
    gatewayFeeMinor: fees.gatewayMinor,
    reserveMinor: fees.reserveMinor,
    providerKey: 'paystack',
  });
  assert.equal(entry.idempotencyKey, 'collection_succeeded:chg_fee1');
  const payable = entry.postings.filter((p) => p.account.code === 'merchant_payable');
  const net = payable.reduce((sum, p) => sum + (p.direction === 'credit' ? p.amount : -p.amount), 0n);
  assert.equal(net, 9_900n, 'GH₵99.00 lands in the merchant balance');
  const revenue = entry.postings.filter((p) => p.account.code === 'fee_revenue');
  const revenueTotal = revenue.reduce((sum, p) => sum + (p.direction === 'credit' ? p.amount : -p.amount), 0n);
  assert.equal(revenueTotal, 400n, 'the 3% pin + the 1% both land in fee revenue (300 + 100)');
});

/* ------------------------------------------------------------------ *
 * The admin hero: "Made today" is the total amount made (requested
 * basis), and "5% commission earned" is the move commission only.
 * ------------------------------------------------------------------ */

const STATS_ROW: Record<string, string> = {
  merchants_total: '3',
  merchants_active: '2',
  merchants_pending: '1',
  merchants_suspended: '0',
  charges_unresolved: '0',
  review_open: '0',
  complaints_open: '0',
  payouts_waiting: '0',
  webhooks_dead: '0',
  today_volume_minor: '0',
  commission_total_minor: '0',
};

test('platformStats: Made today sums the requested amount, never the grossed total', async () => {
  const seen: string[] = [];
  const sql = (async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    seen.push(strings.join('?'));
    return [STATS_ROW];
  }) as never;
  const repo = new AdminRepo(sql);
  const stats = await repo.platformStats('live');
  assert.equal(stats.todayVolumeMinor, 0);
  const query = seen.join('\n');
  assert.match(
    query,
    /SUM\(amount_minor - COALESCE\(akwapay_fee_minor, 0\)\)/,
    'Made today subtracts the pinned 3% — a GH₵100 payment counts as GH₵100, not GH₵103',
  );
});

test('platformStats: 5% commission earned sums payout_moves only — commission taken at the move', async () => {
  const seen: string[] = [];
  const sql = (async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    seen.push(strings.join('?'));
    return [STATS_ROW];
  }) as never;
  const repo = new AdminRepo(sql);
  await repo.platformStats('live');
  const query = seen.join('\n');
  assert.match(query, /SUM\(commission_minor\)[^;]*FROM payout_moves/, 'the hero is the move commission');
  assert.doesNotMatch(
    query,
    /commission_total_minor[^;]*FROM payouts[^_]/,
    'no other table feeds the commission figure',
  );
});

/* ------------------------------------------------------------------ *
 * The merchant side: the payments list and the CSV export show the
 * requested amount — the 3% never appears added to a merchant-side
 * figure. Real HTTP server, faked session + database.
 * ------------------------------------------------------------------ */

const PAYMENT_ROW: Record<string, string | null> = {
  public_id: 'chg_fee1',
  amount: '10000',
  currency: 'GHS',
  status: 'succeeded',
  settled_provider_key: 'paystack',
  created_at: '2026-11-27T09:00:00.000Z',
  reference: 'order-fee-1',
  method: 'mobile_money',
  network: 'MTN',
  customer_msisdn: '0244123456',
};

async function withMeApi(fn: (base: string, seen: { queries: string[] }) => Promise<void>): Promise<void> {
  const seen = { queries: [] as string[] };
  const sql = (async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    seen.queries.push(strings.join('?'));
    return [PAYMENT_ROW];
  }) as never;
  const sessions = {
    async resolve() {
      return { kind: 'merchant' as const, userId: 'u1', merchantId: MERCHANT };
    },
    async touch() {},
  };
  const server = createApiServer({
    port: 0,
    identity: {} as never,
    payments: {} as never,
    providers: new Map(),
    defaultProviderKey: 'paystack',
    callbackBaseUrl: 'https://hooks.test',
    meDeps: {
      sessions,
      identity: {} as never,
      sql,
      log: () => {},
    } as unknown as MeDeps,
    log: () => {},
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const COOKIE = { headers: { cookie: 'primemarketpay_session=test-session' } };

test('/v1/me/payments lists the requested amount, never the grossed total', async () => {
  await withMeApi(async (base, seen) => {
    const res = await fetch(`${base}/v1/me/payments`, COOKIE);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: Array<{ amountMinor: string }> };
    assert.equal(body.data[0].amountMinor, '10000', 'a GH₵100 payment lists as GH₵100.00, not GH₵103.00');
    const query = seen.queries.join('\n');
    assert.match(
      query,
      /amount_minor - COALESCE\(c\.akwapay_fee_minor, 0\)/,
      'the list query itself subtracts the pinned 3%',
    );
  });
});

test('/v1/me/payments/export exports the requested amount', async () => {
  await withMeApi(async (base) => {
    const res = await fetch(`${base}/v1/me/payments/export`, COOKIE);
    assert.equal(res.status, 200);
    const csv = await res.text();
    assert.match(csv, /100\.00/, 'the export shows the GH₵100.00 requested amount');
    assert.doesNotMatch(csv, /103\.00/, 'the grossed GH₵103.00 never appears in the export');
  });
});
