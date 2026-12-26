/**
 * Admin direct withdrawal (owner order, 2026-11-28):
 * POST /v1/admin/withdraw — the admin withdraws straight from the
 * gateway float to a MoMo number, on demand.
 *
 * Covered here:
 *   - the ledger rules (pure): the float-funded entry and its
 *     reversal, and the platform_equity chart entry;
 *   - the endpoint: validation, NO commission on the admin path
 *     (owner order, 2026-11-28 — the 5% is the merchant
 *     withdrawal commission, it never applies here; Paystack send
 *     fee 0), the float check against provider truth,
 *     idempotency, the advisory Paystack name lookup, and the
 *     pre-migration 041 degradation;
 *   - the dispatcher: an admin_withdrawal row sends the pinned net
 *     through the same claim / amount-guard / already-dispatched
 *     blocks, debits platform equity, and reverses back into it;
 *   - the repo: admin rows carry no merchant notification, and the
 *     admin payouts list shows them (LEFT JOIN, null merchant).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  validateEntry, balanceEffects, accountKey, specFor,
  ACCOUNT_CODES,
  adminWithdrawalDisbursed, adminWithdrawalFailed,
} from '@primemarketpay/ledger';
import { PayoutDispatcher } from '@primemarketpay/worker';
import { handleAuthRoutes } from '@primemarketpay/api';
import { PayoutRepo, AdminRepo, type DispatchablePayout, type PayoutRepo as PayoutRepoType } from '@primemarketpay/db';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';
import type { PaymentProvider, ProviderResult, PayoutAck } from '@primemarketpay/providers-contract';

const key = (code: string, merchantId?: string, scope?: string) =>
  accountKey({ code: code as never, ...(merchantId ? { merchantId } : {}), ...(scope ? { scope } : {}), currency: 'GHS', mode: 'live' } as never);

/* ------------------------------------------------------------------ *
 * Ledger rules
 * ------------------------------------------------------------------ */

test('the chart carries platform_equity as a platform equity account that may go negative', () => {
  const spec = specFor(ACCOUNT_CODES.PLATFORM_EQUITY);
  assert.equal(spec.type, 'equity');
  assert.equal(spec.perMerchant, false);
  assert.equal(spec.allowNegative, true);
});

test('a GH₵5,000 admin withdrawal debits platform equity gross, credits the float the full amount, keeps nothing', () => {
  const entry = adminWithdrawalDisbursed({
    payoutId: 'po_admin1',
    amountMinor: 500_000n,
    commissionMinor: 0n,
    providerKey: 'paystack',
    currency: 'GHS',
    mode: 'live',
    occurredAt: new Date('2026-11-28T11:10:00Z'),
  });
  validateEntry(entry);
  assert.equal(entry.idempotencyKey, 'payout_initiated:po_admin1');
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.PLATFORM_EQUITY)), -500_000n, 'the platform’s own money leaves, gross');
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'paystack')), -500_000n, 'no commission: the float decreases by the full amount');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), undefined, 'nothing is retained as revenue on the admin path');
});

test('a send fee comes out of the net, never on top of the debit', () => {
  const entry = adminWithdrawalDisbursed({
    payoutId: 'po_admin2',
    amountMinor: 500_000n,
    commissionMinor: 0n,
    providerSendFeeMinor: 4_750n,
    providerKey: 'paystack',
    currency: 'GHS',
    mode: 'live',
    occurredAt: new Date('2026-11-28T11:10:00Z'),
  });
  validateEntry(entry);
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.PLATFORM_EQUITY)), -500_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'paystack')), -495_250n, 'net − send fee is what leaves');
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), 4_750n, 'only the send fee is retained, never a commission');
});

test('a failed admin withdrawal reverses exactly: float and equity restored, nothing unwound', () => {
  const entry = adminWithdrawalFailed({
    payoutId: 'po_admin1',
    amountMinor: 500_000n,
    commissionMinor: 0n,
    providerKey: 'paystack',
    currency: 'GHS',
    mode: 'live',
    occurredAt: new Date('2026-11-28T11:10:00Z'),
    attempt: 0,
  });
  validateEntry(entry);
  assert.equal(entry.idempotencyKey, 'payout_failed:po_admin1:0');
  const fx = balanceEffects(entry);
  assert.equal(fx.get(key(ACCOUNT_CODES.GATEWAY_FLOAT, undefined, 'paystack')), 500_000n);
  assert.equal(fx.get(key(ACCOUNT_CODES.FEE_REVENUE)), undefined);
  assert.equal(fx.get(key(ACCOUNT_CODES.PLATFORM_EQUITY)), 500_000n);
});

