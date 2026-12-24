/**
 * Manual payouts are never dispatched (owner order, 2026-11-23).
 *
 * LEGACY only: the manual path (admin pays outside PrimeMarket Pay, then
 * marks paid) was REMOVED 2026-11-27 with the Yebeck integration —
 * withdrawals are automatic now and the mark-paid endpoint is gone.
 * Rows stamped provider_key 'manual' still exist in the database,
 * and the dispatcher guard below is what keeps them from ever being
 * auto-dispatched. A manual payout row carries provider_key 'manual'
 * and status `requested` (then `approved` after admin approval — the
 * approval endpoint is gone now, so no NEW row is created that way).
 * It must NEVER be auto-dispatched.
 *
 * The approval lock itself was REMOVED 2026-11-27 (owner order):
 * gateway rows parked as `requested` / `pending_approval` by the old
 * ≥ GH₵1,000 lock ARE picked back up by findDueForDispatch and sent
 * — only the 'manual' provider_key keeps a row out of the sweep.
 *
 * Contracts pinned here:
 *   - dispatchOne: a row with providerKey 'manual' returns
 *     { kind: 'skipped', reason: 'manual_payout' } with an INFO log
 *     (never an error) and records NOTHING — no provider call, no
 *     failed attempt, no deferral, no status change. The guard sits
 *     at the very top of dispatchOne, before the pause/cap gates and
 *     before any provider lookup: without it, providers.get('manual')
 *     would be undefined and the row would collect a failed attempt
 *     plus an error log. Even the sweep is safe if such a row ever
 *     slips through findDueForDispatch.
 *   - findDueForDispatch: never returns a manual row, in either
 *     select (the with-fee one or the pre-migration-027 fallback).
 *     The fake `sql` below emulates Postgres for exactly the clauses
 *     the query carries — it applies the manual exclusion only when
 *     the query text itself contains it, so this test fails on the
 *     old SQL and passes on the new one.
 *   - Unchanged auto-flow behaviour: a legacy 'payteller'-stamped
 *     approved row still hits the capabilities check — and, under
 *     the two-strike rule (owner order, 2026-11-27, refined), the
 *     same refusal on the next sweep marks it `failed` instead of
 *     leaving it `approved` forever.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PayoutRepo, type DispatchablePayout } from '@primemarketpay/db';
import { PayoutDispatcher } from '@primemarketpay/worker';

/* ------------------------------------------------------------------ *
 * Dispatcher harness
 * ------------------------------------------------------------------ */

interface LogLine { level: string; msg: string; fields?: Record<string, unknown> }

function dispatcherHarness(opts: { paused?: boolean; yebeckLookup?: (input: unknown) => Promise<string | null> } = {}) {
  const logs: LogLine[] = [];
  const attempted: string[] = [];
  const failedAttempts: string[] = [];
  const strikes: Array<{ id: string; reason: string; code: string }> = [];
  const failedBeforeDispatch: Array<{ id: string; reason: string }> = [];
  const strikeState = new Map<string, { code: string | null; count: number }>();
  const deferred: string[] = [];
  const markedProcessing: string[] = [];
  const markedPaid: string[] = [];
  const makeProvider = (providerKey: string, payouts: boolean) => ({
    key: providerKey,
    capabilities: { collections: true, payouts },
    async initiatePayout(req: { payoutId: string }) {
      attempted.push(`${providerKey}:${req.payoutId}`);
      return { ok: true, value: { providerRef: `${providerKey.toUpperCase()}_REF`, status: 'processing' as const } };
    },
    async queryPayoutStatus() {
      return { ok: true, value: { status: 'succeeded', providerRef: `${providerKey.toUpperCase()}_REF` } };
    },
  });
  const payouts = {
    async findDueForDispatch() { return due; },
    async findProcessing() { return []; },
    async markProcessing(id: string) { markedProcessing.push(id); return true; },
    async markPaid(id: string) { markedPaid.push(id); return true; },
    async markFailed() { return true; },
    async markFailedBeforeDispatch(id: string, reason: string) { failedBeforeDispatch.push({ id, reason }); return true; },
    async markUnknown() { return true; },
    async recordTerminalDispatchFailure(id: string, reason: string, code: string) {
      strikes.push({ id, reason, code });
      const prev = strikeState.get(id) ?? { code: null, count: 0 };
      const count = prev.code === code ? prev.count + 1 : 1;
      strikeState.set(id, { code, count });
      return count;
    },
    async recordDispatchAttemptFailed(id: string) { failedAttempts.push(id); },
    async recordProviderFee() {},
    async deferDispatch(id: string) { deferred.push(id); },
  };
  const ledger = { async writeEntry() { return { written: true }; } };
  const due: DispatchablePayout[] = [];
  const yebeckProvider = makeProvider('yebeck', true) as unknown as Record<string, unknown>;
  if (opts.yebeckLookup) yebeckProvider.lookupAccountName = opts.yebeckLookup;
  const dispatcher = new PayoutDispatcher({
    payouts: payouts as never,
    ledger: ledger as never,
    providers: new Map([
      ['blupay', makeProvider('blupay', true) as never],
      ['payteller', makeProvider('payteller', false) as never],
      ['yebeck', yebeckProvider as never],
    ]),
    mode: 'live',
    defaultProviderKey: 'blupay',
    dispatchIntervalMs: 1,
    sleep: async () => {},
    ...(opts.paused !== undefined ? { payoutsPaused: async () => opts.paused as boolean } : {}),
    log: (level, msg, fields) => { logs.push({ level, msg, fields }); },
  });
  return { dispatcher, due, logs, attempted, failedAttempts, strikes, failedBeforeDispatch, deferred, markedProcessing, markedPaid };
}

