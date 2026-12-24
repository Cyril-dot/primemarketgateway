/**
 * Auto-sweep (owner order, 2026-11-27).
 *
 * Two parts:
 *   1. maybeSweep (packages/worker/src/sweep.ts) with a stubbed
 *      adapter + in-memory repo: threshold, chunking at Yebeck's
 *      GH₵10,000 per-disbursement cap, round-robin across wallets,
 *      no-wallet / below-threshold no-ops, failed disbursement
 *      logged (not blindly retried), in-flight guard, and the pure
 *      pickNextWallet rotation.
 *   2. The admin endpoints (GET/PUT /v1/admin/settings/sweep,
 *      POST/DELETE .../sweep/wallet, GET /v1/admin/sweep-logs) over
 *      HTTP with a fake sql emulating the sweep tables.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { handleAuthRoutes } from '@primemarketpay/api';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';
import { ProviderError } from '@primemarketpay/providers-contract';
import {
  SweepRepo,
  pickNextWallet,
  DEFAULT_SWEEP_THRESHOLD_MINOR,
  type SweepWallet,
} from '@primemarketpay/db';
import { maybeSweep, type SweepAdapter } from '@primemarketpay/worker/sweep';

/* ------------------------------------------------------------------ *
 * In-memory repo stub (same interface maybeSweep uses)
 * ------------------------------------------------------------------ */

interface FakeLog {
  id: string;
  amountMinor: bigint;
  adminUserId: string;
  adminName: string;
  destinationKind: string;
  destinationAccount: string;
  destinationNetwork: string | null;
  destinationBankCode: string | null;
  yebeckReference: string | null;
  status: 'sending' | 'sent' | 'failed';
  failureReason: string | null;
  createdAt: string;
}

function wallet(adminUserId: string, adminName: string, accountNumber: string): SweepWallet {
  return {
    id: `w-${adminUserId}`,
    adminUserId,
    adminName,
    destinationKind: 'mobile_money',
    accountNumber,
    network: 'MTN',
    bankCode: null,
    accountName: adminName,
    createdAt: '2026-11-27T00:00:00Z',
  };
}

class FakeRepo {
  wallets: SweepWallet[];
  logs: FakeLog[] = [];
  thresholdMinor: bigint = DEFAULT_SWEEP_THRESHOLD_MINOR;
  private seq = 0;

  constructor(wallets: SweepWallet[]) {
    this.wallets = wallets;
  }

  async getThresholdMinor(): Promise<bigint> {
    return this.thresholdMinor;
  }

  async listWallets(): Promise<SweepWallet[]> {
    return this.wallets;
  }

  async getLastSweepAdminUserId(): Promise<string | null> {
    const last = [...this.logs].reverse().find((l) => l.status === 'sending' || l.status === 'sent');
    return last?.adminUserId ?? null;
  }

  async insertSweepLog(w: SweepWallet, amountMinor: bigint, opts: { guardInFlight: boolean }): Promise<string | null> {
    if (opts.guardInFlight && this.logs.some((l) => l.status === 'sending')) return null;
    const id = `log-${++this.seq}`;
    this.logs.push({
      id,
      amountMinor,
      adminUserId: w.adminUserId,
      adminName: w.adminName,
      destinationKind: w.destinationKind,
      destinationAccount: w.accountNumber,
      destinationNetwork: w.network,
      destinationBankCode: w.bankCode,
      yebeckReference: null,
      status: 'sending',
      failureReason: null,
      createdAt: new Date().toISOString(),
    });
    return id;
  }

  async completeSweep(logId: string, outcome: { yebeckReference: string } | { failureReason: string }): Promise<void> {
    const row = this.logs.find((l) => l.id === logId);
    if (!row) return;
    if ('yebeckReference' in outcome) {
      row.status = 'sent';
      row.yebeckReference = outcome.yebeckReference;
    } else {
      row.status = 'failed';
      row.failureReason = outcome.failureReason;
    }
  }
}