test('a commission that leaves nothing to send throws before any entry exists', () => {
  assert.throws(
    () => adminWithdrawalDisbursed({
      payoutId: 'po_admin3', amountMinor: 100n, commissionMinor: 100n,
      providerKey: 'paystack', currency: 'GHS', mode: 'live', occurredAt: new Date(),
    }),
    /leaves nothing to send/,
  );
});

/* ------------------------------------------------------------------ *
 * Endpoint harness — fake sql + sessions + provider
 * ------------------------------------------------------------------ */

const ADMIN_TOKEN = 'admin-withdraw-admin-token';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface StoredRow {
  id: string;
  publicId: string;
  status: string;
  providerRef: string | null;
  amount: string;
  commission: string;
  net: string;
  account: string;
  name: string;
  network: string | null;
  providerKey: string;
  narration: string | null;
  adminId: string;
  key: string | null;
}

function adminHarness(opts: {
  role?: string;
  floatMajor?: number | null;
  payoutsCapable?: boolean;
  migrationMissing?: boolean;
  dispatchThrows?: boolean;
  lookup?: 'verified' | 'unavailable' | 'throws' | 'absent';
} = {}) {
  const role = opts.role ?? 'owner';
  const rowsById = new Map<string, StoredRow>();
  const rowsByKey = new Map<string, StoredRow>();
  const calls = { inserts: 0, dispatches: [] as Array<Record<string, unknown>> };
  const queries: string[] = [];
  const state = { rowsById, rowsByKey, calls, queries, migrationMissing: opts.migrationMissing ?? false, floatMajor: opts.floatMajor === undefined ? 20000.0 : opts.floatMajor };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    queries.push(q);
    if (q.includes('max_disbursement_minor')) {
      return [{ max_disbursement: '1000000' }];
    }
    if (q.includes('active_gateway')) {
      return [{ active_gateway: 'paystack' }];
    }
    if (q.includes('INSERT INTO payouts')) {
      if (state.migrationMissing) {
        throw new Error('column "requested_by_admin" does not exist');
      }
      const row: StoredRow = {
        id: String(values[0]),
        publicId: String(values[1]),
        status: 'approved',
        providerRef: null,
        amount: String(values[3]),
        commission: String(values[9]),
        net: String(values[10]),
        account: String(values[5]),
        name: String(values[6]),
        network: values[7] as string | null,
        providerKey: String(values[11]),
        narration: (values[12] as string | null) ?? null,
        adminId: String(values[8]),
        key: (values[13] as string | null) ?? null,
      };
      if (row.key && rowsByKey.has(row.key)) {
        throw new Error('duplicate key value violates unique constraint "payouts_admin_withdrawal_idempotency_key"');
      }
      calls.inserts += 1;
      rowsById.set(row.id, row);
      if (row.key) rowsByKey.set(row.key, row);
      return [];
    }
    if (q.includes('idempotency_key =')) {
      const row = rowsByKey.get(String(values[0]));
      if (!row) return [];
      return [{
        public_id: row.publicId, status: row.status, provider_ref: row.providerRef,
        amount: row.amount, commission: row.commission, provider_fee: null,
        destination_account: row.account, destination_name: row.name,
        destination_network: row.network, provider_key: row.providerKey,
      }];
    }
    if (q.includes('WHERE id =')) {
      const row = rowsById.get(String(values[0]));
      if (!row) return [];
      return [{ status: row.status, provider_ref: row.providerRef }];
    }
    return [];
  };

  const sessions = {
    async resolve(hash: string) {
      if (hash !== hashToken(ADMIN_TOKEN)) return null;
      return { kind: 'admin', userId: ADMIN_ID, merchantId: null, role };
    },
    async touch() {},
  };
  const provider = {
    key: 'paystack',
    mode: 'live',
    capabilities: { payouts: opts.payoutsCapable ?? true },
  };
  // Advisory Paystack account-name lookup (bank/resolve): the
  // verified name replaces the typed one; unavailable/throws
  // never refuse the withdrawal.
  const lookupAccountName = opts.lookup === 'absent' ? undefined : async () => {
    if (opts.lookup === 'throws') throw new Error('resolve down');
    if (opts.lookup === 'unavailable') return { ok: false, reason: 'not_found', message: 'no account' };
    return { ok: true, accountName: 'AMA SERWAA' };
  };
  const dispatchPayoutNow = async (payout: unknown) => {
    if (opts.dispatchThrows) throw new Error('dispatch hook down');
    calls.dispatches.push(payout as Record<string, unknown>);
    const p = payout as { publicId: string };
    const row = [...rowsById.values()].find((r) => r.publicId === p.publicId);
    if (row) { row.status = 'paid'; row.providerRef = 'PS-TEST-001'; }
  };
  const deps = {
    admin: {} as never,
    sessions: sessions as never,
    identity: {} as never,
    sql,
    secure: false,
    providers: new Map([['paystack', provider]]),
    ...(lookupAccountName ? { lookupAccountName } : {}),
    dispatchPayoutNow: dispatchPayoutNow as never,
    log: () => {},
  } as unknown as Parameters<typeof handleAuthRoutes>[3];

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleAuthRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  return { server, state, calls, setFloat: (v: number | null) => { state.floatMajor = v; } };
}