function payoutRow(overrides: Partial<DispatchablePayout> = {}): DispatchablePayout {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    publicId: 'po_manual1',
    merchantId: 'mrc_1',
    mode: 'live',
    amountMinor: 10_000n,
    netMinor: 9_500n,
    currency: 'GHS',
    source: 'merchant_requested',
    destination: { kind: 'mobile_money', accountNumber: '0244000000', accountName: 'Ama', bankCode: null, network: 'MTN' },
    providerKey: 'manual',
    providerFeeMinor: null,
    dispatchAttempts: 0,
    ...overrides,
  } as DispatchablePayout;
}

test('dispatcher: a manual row is skipped quietly — no provider call, no recorded attempt, info log only', async () => {
  const h = dispatcherHarness();
  const outcome = await h.dispatcher.dispatchOne(payoutRow());
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'manual_payout' });
  assert.deepEqual(h.attempted, [], 'no provider is ever called for a manual payout');
  assert.deepEqual(h.failedAttempts, [], 'a manual skip records no dispatch failure');
  assert.deepEqual(h.deferred, [], 'a manual skip schedules no deferral');
  assert.deepEqual(h.markedProcessing, [], 'a manual row is never marked processing');
  assert.deepEqual(h.markedPaid, [], 'a manual row is never marked paid by the dispatcher');
  assert.equal(h.logs.filter((l) => l.level === 'error').length, 0, 'a manual skip is not an error');
  const infos = h.logs.filter((l) => l.level === 'info');
  assert.equal(infos.length, 1, 'exactly one info log');
  assert.match(infos[0]!.msg, /manual payout/i);
  assert.equal(infos[0]!.fields?.payoutId, 'po_manual1');
});

test('dispatcher: the manual guard sits before the pause gate — a paused manual row still reports manual_payout', async () => {
  const h = dispatcherHarness({ paused: true });
  const outcome = await h.dispatcher.dispatchOne(payoutRow());
  assert.deepEqual(outcome, { kind: 'skipped', reason: 'manual_payout' });
  assert.deepEqual(h.attempted, []);
  assert.deepEqual(h.failedAttempts, []);
});

test('dispatcher: a manual row that slips into the sweep is skipped the same way', async () => {
  const h = dispatcherHarness();
  h.due.push(payoutRow());
  const result = await h.dispatcher.sweep();
  assert.deepEqual(result, { examined: 1, sent: 0, failed: 0, skipped: 1 });
  assert.deepEqual(h.attempted, [], 'the sweep never calls a provider for a manual row');
  assert.deepEqual(h.failedAttempts, [], 'the sweep records no failure for a manual row');
});