/** Adapter stub whose available balance falls as disbursements land, like a real float. */
function stubAdapter(opts: { startBalanceMinor: bigint; failNext?: boolean } = { startBalanceMinor: 0n }) {
  let balanceMinor = opts.startBalanceMinor;
  let refSeq = 0;
  const calls: Array<{ amountMinor: bigint; wallet: string }> = [];
  const adapter: SweepAdapter = {
    async getAvailableBalance() {
      return Number(balanceMinor) / 100;
    },
    async initiatePayout(req) {
      const amountMinor = BigInt(req.amount.amount);
      calls.push({ amountMinor, wallet: (req.destination as { msisdn: string }).msisdn ?? '' });
      if (opts.failNext) {
        opts.failNext = false;
        return {
          ok: false as const,
          error: new ProviderError({
            code: 'INSUFFICIENT_FUNDS',
            message: 'Yebeck float is short',
            providerKey: 'yebeck',
            adapterVersion: 'v1',
          }),
        };
      }
      balanceMinor -= amountMinor;
      refSeq += 1;
      return { ok: true as const, value: { providerRef: `MVN-SWEEP-${String(refSeq).padStart(3, '0')}`, status: 'processing' as const } };
    },
  };
  return { adapter, calls, get balanceMinor() { return balanceMinor; } };
}

const noopLog = () => {};

test('pickNextWallet rotates in set order and wraps', () => {
  const wallets = [wallet('a', 'Admin A', '0244000001'), wallet('b', 'Admin B', '0244000002')];
  assert.equal(pickNextWallet(wallets, null), 0, 'no sweeps yet → first wallet');
  assert.equal(pickNextWallet(wallets, 'a'), 1, 'after A → B');
  assert.equal(pickNextWallet(wallets, 'b'), 0, 'after B → wraps to A');
  assert.equal(pickNextWallet(wallets, 'gone'), 0, 'last wallet removed → first wallet');
  assert.equal(pickNextWallet([], null), -1, 'no wallets → -1');
  assert.equal(pickNextWallet([wallets[0]!], 'a'), 0, 'one wallet → itself');
});

test('balance at threshold sweeps the FULL balance in ≤GH₵10,000 chunks, one log row per chunk, same wallet', async () => {
  const repo = new FakeRepo([wallet('a', 'Admin A', '0244000001')]);
  const { adapter, calls } = stubAdapter({ startBalanceMinor: 2_500_000n });
  const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  assert.equal(outcome.swept, true);
  if (!outcome.swept) return;
  assert.equal(outcome.totalMinor, 2_500_000n);
  assert.equal(outcome.chunks, 3);
  assert.equal(outcome.wallet.adminUserId, 'a');
  assert.deepEqual(
    repo.logs.map((l) => l.amountMinor),
    [1_000_000n, 1_000_000n, 500_000n],
    'GH₵25,000 → GH₵10,000 + GH₵10,000 + GH₵5,000',
  );
  assert.ok(repo.logs.every((l) => l.status === 'sent'), 'every chunk sent');
  assert.ok(repo.logs.every((l) => l.adminUserId === 'a'), 'all chunks to the same wallet');
  assert.deepEqual(
    repo.logs.map((l) => l.yebeckReference),
    ['MVN-SWEEP-001', 'MVN-SWEEP-002', 'MVN-SWEEP-003'],
    'each chunk carries its own Yebeck reference',
  );
  assert.equal(calls.length, 3);
});

test('round-robin: first sweep → first wallet, next → second, next → first again', async () => {
  const repo = new FakeRepo([
    wallet('a', 'Admin A', '0244000001'),
    wallet('b', 'Admin B', '0244000002'),
  ]);
  const sweepOnce = async (balanceMinor: bigint) => {
    const { adapter } = stubAdapter({ startBalanceMinor: balanceMinor });
    return maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  };
  const first = await sweepOnce(600_000n);
  assert.equal(first.swept, true);
  if (first.swept) assert.equal(first.wallet.adminUserId, 'a');
  const second = await sweepOnce(600_000n);
  assert.equal(second.swept, true);
  if (second.swept) assert.equal(second.wallet.adminUserId, 'b');
  const third = await sweepOnce(600_000n);
  assert.equal(third.swept, true);
  if (third.swept) assert.equal(third.wallet.adminUserId, 'a', 'wraps back to the first wallet');
});

test('one wallet set → every sweep goes there', async () => {
  const repo = new FakeRepo([wallet('b', 'Admin B', '0244000002')]);
  for (let i = 0; i < 2; i++) {
    const { adapter } = stubAdapter({ startBalanceMinor: 500_000n });
    const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
    assert.equal(outcome.swept, true);
    if (outcome.swept) assert.equal(outcome.wallet.adminUserId, 'b');
  }
});