async function withAdmin(
  opts: Parameters<typeof adminHarness>[0],
  fn: (base: string, h: ReturnType<typeof adminHarness>) => Promise<void>,
): Promise<void> {
  const h = adminHarness(opts);
  // The float check reads the LIVE Paystack balance through the
  // Paystack client (env key + base URL): mock GET /balance.
  const balanceServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (h.state.floatMajor == null) {
      res.writeHead(500);
      res.end(JSON.stringify({ status: false, message: 'balance down' }));
      return;
    }
    res.end(JSON.stringify({
      status: true, message: 'Balances retrieved',
      data: [{ currency: 'GHS', balance: Math.round(h.state.floatMajor * 100) }],
    }));
  });
  await new Promise<void>((r) => balanceServer.listen(0, r));
  const { port: balancePort } = balanceServer.address() as AddressInfo;
  const prevSecret = process.env.PAYSTACK_SECRET_KEY;
  const prevBase = process.env.PAYSTACK_BASE_URL;
  process.env.PAYSTACK_SECRET_KEY = 'sk_live_admin_withdraw_test';
  process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${balancePort}`;
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    if (prevSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY; else process.env.PAYSTACK_SECRET_KEY = prevSecret;
    if (prevBase === undefined) delete process.env.PAYSTACK_BASE_URL; else process.env.PAYSTACK_BASE_URL = prevBase;
    await new Promise<void>((r) => h.server.close(() => r()));
    await new Promise<void>((r) => balanceServer.close(() => r()));
  }
}

const ADMIN_HEADERS = {
  'content-type': 'application/json',
  cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}`,
};