test('dispatcher: a legacy payteller-stamped approved row hits the capabilities check and goes through the two-strike rule (owner order, 2026-11-27, refined)', async () => {
  const h = dispatcherHarness();
  const row = payoutRow({ publicId: 'po_payteller1', providerKey: 'payteller' });
  const outcome = await h.dispatcher.dispatchOne(row);
  assert.deepEqual(outcome, { kind: 'failed', reason: '"payteller" adapter does not support payouts' });
  assert.deepEqual(h.attempted, [], 'a provider with no payout capability is never asked to send');
  assert.deepEqual(h.strikes.map((s) => s.code), ['NO_PAYOUT_CAPABILITY'], 'the refusal is strike 1, not an instant fail');
  assert.equal(h.failedBeforeDispatch.length, 0, 'a single failed sweep never marks the payout failed');
  assert.deepEqual(h.failedAttempts, [], 'no separate attempt record — the strike stamps the attempt itself');
  assert.equal(h.logs.filter((l) => l.level === 'error').length, 1, 'the payteller refusal is still an error log');
  await h.dispatcher.dispatchOne(row);
  assert.deepEqual(h.failedBeforeDispatch.map((f) => f.id), [row.id], 'the same refusal on the next sweep is strike 2 — marked failed, so a human sees it instead of money going out on the wrong rail');
});

/* ------------------------------------------------------------------ *
 * findDueForDispatch — fake sql that emulates Postgres for the
 * clauses the query carries
 * ------------------------------------------------------------------ */

interface SeedRow {
  id: string; public_id: string; merchant_id: string; mode: string;
  amount_minor: string; net_minor: string; currency: string;
  source: 'merchant_requested' | 'auto_withdrawal' | 'payout_account';
  destination_kind: string; destination_account: string; destination_name: string;
  destination_network: string | null; provider_key: string | null;
  provider_fee_minor: string | null; dispatch_attempts: number;
  status: string; scheduled_for: string | null; requested_at: string;
}

function seedRows(): SeedRow[] {
  return [
    {
      id: '66666666-6666-4666-8666-666666666666', public_id: 'po_auto1',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '10000', net_minor: '9500', currency: 'GHS',
      source: 'merchant_requested', destination_kind: 'mobile_money',
      destination_account: '0244000000', destination_name: 'Ama', destination_network: 'MTN',
      provider_key: 'blupay', provider_fee_minor: null, dispatch_attempts: 0,
      status: 'approved', scheduled_for: null, requested_at: '2026-11-23T08:00:00Z',
    },
    {
      id: '77777777-7777-4777-8777-777777777777', public_id: 'po_manual1',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '20000', net_minor: '19000', currency: 'GHS',
      source: 'merchant_requested', destination_kind: 'mobile_money',
      destination_account: '0244000001', destination_name: 'Kwame', destination_network: 'MTN',
      provider_key: 'manual', provider_fee_minor: null, dispatch_attempts: 0,
      status: 'approved', scheduled_for: null, requested_at: '2026-11-23T07:59:00Z',
    },
    {
      id: '88888888-8888-4888-8888-888888888888', public_id: 'po_unpinned',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '5000', net_minor: '4750', currency: 'GHS',
      source: 'auto_withdrawal', destination_kind: 'mobile_money',
      destination_account: '0244000002', destination_name: 'Esi', destination_network: 'TELECEL',
      provider_key: null, provider_fee_minor: null, dispatch_attempts: 0,
      status: 'approved', scheduled_for: null, requested_at: '2026-11-23T08:01:00Z',
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', public_id: 'po_legacy_req',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '140000', net_minor: '140000', currency: 'GHS',
      source: 'payout_account', destination_kind: 'mobile_money',
      destination_account: '0244000005', destination_name: 'Kojo', destination_network: 'MTN',
      provider_key: 'yebeck', provider_fee_minor: null, dispatch_attempts: 0,
      // The GH₵1,400 payout parked by the removed ≥ GH₵1,000 approval
      // lock (owner order, 2026-11-27) — the worker sweep must pick
      // it back up and send it, not leave it pending.
      status: 'requested', scheduled_for: null, requested_at: '2026-11-23T07:57:00Z',
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', public_id: 'po_legacy_pend',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '250000', net_minor: '250000', currency: 'GHS',
      source: 'payout_account', destination_kind: 'mobile_money',
      destination_account: '0244000006', destination_name: 'Ama Serwaa', destination_network: 'TELECEL',
      provider_key: 'yebeck', provider_fee_minor: null, dispatch_attempts: 0,
      // Parked as pending_approval by the old lock — same re-drive.
      status: 'pending_approval', scheduled_for: null, requested_at: '2026-11-23T07:56:00Z',
    },
    {
      id: '99999999-9999-4999-8999-999999999999', public_id: 'po_manual_req',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '30000', net_minor: '28500', currency: 'GHS',
      source: 'merchant_requested', destination_kind: 'mobile_money',
      destination_account: '0244000003', destination_name: 'Yaw', destination_network: 'MTN',
      provider_key: 'manual', provider_fee_minor: null, dispatch_attempts: 0,
      status: 'requested', scheduled_for: null, requested_at: '2026-11-23T07:58:00Z',
    },
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', public_id: 'po_future',
      merchant_id: '11111111-1111-4111-8111-111111111111', mode: 'live',
      amount_minor: '40000', net_minor: '38000', currency: 'GHS',
      source: 'auto_withdrawal', destination_kind: 'mobile_money',
      destination_account: '0244000004', destination_name: 'Akos', destination_network: 'MTN',
      provider_key: 'blupay', provider_fee_minor: null, dispatch_attempts: 0,
      status: 'approved', scheduled_for: '2999-01-01T00:00:00Z', requested_at: '2026-11-23T08:02:00Z',
    },
  ];
}