test('no wallet set → no sweep, no provider call', async () => {
  const repo = new FakeRepo([]);
  const { adapter, calls } = stubAdapter({ startBalanceMinor: 9_999_999n });
  const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  assert.deepEqual(outcome, { swept: false, reason: 'no-wallet' });
  assert.equal(calls.length, 0);
  assert.equal(repo.logs.length, 0);
});

test('balance below threshold → no sweep, no provider call', async () => {
  const repo = new FakeRepo([wallet('a', 'Admin A', '0244000001')]);
  const { adapter, calls } = stubAdapter({ startBalanceMinor: 499_999n });
  const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  assert.deepEqual(outcome, { swept: false, reason: 'below-threshold' });
  assert.equal(calls.length, 0);
  assert.equal(repo.logs.length, 0);
});

test('balance exactly at threshold sweeps', async () => {
  const repo = new FakeRepo([wallet('a', 'Admin A', '0244000001')]);
  const { adapter } = stubAdapter({ startBalanceMinor: 500_000n });
  const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  assert.equal(outcome.swept, true);
});

test('a failed disbursement is logged failed with the reason and NOT retried — the next settlement re-evaluates', async () => {
  const repo = new FakeRepo([wallet('a', 'Admin A', '0244000001')]);
  const stub = stubAdapter({ startBalanceMinor: 600_000n, failNext: true });
  const first = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter: stub.adapter, log: noopLog });
  assert.equal(first.swept, false, 'nothing sent on the failed attempt');
  assert.equal(repo.logs.length, 1);
  assert.equal(repo.logs[0]!.status, 'failed');
  assert.match(repo.logs[0]!.failureReason ?? '', /INSUFFICIENT_FUNDS/);
  assert.equal(stub.calls.length, 1, 'exactly one disbursement attempted');
  assert.equal(stub.balanceMinor, 600_000n, 'the balance never moved');

  // Next settlement event: the balance is still high, so it tries
  // again — and this time it lands.
  const second = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter: stub.adapter, log: noopLog });
  assert.equal(second.swept, true);
  assert.equal(repo.logs.filter((l) => l.status === 'sent').length, 1);
  assert.equal(repo.logs.filter((l) => l.status === 'failed').length, 1, 'the failed row stays as history');
});

test('an in-flight sweep blocks a second settlement event from double-sweeping', async () => {
  const repo = new FakeRepo([wallet('a', 'Admin A', '0244000001')]);
  // A 'sending' row from a settlement event still in flight.
  await repo.insertSweepLog(repo.wallets[0]!, 500_000n, { guardInFlight: false });
  const { adapter, calls } = stubAdapter({ startBalanceMinor: 600_000n });
  const outcome = await maybeSweep({ repo: repo as unknown as SweepRepo, adapter, log: noopLog });
  assert.deepEqual(outcome, { swept: false, reason: 'in-flight' });
  assert.equal(calls.length, 0, 'no disbursement attempted while one is in flight');
  assert.equal(repo.logs.length, 1, 'no second log row claimed');
});

/* ------------------------------------------------------------------ *
 * Admin endpoints over HTTP (fake sql emulating the sweep tables)
 * ------------------------------------------------------------------ */

const ADMIN_TOKEN = 'sweep-test-admin-token';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

interface FakeDb {
  thresholdMinor: string;
  wallets: Array<Record<string, string | null>>;
  logs: Array<Record<string, string | null>>;
}