async function postWithdraw(base: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${base}/v1/admin/withdraw`, {
    method: 'POST',
    headers: { ...ADMIN_HEADERS, ...extraHeaders },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function getBalance(base: string, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(`${base}/v1/admin/balance`, {
    headers: { ...ADMIN_HEADERS, ...extraHeaders },
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/* ------------------------------------------------------------------ *
 * Endpoint
 * ------------------------------------------------------------------ */

test('GH₵5,000 admin withdrawal takes NO commission — net equals the amount requested', async () => {
  await withAdmin({}, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
      account_name: 'Ama Serwaa', narration: 'owner draw',
    }, { 'idempotency-key': 'adm-1' });
    assert.equal(status, 201);
    assert.equal(body.amount_minor, 500000, 'gross requested');
    assert.equal(body.commission_minor, 0, 'no commission on the admin path — the 5% is the merchant rate');
    assert.equal(body.commission_percent, 0);
    assert.equal(body.provider_fee_minor, 0, 'Paystack send fee is 0 in code — reported at settlement, never pre-deducted');
    assert.equal(body.net_minor, 500000, 'the ACTUAL amount withdrawn: net == gross, nothing taken');
    assert.equal(body.provider, 'paystack');
    assert.equal(body.status, 'paid');
    assert.equal(body.provider_ref, 'PS-TEST-001');
    assert.equal((body.destination as Record<string, unknown>).account, '233***456', 'masked in the response');
    assert.equal((body.destination as Record<string, unknown>).name, 'AMA SERWAA', 'the verified name replaces the caller-supplied one');
    assert.match(String(body.message), /GHS 5000\.00/, 'the message names the actual amount, never the gross');

    assert.equal(h.calls.inserts, 1);
    const row = [...h.state.rowsById.values()][0]!;
    assert.equal(row.publicId, body.id);
    assert.equal(row.commission, '0');
    assert.equal(row.net, '500000');
    assert.equal(row.narration, 'owner draw');
    assert.equal(row.adminId, ADMIN_ID);
    assert.equal(row.key, 'adm-1');
    assert.equal(h.calls.dispatches.length, 1);
    const dispatched = h.calls.dispatches[0]!;
    assert.equal(dispatched.source, 'admin_withdrawal');
    assert.equal(dispatched.merchantId, null, 'no merchant funds this row');
    assert.equal(dispatched.amountMinor, 500000n);
    assert.equal(dispatched.netMinor, 500000n, 'the dispatcher is told the pinned net — the full amount, never less');
  });
});

test('GH₵10,000 also takes no commission — no 2% platform fee on this path either', async () => {
  await withAdmin({}, async (base) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 1000000, account: '0204785515', network: 'TELECEL',
    });
    assert.equal(status, 201);
    assert.equal(body.commission_minor, 0);
    assert.equal(body.net_minor, 1000000);
  });
});

test('no commission even when a per-merchant override exists — the admin path never reads a commission rate', async () => {
  await withAdmin({}, async (base, h) => {
    // The admin price is always 0, whatever any merchant's rate
    // is — so pin it two ways: the figures, and the queries the
    // endpoint actually issued (the harness records every one).
    // If this path ever started reading a commission rate or a
    // per-merchant override, the second assertion catches it.
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 201);
    assert.equal(body.commission_minor, 0, 'the override is never consulted');
    assert.equal(body.net_minor, 500000);
    assert.equal(
      h.state.queries.some((q) => /override|commission_bps|requested_bps|commission_rate/i.test(q)),
      false,
      'no query ever reads a commission rate or override on the admin path',
    );
  });
});

test('insufficient float refuses with no row and no dispatch', async () => {
  await withAdmin({ floatMajor: 4000.0 }, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 400);
    assert.equal((body.error as Record<string, unknown>).code, 'insufficient_float');
    assert.equal(h.calls.inserts, 0);
    assert.equal(h.calls.dispatches.length, 0);
  });
});

test('an unreadable float fails closed — nothing is sent', async () => {
  await withAdmin({ floatMajor: null }, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 503);
    assert.equal((body.error as Record<string, unknown>).code, 'float_unavailable');
    assert.equal(h.calls.inserts, 0);
  });
});

test('a rail without payouts capability refuses before any row exists', async () => {
  await withAdmin({ payoutsCapable: false }, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 503);
    assert.equal((body.error as Record<string, unknown>).code, 'gateway_unavailable');
    assert.equal(h.calls.inserts, 0);
  });
});

test('an idempotent retry returns the original payout without a second dispatch', async () => {
  await withAdmin({}, async (base, h) => {
    const first = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    }, { 'idempotency-key': 'adm-retry-1' });
    assert.equal(first.status, 201);
    const second = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    }, { 'idempotency-key': 'adm-retry-1' });
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id, 'same public_id');
    assert.equal(h.calls.inserts, 1, 'one row');
    assert.equal(h.calls.dispatches.length, 1, 'one dispatch');
  });
});

test('a missing destination name is filled by the advisory lookup — never a refusal', async () => {
  await withAdmin({}, async (base, h) => {
    const unnamed = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(unnamed.status, 201);
    assert.equal((unnamed.body.destination as Record<string, unknown>).name, 'AMA SERWAA', 'the verified name fills the blank');
    assert.equal(h.calls.inserts, 1);
  });
  // Lookup unavailable: the withdrawal still proceeds ('Customer'
  // placeholder) — the transfer itself is the final check.
  await withAdmin({ lookup: 'unavailable' }, async (base) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 201);
    assert.equal((body.destination as Record<string, unknown>).name, 'Customer');
  });
});

test('validation refuses bad amounts, networks, phones and above-cap requests', async () => {
  await withAdmin({}, async (base, h) => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ amount_minor: 0, account: '0244123456', network: 'MTN' }, 'invalid_amount'],
      [{ amount_minor: 500000, account: '0244123456', network: 'VODAFONE' }, 'invalid_network'],
      [{ amount_minor: 500000, account: '123', network: 'MTN' }, 'invalid_phone'],
      [{ amount_minor: 1000001, account: '0244123456', network: 'MTN' }, 'amount_too_large'],
      [{ amount_minor: 500000, account: '', network: 'MTN' }, 'destination_required'],
    ];
    for (const [body, code] of cases) {
      const { status, body: res } = await postWithdraw(base, body);
      assert.equal(status, 400, JSON.stringify(body));
      assert.equal((res.error as Record<string, unknown>).code, code);
    }
    assert.equal(h.calls.inserts, 0, 'no row for any refused request');
  });
});

test('auth: no session is 401, a support role is 403', async () => {
  await withAdmin({}, async (base) => {
    const anon = await fetch(`${base}/v1/admin/withdraw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount_minor: 500000, account: '0244123456', network: 'MTN' }),
    });
    assert.equal(anon.status, 401);
  });
  await withAdmin({ role: 'support' }, async (base) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 403);
    assert.equal((body.error as Record<string, unknown>).code, 'forbidden');
  });
});

