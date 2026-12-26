/**
 * Next-day payouts + admin authorization (owner order, 2026-12-26):
 * money collected today opens tomorrow (Accra), and every payout
 * needs an admin authorize before Paystack sends.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  payoutEligibleAt, payoutBuckets, presentPayoutStatus,
} from '@primemarketpay/db';
import { handleAuthRoutes } from '@primemarketpay/api';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';

/* ---------------- eligibility maths ---------------- */

test('today money is not eligible today; yesterday money is', () => {
  const settledToday = new Date('2026-12-26T10:00:00Z');
  const opens = payoutEligibleAt(settledToday);
  assert.equal(opens.toISOString(), '2026-12-27T00:00:00.000Z');
  assert.ok(opens > settledToday, 'same-day payout refused by the date gate');
  const settledYesterday = new Date('2026-12-25T10:00:00Z');
  assert.ok(payoutEligibleAt(settledYesterday) <= settledToday, 'yesterday money eligible today');
});

test('Accra midnight boundary: 23:59 opens in a minute, 00:01 waits a day', () => {
  assert.equal(
    payoutEligibleAt(new Date('2026-12-26T23:59:00Z')).toISOString(),
    '2026-12-27T00:00:00.000Z',
  );
  assert.equal(
    payoutEligibleAt(new Date('2026-12-27T00:01:00Z')).toISOString(),
    '2026-12-28T00:00:00.000Z',
  );
});

test('buckets: today collections pending, yesterday money available, processing separate', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  // ₵100 old money in payout account, ₵50 collected today moved in too.
  const b = payoutBuckets({
    payableMinor: 0n, payoutMinor: 15000n, todayCollectedMinor: 5000n,
    reservedMinor: 0n, processingMinor: 2000n, now,
  });
  assert.equal(b.availableMinor, 10000n);
  assert.equal(b.pendingOpensTomorrowMinor, 5000n);
  assert.equal(b.processingMinor, 2000n);
  assert.equal(b.opensAt.toISOString(), '2026-12-27T00:00:00.000Z');
  // Today money still in main balance does not lock old payout money.
  const b2 = payoutBuckets({
    payableMinor: 5000n, payoutMinor: 10000n, todayCollectedMinor: 5000n,
    reservedMinor: 3000n, processingMinor: 0n, now,
  });
  assert.equal(b2.availableMinor, 7000n);
  assert.equal(b2.pendingOpensTomorrowMinor, 5000n);
});

test('awaiting rows present as awaiting_authorization', () => {
  assert.equal(presentPayoutStatus('requested'), 'awaiting_authorization');
  assert.equal(presentPayoutStatus('pending_approval'), 'awaiting_authorization');
  assert.equal(presentPayoutStatus('paid'), 'paid');
});

/* ---------------- authorize / reject endpoint ---------------- */