function repoHarness(opts: { throwOnWithFee?: boolean } = {}) {
  const rows = seedRows();
  const seenQueries: string[] = [];
  // A postgres.js/neon-style tag: calling it returns a thenable
  // carrying its text + values; awaiting it resolves with the
  // canned rows. The canned filter emulates Postgres ONLY for the
  // clauses present in the query text — the manual exclusion
  // applies only when the query itself carries it, so a query
  // without the clause returns the manual row too.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tag = (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    const stmt = {
      q, values,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      then: (resolve: (v: any) => void, reject: (e: any) => void) => {
        try { resolve(canned(q)); } catch (e) { reject(e); }
      },
    };
    return stmt;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const canned = (q: string): any[] => {
    seenQueries.push(q);
    if (!q.includes('FROM payouts')) return [];
    if (opts.throwOnWithFee && q.includes('provider_fee_minor')) {
      throw new Error('column "provider_fee_minor" does not exist');
    }
    const now = new Date();
    const excludesManual = q.includes("provider_key IS DISTINCT FROM 'manual'");
    // The status clause: the query carries an IN list over the three
    // dispatchable statuses (approved, requested, pending_approval)
    // since the approval lock was removed (owner order, 2026-11-27).
    // Emulate Postgres for exactly the statuses the query names —
    // a query without the IN list falls back to 'approved' only.
    const statuses = q.includes("'pending_approval'")
      ? ['approved', 'requested', 'pending_approval']
      : ['approved'];
    return rows
      .filter((r) => statuses.includes(r.status))
      .filter((r) => r.scheduled_for === null || new Date(r.scheduled_for) <= now)
      .filter((r) => !excludesManual || r.provider_key !== 'manual')
      .sort((a, b) => a.requested_at.localeCompare(b.requested_at))
      .map((r) => {
        const { status: _status, scheduled_for: _scheduledFor, requested_at: _requestedAt, ...row } = r;
        return q.includes('provider_fee_minor') ? row : { ...row, provider_fee_minor: undefined };
      });
  };
  const repo = new PayoutRepo(tag as never);
  return { repo, seenQueries };
}

test('findDueForDispatch: never returns a manual row — approved gateway + unpinned rows only, plus legacy pending-approval rows', async () => {
  const h = repoHarness();
  const due = await h.repo.findDueForDispatch('live');
  assert.deepEqual(
    due.map((p) => p.publicId),
    ['po_legacy_pend', 'po_legacy_req', 'po_auto1', 'po_unpinned'],
    'the approved manual row is excluded; the requested manual row and the future-scheduled row never qualified; legacy requested/pending_approval gateway rows ARE picked up (approval-lock re-drive)',
  );
  assert.ok(
    h.seenQueries.some((q) => q.includes("provider_key IS DISTINCT FROM 'manual'")),
    'the with-fee select carries the explicit manual exclusion',
  );
  const manual = due.find((p) => p.providerKey === 'manual');
  assert.equal(manual, undefined);
});