test('pre-migration 041 the endpoint answers migration_required, not a 500', async () => {
  await withAdmin({ migrationMissing: true }, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 409);
    assert.equal((body.error as Record<string, unknown>).code, 'migration_required');
    assert.equal(h.calls.dispatches.length, 0);
  });
});

test('a failed instant dispatch leaves the row approved for the sweep', async () => {
  await withAdmin({ dispatchThrows: true }, async (base, h) => {
    const { status, body } = await postWithdraw(base, {
      amount_minor: 500000, account: '0244123456', network: 'MTN',
    });
    assert.equal(status, 201);
    assert.equal(body.status, 'approved', 'the row stands; the worker sweep retries it');
  });
});

/* ------------------------------------------------------------------ *
 * Balance endpoint — GET /v1/admin/balance (owner order, 2026-11-28):
 * the Withdraw tab shows the LIVE Paystack float beside the form.
 * ------------------------------------------------------------------ */

test('GET /v1/admin/balance returns the live available balance in minor units', async () => {
  await withAdmin({ floatMajor: 14956.35 }, async (base) => {
    const { status, body } = await getBalance(base);
    assert.equal(status, 200);
    assert.equal(body.provider, 'paystack');
    assert.equal(body.currency, 'GHS');
    assert.equal(body.available_minor, 1495635, 'the same float the withdrawal is checked against, in pesewas');
  });
});

test('the balance read is live, not cached — a changed float shows on the next read', async () => {
  await withAdmin({ floatMajor: 14956.35 }, async (base, h) => {
    const first = await getBalance(base);
    assert.equal(first.body.available_minor, 1495635);
    h.setFloat(16000.0);
    const second = await getBalance(base);
    assert.equal(second.body.available_minor, 1600000, 'no caching anywhere on this path');
  });
});

test('an unreadable float answers 503 balance_unavailable, never a number', async () => {
  await withAdmin({ floatMajor: null }, async (base) => {
    const { status, body } = await getBalance(base);
    assert.equal(status, 503);
    assert.equal((body.error as Record<string, unknown>).code, 'balance_unavailable');
    assert.equal(body.available_minor, undefined, 'no stale or made-up figure rides along');
  });
});

test('balance auth: no session is 401, a support role is 403', async () => {
  await withAdmin({}, async (base) => {
    const anon = await fetch(`${base}/v1/admin/balance`);
    assert.equal(anon.status, 401);
  });
  await withAdmin({ role: 'support' }, async (base) => {
    const { status, body } = await getBalance(base);
    assert.equal(status, 403);
    assert.equal((body.error as Record<string, unknown>).code, 'forbidden');
  });
});

/* ------------------------------------------------------------------ *
 * Dispatcher — admin_withdrawal rows through the same blocks
 * ------------------------------------------------------------------ */

type RowStatus = 'requested' | 'pending_approval' | 'approved' | 'processing' | 'unknown' | 'paid' | 'failed' | 'rejected' | 'awaiting_code';