function sweepAdminHarness(db: FakeDb, lookup: ((input: unknown) => Promise<{ ok: boolean; accountName?: string; message?: string }>) | undefined) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('sweep_threshold_minor') && q.includes('SELECT')) {
      return [{ threshold: db.thresholdMinor }];
    }
    if (q.includes('UPDATE platform_settings') && q.includes('sweep_threshold_minor')) {
      db.thresholdMinor = String(values[0]);
      return [];
    }
    if (q.includes('FROM sweep_wallets') && q.includes('WHERE is_active')) {
      return db.wallets;
    }
    if (q.includes('INSERT INTO sweep_wallets')) {
      const row: Record<string, string | null> = {
        id: values[0], admin_user_id: values[1], admin_name: values[2],
        destination_kind: values[3], account_number: values[4], network: values[5],
        bank_code: values[6], account_name: values[7], created_at: '2026-11-27T10:00:00Z',
      };
      const at = db.wallets.findIndex((w) => w.admin_user_id === row.admin_user_id);
      if (at >= 0) db.wallets[at] = row;
      else db.wallets.push(row);
      return [row];
    }
    if (q.includes('DELETE FROM sweep_wallets')) {
      const before = db.wallets.length;
      db.wallets = db.wallets.filter((w) => w.admin_user_id !== values[0]);
      return before > db.wallets.length ? [{ id: 'x' }] : [];
    }
    if (q.includes('FROM sweep_logs') && q.includes('ORDER BY created_at DESC')) {
      return [...db.logs].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    if (q.includes('FROM sweep_logs') && q.includes('GROUP BY')) {
      const perDay = new Map<string, bigint>();
      for (const l of db.logs) {
        if (l.status !== 'sent') continue;
        const day = String(l.created_at).slice(0, 10);
        perDay.set(day, (perDay.get(day) ?? 0n) + BigInt(l.amount_minor as string));
      }
      return [...perDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([day, total]) => ({ day, total: String(total) }));
    }
    if (q.includes('FROM sweep_logs') && q.includes('COALESCE(SUM')) {
      const total = db.logs.filter((l) => l.status === 'sent').reduce((s, l) => s + BigInt(l.amount_minor as string), 0n);
      return [{ total: String(total) }];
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
  const admin = {
    async findAdminById(id: string) {
      if (id !== ADMIN_ID) return null;
      return { id: ADMIN_ID, email: 'owner@example.com', name: 'Admin One', role: 'owner' };
    },
  };
  const deps = {
    admin: admin as never,
    sessions: sessions as never,
    identity: {} as never,
    sql,
    secure: false,
    ...(lookup ? { lookupAccountName: lookup } : {}),
    log: () => {},
  } as unknown as Parameters<typeof handleAuthRoutes>[3];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleAuthRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  return { server };
}

async function withSweepAdmin(
  db: FakeDb,
  lookup: ((input: unknown) => Promise<{ ok: boolean; accountName?: string; message?: string }>) | undefined,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const h = sweepAdminHarness(db, lookup);
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => h.server.close(() => r()));
  }
}

const COOKIE = { cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}` };

function emptyDb(): FakeDb {
  return { thresholdMinor: '500000', wallets: [], logs: [] };
}

function logRow(over: Record<string, string | null>): Record<string, string | null> {
  return {
    id: 'log-1', amount_minor: '600000', admin_user_id: ADMIN_ID, admin_name: 'Admin One',
    destination_kind: 'mobile_money', destination_account: '0244000001', destination_network: 'MTN',
    destination_bank_code: null, yebeck_reference: 'MVN-SWEEP-001', status: 'sent',
    failure_reason: null, created_at: '2026-11-27T10:00:00Z', completed_at: '2026-11-27T10:00:05Z',
    ...over,
  };
}

test('GET /v1/admin/settings/sweep returns the threshold and the configured wallets', async () => {
  const db = emptyDb();
  db.wallets.push({
    id: 'w-1', admin_user_id: ADMIN_ID, admin_name: 'Admin One', destination_kind: 'mobile_money',
    account_number: '0244000001', network: 'MTN', bank_code: null, account_name: 'Admin One',
    created_at: '2026-11-27T09:00:00Z',
  });
  await withSweepAdmin(db, undefined, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep`, { headers: COOKIE });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { threshold_minor: string; wallets: Array<{ admin_name: string }> };
    assert.equal(body.threshold_minor, '500000');
    assert.equal(body.wallets.length, 1);
    assert.equal(body.wallets[0]!.admin_name, 'Admin One');
  });
});

test('PUT /v1/admin/settings/sweep sets the threshold; a bad value is 400', async () => {
  const db = emptyDb();
  await withSweepAdmin(db, undefined, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({ threshold_minor: 750000 }),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { threshold_minor: string }).threshold_minor, '750000');
    assert.equal(db.thresholdMinor, '750000');
    const bad = await fetch(`${base}/v1/admin/settings/sweep`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({ threshold_minor: -1 }),
    });
    assert.equal(bad.status, 400);
  });
});