test('findDueForDispatch: a GH₵1,400 payout parked by the removed approval lock is re-driven', async () => {
  // Owner order, 2026-11-27: the 20:57:49 "waits for admin approval"
  // payout (most plausibly the GH₵1,400 one) must be dispatched by
  // the worker sweep once the lock is gone — never left pending.
  const h = repoHarness();
  const due = await h.repo.findDueForDispatch('live');
  const legacy = due.find((p) => p.publicId === 'po_legacy_req');
  assert.ok(legacy, 'the legacy requested GH₵1,400 yebeck row is due for dispatch');
  assert.equal(legacy!.amountMinor, 140000n);
  assert.equal(legacy!.providerKey, 'yebeck');
  const pend = due.find((p) => p.publicId === 'po_legacy_pend');
  assert.ok(pend, 'the legacy pending_approval row is due for dispatch too');
  const manualReq = due.find((p) => p.publicId === 'po_manual_req');
  assert.equal(manualReq, undefined, 'the requested MANUAL row still never qualifies — only gateway rows are re-driven');
});

test('findDueForDispatch: the pre-migration fallback select excludes manual rows too', async () => {
  const h = repoHarness({ throwOnWithFee: true });
  const due = await h.repo.findDueForDispatch('live');
  assert.deepEqual(
    due.map((p) => p.publicId),
    ['po_legacy_pend', 'po_legacy_req', 'po_auto1', 'po_unpinned'],
    'the fallback select applies the same exclusion as the with-fee select — and the same legacy re-drive',
  );
  assert.equal(h.seenQueries.length, 2, 'the with-fee select threw and the fallback ran');
  assert.ok(
    h.seenQueries[1]!.includes("provider_key IS DISTINCT FROM 'manual'"),
    'the fallback select carries the explicit manual exclusion',
  );
});

/* ------------------------------------------------------------------ *
 * Admin console — manual payouts (owner order, 2026-11-23)
 *
 *   - GET /v1/admin/payouts carries providerKey on every row, so
 *     the console can tag manual rows. A row waiting on approval
 *     presents as `pending` (owner order, 2026-11-27).
 *   - POST /v1/admin/payouts/:publicId/mark-paid is GONE (removed
 *     2026-11-27 with the manual path): it answers 404.
 * ------------------------------------------------------------------ */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleAuthRoutes } from '@primemarketpay/api';
import { hashToken, ADMIN_COOKIE } from '@primemarketpay/identity';

const ADMIN_TOKEN = 'payout-manual-admin-token';
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function adminHarness(payoutStatus: string, listRows: Array<Record<string, unknown>>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    if (q.includes('FROM payouts') && q.includes('public_id')) {
      return [{
        id: '55555555-5555-4555-8555-555555555555',
        public_id: 'po_manual1',
        merchant_id: '11111111-1111-4111-8111-111111111111',
        mode: 'live',
        amount_minor: '10000',
        net_minor: '9500',
        commission_minor: '500',
        currency: 'GHS',
        status: payoutStatus,
      }];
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
    async listPayouts() { return listRows; },
  };
  const deps = {
    admin: admin as never,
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
  return { server, deps };
}

async function withAdmin(
  payoutStatus: string,
  listRows: Array<Record<string, unknown>>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const h = adminHarness(payoutStatus, listRows);
  await new Promise<void>((r) => h.server.listen(0, r));
  const { port } = h.server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => h.server.close(() => r()));
  }
}

const ADMIN_COOKIE_HEADER = { cookie: `${ADMIN_COOKIE}=${ADMIN_TOKEN}` };

function manualListRow(): Record<string, unknown> {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    publicId: 'po_manual1',
    amountMinor: 10_000n,
    commissionMinor: 500n,
    netMinor: 9_500n,
    currency: 'GHS',
    status: 'requested',
    providerKey: 'manual',
    destination: { kind: 'mobile_money', account: '0244000000', name: 'Ama', network: 'MTN' },
    requestedAt: '2026-11-23T08:00:00Z',
    failureReason: null,
    source: 'payout_account',
    scheduledFor: null,
    merchantPublicId: 'mrc_1',
    merchantName: 'Test Merchant',
    merchantEmail: 'ops@example.com',
    approvals: 0,
    decisions: [],
  };
}

test('admin payouts list carries providerKey on each row', async () => {
  await withAdmin('requested', [manualListRow()], async (base) => {
    const res = await fetch(`${base}/v1/admin/payouts`, { headers: ADMIN_COOKIE_HEADER });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data: Array<{ providerKey: string | null; status: string }> };
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0]!.providerKey, 'manual', 'the console tags manual rows from this field');
    assert.equal(body.data[0]!.status, 'pending', 'a requested row presents as pending');
  });
});