function fakeAdminPayouts() {
  const rows = new Map<string, {
    id: string; publicId: string; status: RowStatus; providerRef: string | null;
    token: string | null; dispatchAttempts: number;
  }>();
  const seed = (input: { id: string; publicId: string; status?: RowStatus; providerRef?: string | null }) => {
    const row = { status: 'approved' as RowStatus, providerRef: null as string | null, token: null as string | null, dispatchAttempts: 0, ...input };
    rows.set(row.id, row);
    return row;
  };
  const repo = {
    rows,
    seed,
    async claimDispatch(id: string, token: string): Promise<'claimed' | 'held' | 'unavailable'> {
      const row = rows.get(id);
      if (!row) return 'held';
      if (row.status !== 'approved' && row.status !== 'requested' && row.status !== 'pending_approval') return 'held';
      if (row.token) return 'held';
      row.status = 'processing';
      row.token = token;
      return 'claimed';
    },
    async releaseDispatchClaim(id: string, token: string): Promise<void> {
      const row = rows.get(id);
      if (row && row.token === token) row.token = null;
    },
    async releaseDispatch(id: string, token: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || row.token !== token || row.status !== 'processing' || row.providerRef !== null) return false;
      row.status = 'approved';
      row.token = null;
      return true;
    },
    async recordDispatchAccepted(id: string, _key: string, providerRef: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || row.status !== 'processing' || row.providerRef !== null) return false;
      row.providerRef = providerRef;
      row.dispatchAttempts += 1;
      return true;
    },
    async markProcessing(id: string, _key: string, providerRef: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || (row.status !== 'approved' && row.status !== 'requested' && row.status !== 'pending_approval')) return false;
      row.status = 'processing';
      row.providerRef = providerRef;
      row.dispatchAttempts += 1;
      return true;
    },
    async markPaid(id: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || (row.status !== 'processing' && row.status !== 'unknown')) return false;
      row.status = 'paid';
      return true;
    },
    async markFailed(id: string, _reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row || (row.status !== 'processing' && row.status !== 'unknown')) return false;
      row.status = 'failed';
      return true;
    },
    async markFailedBeforeDispatch(id: string, _reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row) return false;
      if (row.providerRef !== null) return false;
      if (!['requested', 'pending_approval', 'approved', 'processing'].includes(row.status)) return false;
      row.status = 'failed';
      row.dispatchAttempts += 1;
      return true;
    },
    async markUnknown(id: string, _reason: string): Promise<boolean> {
      const row = rows.get(id);
      if (!row) return false;
      row.status = 'unknown';
      return true;
    },
    async recordTerminalDispatchFailure(id: string, _reason: string, _code: string): Promise<number> {
      const row = rows.get(id);
      if (row) row.dispatchAttempts += 1;
      return 1;
    },
    async recordDispatchAttemptFailed(id: string, _reason: string): Promise<void> {},
    async deferDispatch(_id: string, _until: Date): Promise<void> {},
    async countDispatchedSince(): Promise<number> { return 0; },
    async recordProviderFee(): Promise<void> {},
  };
  return { repo, rows };
}

function fakeLedger() {
  const entries: Array<{ idempotencyKey: string; postings: Array<{ account: { code: string; scope?: string }; direction: string; amount: bigint }> }> = [];
  return {
    entries,
    async writeEntry(entry: { idempotencyKey: string; postings: Array<{ account: { code: string; scope?: string }; direction: string; amount: bigint }> }) {
      const replay = entries.some((e) => e.idempotencyKey === entry.idempotencyKey);
      if (!replay) entries.push(entry);
      return { entryId: 'e1', written: !replay, postingCount: entry.postings.length };
    },
  };
}

function ok<T>(value: T): ProviderResult<T> {
  return { ok: true, value } as ProviderResult<T>;
}

function stubAdminProvider(behavior: { initiate?: (req: { amount: { amount: bigint }; narration: string }) => ProviderResult<PayoutAck> } = {}) {
  const calls = { initiate: [] as Array<{ amount: { amount: bigint }; narration: string }> };
  const provider = {
    key: 'paystack',
    version: 'v1',
    capabilities: { payouts: true },
    async initiatePayout(req: { amount: { amount: bigint }; narration: string }) {
      calls.initiate.push(req);
      if (!behavior.initiate) throw new Error('stub provider: no initiate behaviour set');
      return behavior.initiate(req);
    },
  } as unknown as PaymentProvider;
  return { provider, calls };
}