test('POST /v1/admin/settings/sweep/wallet saves the caller wallet with the VERIFIED name', async () => {
  const db = emptyDb();
  const lookup = async () => ({ ok: true as const, accountName: 'Ama Serwaa' });
  await withSweepAdmin(db, lookup, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep/wallet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({
        destination_kind: 'mobile_money', account_number: '0244000001', network: 'MTN',
        account_name: 'Typed Name (ignored — Yebeck names it)',
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { wallet: { admin_name: string; account_name: string; account_number: string } };
    assert.equal(body.wallet.admin_name, 'Admin One');
    assert.equal(body.wallet.account_name, 'Ama Serwaa', 'the verified name replaces the typed one');
    assert.equal(db.wallets.length, 1);
  });
});

test('POST wallet with a lookup that finds no account → saves with the typed name, never a 422', async () => {
  const db = emptyDb();
  const lookup = async () => ({ ok: false as const, message: 'The recipient account could not be verified. Check the details and try again.', reason: 'no_account' as const });
  await withSweepAdmin(db, lookup, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep/wallet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({
        destination_kind: 'mobile_money', account_number: '0244000001', network: 'MTN',
        account_name: 'Typed Name',
      }),
    });
    assert.equal(res.status, 200, 'a lookup that finds no account never refuses the save — the disbursement is the final check');
    const body = (await res.json()) as { wallet: { account_name: string } };
    assert.equal(body.wallet.account_name, 'Typed Name', 'the typed name stands when the lookup names nobody');
    assert.equal(db.wallets.length, 1, 'the wallet was saved');
  });
});

test('POST wallet with a lookup that throws → saves with the typed name', async () => {
  const db = emptyDb();
  const lookup = async () => { throw new Error('Yebeck account-name lookup failed (HTTP 500)'); };
  await withSweepAdmin(db, lookup, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep/wallet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({
        destination_kind: 'mobile_money', account_number: '0244000001', network: 'MTN',
        account_name: 'Typed Name',
      }),
    });
    assert.equal(res.status, 200, 'a lookup that cannot run never refuses the save');
    const body = (await res.json()) as { wallet: { account_name: string } };
    assert.equal(body.wallet.account_name, 'Typed Name');
    assert.equal(db.wallets.length, 1);
  });
});

test('POST wallet validates the destination — bad network is 400', async () => {
  const db = emptyDb();
  await withSweepAdmin(db, undefined, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep/wallet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...COOKIE },
      body: JSON.stringify({
        destination_kind: 'mobile_money', account_number: '0244000001', network: 'VODAFONE',
      }),
    });
    assert.equal(res.status, 400);
    assert.equal(db.wallets.length, 0);
  });
});

test('DELETE /v1/admin/settings/sweep/wallet removes the caller wallet', async () => {
  const db = emptyDb();
  db.wallets.push({
    id: 'w-1', admin_user_id: ADMIN_ID, admin_name: 'Admin One', destination_kind: 'mobile_money',
    account_number: '0244000001', network: 'MTN', bank_code: null, account_name: 'Admin One',
    created_at: '2026-11-27T09:00:00Z',
  });
  await withSweepAdmin(db, undefined, async (base) => {
    const res = await fetch(`${base}/v1/admin/settings/sweep/wallet`, {
      method: 'DELETE',
      headers: COOKIE,
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { deleted: boolean }).deleted, true);
    assert.equal(db.wallets.length, 0);
  });
});

test('GET /v1/admin/sweep-logs returns rows newest first with per-day and grand totals (sent only)', async () => {
  const db = emptyDb();
  db.logs.push(
    logRow({ id: 'log-1', amount_minor: '600000', created_at: '2026-11-27T10:00:00Z' }),
    logRow({ id: 'log-2', amount_minor: '500000', admin_name: 'Admin Two', created_at: '2026-11-27T11:00:00Z' }),
    logRow({ id: 'log-3', amount_minor: '700000', created_at: '2026-11-26T10:00:00Z' }),
    logRow({ id: 'log-4', amount_minor: '999999', status: 'failed', failure_reason: 'INSUFFICIENT_FUNDS: Yebeck float is short', created_at: '2026-11-27T12:00:00Z' }),
  );
  await withSweepAdmin(db, undefined, async (base) => {
    const res = await fetch(`${base}/v1/admin/sweep-logs`, { headers: COOKIE });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: Array<{ id: string; status: string }>;
      per_day: Array<{ day: string; total_minor: string }>;
      grand_total_minor: string;
    };
    assert.deepEqual(body.data.map((r) => r.id), ['log-4', 'log-2', 'log-1', 'log-3'], 'newest first');
    assert.deepEqual(body.per_day, [
      { day: '2026-11-27', total_minor: '1100000' },
      { day: '2026-11-26', total_minor: '700000' },
    ], 'failed rows never count toward a day total');
    assert.equal(body.grand_total_minor, '1800000', 'GH₵18,000 sent in total');
  });
});