test('mark-paid is gone — the endpoint answers 404 (manual path removed 2026-11-27)', async () => {
  await withAdmin('requested', [manualListRow()], async (base) => {
    const res = await fetch(`${base}/v1/admin/payouts/po_manual1/mark-paid`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...ADMIN_COOKIE_HEADER },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'not_found');
  });
});

/* ------------------------------------------------------------------ *
 * Dispatcher account-name lookup is ADVISORY-ONLY (owner order,
 * 2026-11-27 — the payout-side twin of the 4b00f0a collection
 * fix): a lookup that finds no account (Yebeck 422 → null), answers
 * without a name (2xx + no name → ''), or throws never holds the
 * payout — the disbursement itself is the final check. A missing
 * name is logged distinctly and the payout proceeds to dispatch.
 * ------------------------------------------------------------------ */

test('dispatcher: yebeck lookup returning a name dispatches normally', async () => {
  const h = dispatcherHarness({ yebeckLookup: async () => 'Ama Serwaa' });
  const outcome = await h.dispatcher.dispatchOne(payoutRow({ providerKey: 'yebeck' }));
  assert.deepEqual(outcome, { kind: 'sent', status: 'processing' });
  assert.deepEqual(h.attempted, ['yebeck:po_manual1'], 'the provider was called');
  assert.deepEqual(h.failedAttempts, [], 'no dispatch failure recorded');
  assert.deepEqual(h.markedProcessing, ['55555555-5555-4555-8555-555555555555']);
});

test('dispatcher: yebeck lookup answering without a name still dispatches — advisory only', async () => {
  const h = dispatcherHarness({ yebeckLookup: async () => '' });
  const outcome = await h.dispatcher.dispatchOne(payoutRow({ providerKey: 'yebeck' }));
  assert.deepEqual(outcome, { kind: 'sent', status: 'processing' }, 'a 2xx with no name never holds the payout');
  assert.deepEqual(h.attempted, ['yebeck:po_manual1']);
  assert.deepEqual(h.failedAttempts, [], 'a lookup miss records no dispatch failure');
  assert.deepEqual(h.markedProcessing, ['55555555-5555-4555-8555-555555555555']);
  const warn = h.logs.find((l) => l.level === 'warn' && /without a verified name/.test(l.msg));
  assert.ok(warn, 'the miss is logged');
  assert.equal(warn!.fields?.lookupOutcome, 'no_name');
});

test('dispatcher: yebeck lookup 422 (null) still dispatches — advisory only', async () => {
  const h = dispatcherHarness({ yebeckLookup: async () => null });
  const outcome = await h.dispatcher.dispatchOne(payoutRow({ providerKey: 'yebeck' }));
  assert.deepEqual(outcome, { kind: 'sent', status: 'processing' }, 'a genuine 422 from the lookup never holds the payout');
  assert.deepEqual(h.attempted, ['yebeck:po_manual1']);
  assert.deepEqual(h.failedAttempts, []);
  assert.deepEqual(h.markedProcessing, ['55555555-5555-4555-8555-555555555555']);
  const warn = h.logs.find((l) => l.level === 'warn' && /without a verified name/.test(l.msg));
  assert.ok(warn, 'the miss is logged');
  assert.equal(warn!.fields?.lookupOutcome, 'no_account');
});

test('dispatcher: yebeck lookup throwing still dispatches — advisory only', async () => {
  const h = dispatcherHarness({ yebeckLookup: async () => { throw new Error('Yebeck account-name lookup failed (HTTP 500)'); } });
  const outcome = await h.dispatcher.dispatchOne(payoutRow({ providerKey: 'yebeck' }));
  assert.deepEqual(outcome, { kind: 'sent', status: 'processing' }, 'a lookup that cannot run never holds the payout');
  assert.deepEqual(h.attempted, ['yebeck:po_manual1']);
  assert.deepEqual(h.failedAttempts, []);
  assert.deepEqual(h.markedProcessing, ['55555555-5555-4555-8555-555555555555']);
  assert.ok(h.logs.some((l) => l.level === 'warn' && /lookup threw/.test(l.msg)), 'the throw is logged');
});