function adminDispatcher(
  payouts: unknown,
  ledger: ReturnType<typeof fakeLedger>,
  provider: PaymentProvider,
) {
  return new PayoutDispatcher({
    payouts: payouts as PayoutRepoType,
    ledger: ledger as never,
    providers: new Map([['paystack', provider]]),
    mode: 'all',
    defaultProviderKey: 'paystack',
    log: () => {},
    dispatchIntervalMs: 0,
    dailyDispatchCap: 0,
    sleep: async () => {},
  } as never);
}

function adminPayout(over: Partial<DispatchablePayout> = {}): DispatchablePayout {
  return {
    id: 'po-uuid-admin1',
    publicId: 'po_admin1',
    merchantId: null,
    mode: 'live',
    amountMinor: 500_000n,
    netMinor: 500_000n,
    currency: 'GHS',
    source: 'admin_withdrawal',
    destination: {
      kind: 'mobile_money',
      accountNumber: '233248774213',
      accountName: 'Ama Serwaa',
      bankCode: null,
      network: 'MTN',
    },
    providerKey: 'paystack',
    status: 'approved',
    providerRef: null,
    providerFeeMinor: null,
    dispatchAttempts: 0,
    ...over,
  };
}

test('an admin withdrawal dispatches the pinned net and debits platform equity, never a merchant', async () => {
  const h = fakeAdminPayouts();
  h.repo.seed({ id: 'po-uuid-admin1', publicId: 'po_admin1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubAdminProvider({
    initiate: () => ok({ providerRef: 'PS-9', status: 'processing', raw: {} }),
  });
  const d = adminDispatcher(h.repo, ledger, provider);
  const out = await d.dispatchOne(adminPayout({ narration: 'owner draw' }));
  assert.deepEqual(out, { kind: 'sent', status: 'processing' });
  assert.equal(calls.initiate.length, 1, 'one disbursement to the gateway');
  assert.equal(calls.initiate[0]!.amount.amount, 500_000n, 'the provider is told the pinned net — the full amount, never less');
  assert.equal(calls.initiate[0]!.narration, 'owner draw', 'the admin-supplied narration rides to the gateway');
  assert.equal(ledger.entries.length, 1, 'one initiation entry');
  const entry = ledger.entries[0]!;
  assert.equal(entry.idempotencyKey, 'payout_initiated:po_admin1');
  const posting = (code: string) => entry.postings.find((p) => p.account.code === code);
  assert.deepEqual(
    [posting('platform_equity')?.direction, posting('platform_equity')?.amount],
    ['debit', 500_000n],
  );
  assert.deepEqual(
    [posting('gateway_float')?.direction, posting('gateway_float')?.amount, posting('gateway_float')?.account.scope],
    ['credit', 500_000n, 'paystack'],
  );
  assert.equal(posting('fee_revenue'), undefined, 'no commission is retained on the admin path');
  assert.equal(posting('merchant_payable'), undefined, 'no merchant account is touched');
  assert.equal(posting('merchant_payout'), undefined, 'no merchant account is touched');
});

test('the amount guard refuses an admin row whose net exceeds the requested amount', async () => {
  const h = fakeAdminPayouts();
  h.repo.seed({ id: 'po-uuid-admin1', publicId: 'po_admin1' });
  const ledger = fakeLedger();
  const { provider, calls } = stubAdminProvider({
    initiate: () => ok({ providerRef: 'PS-9', status: 'processing', raw: {} }),
  });
  const d = adminDispatcher(h.repo, ledger, provider);
  const out = await d.dispatchOne(adminPayout({ netMinor: 600_000n }));
  assert.equal(out.kind, 'failed');
  assert.equal(calls.initiate.length, 0, 'the provider is never called');
  assert.equal(ledger.entries.length, 0, 'no ledger entry for a refused payout');
});