const ADMIN_TOKEN = 'admin-token-nextday';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MERCHANT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAYOUT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function harness(opts: {
  status?: string;
  eligibleAt?: string | null;
  payoutBalance?: bigint;
  todayCollected?: bigint;
  providerRef?: string | null;
} = {}) {
  const state = {
    status: opts.status ?? 'requested',
    dispatches: [] as Array<Record<string, unknown>>,
    audits: [] as string[],
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('FROM payouts WHERE public_id')) {
      return [{
        id: PAYOUT_ID, public_id: 'po_nextday1', merchant_id: MERCHANT_ID, mode: 'live',
        amount: '5000', net: '5000', currency: 'GHS', status: state.status,
        source: 'payout_account', destination_kind: 'mobile_money',
        destination_account: '233244000000', destination_name: 'Ama Serwaa',
        destination_network: 'MTN', provider_key: 'paystack',
        provider_ref: opts.providerRef ?? null,
        eligible_at: opts.eligibleAt === undefined ? new Date(Date.now() - 1000).toISOString() : opts.eligibleAt,
        narration: null, dispatch_attempts: 0,
      }];
    }
    if (q.includes('account_balances')) {
      const code = String(values[1]);
      return [{ balance: (code === 'merchant_payout' ? (opts.payoutBalance ?? 10000n) : 0n).toString() }];
    }
    if (q.includes('collection_succeeded')) return [{ total: (opts.todayCollected ?? 0n).toString() }];
    if (q.includes('FROM payouts') && q.includes('reserved')) return [{ reserved: '0' }];
    if (q.includes("UPDATE payouts SET status = 'approved'")) {
      if (state.status === 'requested' || state.status === 'pending_approval' || state.status === 'failed') {
        state.status = 'approved';
        return [{ id: PAYOUT_ID }];
      }
      return [];
    }
    if (q.includes("UPDATE payouts SET status = 'rejected'")) {
      if (state.status === 'requested' || state.status === 'pending_approval') {
        state.status = 'rejected';
        return [{ id: PAYOUT_ID }];
      }
      return [];
    }
    if (q.includes('INSERT INTO audit_log')) { state.audits.push(String(values[2])); return []; }
    if (q.includes('FROM payouts WHERE id =')) {
      return [{ status: state.status, failure_reason: null }];
    }
    return [];
  };
  const sessions = {
    async resolve(hash: string) {
      if (hash !== hashToken(ADMIN_TOKEN)) return null;
      return { kind: 'admin', userId: ADMIN_ID, merchantId: null, role: 'owner' };
    },
    async touch() {},
  };
  const deps = {
    admin: {} as never,
    sessions: sessions as never,
    identity: {} as never,
    sql,
    secure: false,
    providers: new Map([['paystack', { key: 'paystack', capabilities: { payouts: true } }]]),
    dispatchPayoutNow: (async (payout: Record<string, unknown>) => {
      state.dispatches.push(payout);
      state.status = 'paid';
    }) as never,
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

async function withHarness(
  opts: Parameters<typeof harness>[0],
  fn: (base: string, h: ReturnType<typeof harness>) => Promise<void>,
) {
  const h = harness(opts);
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    await new Promise<void>((r) => h.server.close(() => r()));
  }
}

const HEADERS = {
  'content-type': 'application/json',
  cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}`,
};

async function decide(base: string, action: 'authorize' | 'reject') {
  const res = await fetch(`${base}/v1/admin/payouts/po_nextday1/${action}`, {
    method: 'POST', headers: HEADERS, body: JSON.stringify({}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('authorize sends once, audit-logged; double authorize blocked', async () => {
  await withHarness({}, async (base, h) => {
    const first = await decide(base, 'authorize');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.status, 'paid');
    assert.equal(h.state.dispatches.length, 1, 'exactly one Paystack dispatch');
    assert.ok(h.state.audits.includes('payout.authorized'), 'who/when audit-logged');
    const second = await decide(base, 'authorize');
    assert.equal(second.status, 409, 'double authorize impossible');
    assert.equal(h.state.dispatches.length, 1, 'still one dispatch');
  });
});

test('authorize before eligible day refused — next-day rule', async () => {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  await withHarness({ eligibleAt: tomorrow }, async (base, h) => {
    const out = await decide(base, 'authorize');
    assert.equal(out.status, 409);
    assert.equal((out.body.error as Record<string, unknown>).code, 'not_yet_eligible');
    assert.equal(h.state.dispatches.length, 0, 'nothing sent same day');
  });
});

test('authorize refused when only today money covers it', async () => {
  // ₵50 payout, ₵50 in payout account but all collected today.
  await withHarness({ payoutBalance: 5000n, todayCollected: 5000n }, async (base, h) => {
    const out = await decide(base, 'authorize');
    assert.equal(out.status, 409);
    assert.equal((out.body.error as Record<string, unknown>).code, 'funds_not_ready');
    assert.equal(h.state.dispatches.length, 0);
  });
});

test('reject releases; authorize after reject impossible', async () => {
  await withHarness({}, async (base, h) => {
    const rejected = await decide(base, 'reject');
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.status, 'rejected');
    assert.ok(h.state.audits.includes('payout.rejected'));
    const after = await decide(base, 'authorize');
    assert.equal(after.status, 409, 'authorize after reject impossible');
    assert.equal(h.state.dispatches.length, 0);
  });
});

test('failed payout retries only by admin re-authorize; accepted payout never re-sent', async () => {
  await withHarness({ status: 'failed' }, async (base, h) => {
    const out = await decide(base, 'authorize');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(h.state.dispatches.length, 1, 're-authorized retry dispatched');
  });
  await withHarness({ status: 'failed', providerRef: 'PS-1' }, async (base, h) => {
    const out = await decide(base, 'authorize');
    assert.equal(out.status, 409, 'provider already accepted once — never blind re-send');
    assert.equal(h.state.dispatches.length, 0);
  });
});