test('an already-dispatched admin withdrawal is never re-sent', async () => {
  const h = fakeAdminPayouts();
  h.repo.seed({ id: 'po-uuid-admin1', publicId: 'po_admin1', status: 'processing', providerRef: 'PS-9' });
  const ledger = fakeLedger();
  const { provider, calls } = stubAdminProvider({
    initiate: () => ok({ providerRef: 'PS-9', status: 'processing', raw: {} }),
  });
  const d = adminDispatcher(h.repo, ledger, provider);
  const out = await d.dispatchOne(adminPayout({ status: 'processing', providerRef: 'PS-9' }));
  assert.deepEqual(out, { kind: 'skipped', reason: 'already_dispatched' });
  assert.equal(calls.initiate.length, 0);
  assert.equal(ledger.entries.length, 0);
});

test('a failed admin withdrawal reverses back into platform equity', async () => {
  const h = fakeAdminPayouts();
  h.repo.seed({ id: 'po-uuid-admin1', publicId: 'po_admin1' });
  const ledger = fakeLedger();
  const { provider } = stubAdminProvider({
    initiate: () => ok({ providerRef: 'PS-9', status: 'processing', raw: {} }),
  });
  const d = adminDispatcher(h.repo, ledger, provider);
  const sent = await d.dispatchOne(adminPayout());
  assert.equal(sent.kind, 'sent');
  assert.equal(ledger.entries.length, 1);
  const reversed = await d.failPayout(adminPayout({ status: 'processing', providerRef: 'PS-9' }), 'The gateway reported this disbursement failed.', 0);
  assert.equal(reversed, true, 'the winner writes the reversal');
  assert.equal(ledger.entries.length, 2);
  const entry = ledger.entries[1]!;
  assert.equal(entry.idempotencyKey, 'payout_failed:po_admin1:0');
  const posting = (code: string) => entry.postings.find((p) => p.account.code === code);
  assert.deepEqual([posting('gateway_float')?.direction, posting('gateway_float')?.amount], ['debit', 500_000n]);
  assert.equal(posting('fee_revenue'), undefined, 'nothing to unwind — no commission was ever retained');
  assert.deepEqual([posting('platform_equity')?.direction, posting('platform_equity')?.amount], ['credit', 500_000n]);
});

/* ------------------------------------------------------------------ *
 * Repo — admin rows carry no merchant notification, and the admin
 * payouts list shows them
 * ------------------------------------------------------------------ */

test('markPaid on an admin row notifies nobody; on a merchant row it notifies the merchant', async () => {
  const queries: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = (async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    queries.push(q);
    if (q.includes('FROM payouts WHERE id')) {
      const merchantId = (globalThis as unknown as { __merchantId: string | null }).__merchantId;
      return [{ merchant_id: merchantId, public_id: 'po_x', source: 'admin_withdrawal', net: '500000', currency: 'GHS' }];
    }
    if (q.includes("SET status = 'paid'")) return [{ id: 'row-1' }];
    return [];
  }) as never;
  const repo = new PayoutRepo(sql);
  (globalThis as unknown as { __merchantId: string | null }).__merchantId = null;
  assert.equal(await repo.markPaid('row-1'), true);
  assert.equal(queries.some((q) => q.includes('merchant_notifications')), false, 'no notification attempted for an admin row');
  queries.length = 0;
  (globalThis as unknown as { __merchantId: string | null }).__merchantId = '11111111-1111-4111-8111-111111111111';
  assert.equal(await repo.markPaid('row-1'), true);
  assert.equal(queries.some((q) => q.includes('merchant_notifications')), true, 'the merchant still gets their paid notice');
});

test('the admin payouts list shows an admin withdrawal with null merchant fields', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = (async () => [{
    id: 'row-1', public_id: 'po_admin1', amount: '500000', currency: 'GHS', status: 'paid',
    commission: '0', net: '500000', provider_key: 'paystack',
    destination_kind: 'mobile_money', destination_account: '233248774213',
    destination_name: 'DANIEL ADDEI', destination_network: 'MTN',
    requested_at: '2026-11-28T11:10:00Z', failure_reason: null, source: 'admin_withdrawal',
    scheduled_for: null, merchant_public_id: null, legal_name: null, merchant_email: null,
    approvals: 0, decisions: [],
  }]) as never;
  const repo = new AdminRepo(sql);
  const rows = await repo.listPayouts({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.publicId, 'po_admin1');
  assert.equal(rows[0]!.source, 'admin_withdrawal');
  assert.equal(rows[0]!.merchantPublicId, null);
  assert.equal(rows[0]!.merchantName, null);
});
