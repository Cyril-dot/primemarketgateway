/**
 * The ops endpoints behind the owner-confirmed payout loop
 * (2026-10-15): a payout request waits in `awaiting_code` while
 * the owner confirms the transfer on the gateway portal with a
 * one-time code relayed over WhatsApp; these endpoints are the
 * operator's hands — list, begin, complete, fail, unknown, reject.
 *
 * The one money fact that matters most: the ledger entry is
 * written ONLY at completion (with the dispatcher's own rule and
 * idempotency key), so a request that never completes never books
 * anything. The fake sql below keeps one mutable payout row and an
 * in-memory record of every journal entry the LedgerRepo writes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { handleOpsRoutes, type OpsDeps } from '@primemarketpay/api';

const TOKEN = 'ops-test-token';

interface FakeRow {
  id: string; public_id: string; merchant_id: string;
  merchant_public_id: string; merchant_name: string;
  mode: string; status: string;
  amount_minor: string; commission_minor: string; net_minor: string;
  currency: string;
  destination_account: string; destination_name: string; destination_network: string | null;
  provider_ref: string | null; failure_reason: string | null;
  requested_at: string; completed_at: string | null;
}

function opsHarness(initialStatus = 'awaiting_code') {
  const row: FakeRow = {
    id: '33333333-3333-4333-8333-333333333333',
    public_id: 'po_ops1',
    merchant_id: '11111111-1111-4111-8111-111111111111',
    merchant_public_id: 'mch_ops',
    merchant_name: 'Ops Merchant',
    mode: 'live',
    status: initialStatus,
    amount_minor: '10000', commission_minor: '700', net_minor: '9300',
    currency: 'GHS',
    destination_account: '0536064739', destination_name: 'CHUKWUKA IFEKWE OTTIH', destination_network: 'MTN',
    provider_ref: null, failure_reason: null,
    requested_at: '2026-10-15T08:00:00Z', completed_at: null,
  };
  const journalEntries: Array<{ q: string; values: unknown[] }> = [];

  // A postgres.js/neon-style tag: calling it returns a thenable
  // "statement" carrying its text + values; awaiting it resolves
  // with the canned rows; .transaction executes a batch.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tag = (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join(' ');
    const stmt = {
      q, values,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      then: (resolve: (v: any) => void) => { resolve(canned(q, values)); },
    };
    return stmt;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const canned = (q: string, values: any[]): any[] => {
    if (q.includes('INSERT INTO journal_entries')) { journalEntries.push({ q, values }); return [{ id: 'entry-1' }]; }
    if (q.includes('INSERT INTO ledger_accounts') || q.includes('INSERT INTO postings')) return [];
    if (q.includes('UPDATE payouts')) {
      const m = /SET status = '(\w+)'::payout_status/.exec(q);
      if (m) row.status = m[1]!;
      const ref = values.find((v) => typeof v === 'string' && v.startsWith('BP'));
      if (ref && q.includes('provider_ref')) row.provider_ref = ref;
      if (row.status === 'paid') row.completed_at = '2026-10-15T08:05:00Z';
      return [];
    }
    if (q.includes('FROM payouts p')) {
      if (q.includes("status = 'awaiting_code'::payout_status")) {
        return row.status === 'awaiting_code' ? [row] : [];
      }
      if (q.includes('WHERE p.public_id')) {
        return values.includes(row.public_id) ? [row] : [];
      }
      return [row];
    }
    return [];
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (tag as any).transaction = async (stmts: Array<{ q: string; values: unknown[] }>) =>
    stmts.map((s) => canned(s.q, s.values as never[]));

  const deps = { sql: tag, opsToken: TOKEN, log: () => {} } as unknown as OpsDeps;
  return { deps, row, journalEntries };
}

async function withOps(
  initialStatus: string,
  fn: (base: string, h: ReturnType<typeof opsHarness>) => Promise<void>,
  token: string | null = TOKEN,
): Promise<void> {
  const h = opsHarness(initialStatus);
  const deps = token === TOKEN ? h.deps : ({ ...h.deps, opsToken: token } as OpsDeps);
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    handleOpsRoutes(req, res, path, deps)
      .then((handled) => { if (!handled) { res.writeHead(404); res.end('{}'); } })
      .catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: String(e) })); });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, h);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function call(base: string, method: string, path: string, body?: unknown, token: string = TOKEN) {
  return fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-ops-token': token },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test('a wrong ops token is refused, and an unset token disables the loop', async () => {
  await withOps('awaiting_code', async (base) => {
    const res = await call(base, 'GET', '/v1/ops/payouts/awaiting', undefined, 'not-the-token');
    assert.equal(res.status, 401);
  });
  await withOps('awaiting_code', async (base) => {
    const res = await call(base, 'GET', '/v1/ops/payouts/awaiting');
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'ops_not_configured');
  }, null);
});

test('the awaiting list shows the request with its split and destination', async () => {
  await withOps('awaiting_code', async (base) => {
    const res = await call(base, 'GET', '/v1/ops/payouts/awaiting');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { payouts: Array<Record<string, unknown>> };
    assert.equal(body.payouts.length, 1);
    const p = body.payouts[0] as { id: string; amount_minor: number; commission_minor: number; net_minor: number; destination: { account: string } };
    assert.equal(p.id, 'po_ops1');
    assert.equal(p.amount_minor, 10000);
    assert.equal(p.commission_minor, 700);
    assert.equal(p.net_minor, 9300);
    assert.equal(p.destination.account, '0536064739');
  });
  await withOps('paid', async (base) => {
    const res = await call(base, 'GET', '/v1/ops/payouts/awaiting');
    const body = (await res.json()) as { payouts: unknown[] };
    assert.equal(body.payouts.length, 0);
  });
});

test('begin moves awaiting_code to processing; a second begin is refused', async () => {
  await withOps('awaiting_code', async (base, h) => {
    const res = await call(base, 'POST', '/v1/ops/payouts/po_ops1/begin', {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'processing');
    assert.equal(h.row.status, 'processing');
    const again = await call(base, 'POST', '/v1/ops/payouts/po_ops1/begin', {});
    assert.equal(again.status, 409);
  });
});

test('completion books the ledger entry and marks the payout paid, exactly once', async () => {
  await withOps('awaiting_code', async (base, h) => {
    // Cannot complete before the transfer has begun.
    const early = await call(base, 'POST', '/v1/ops/payouts/po_ops1/complete', { provider_ref: 'BP123' });
    assert.equal(early.status, 409);
    assert.equal(h.journalEntries.length, 0);

    await call(base, 'POST', '/v1/ops/payouts/po_ops1/begin', {});
    // The gateway reference is required — a completion without one
    // is not a completion anyone can trace.
    const noRef = await call(base, 'POST', '/v1/ops/payouts/po_ops1/complete', {});
    assert.equal(noRef.status, 400);
    assert.equal(h.journalEntries.length, 0);

    const res = await call(base, 'POST', '/v1/ops/payouts/po_ops1/complete', { provider_ref: 'BP123XYZ' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; provider_ref: string | null };
    assert.equal(body.status, 'paid');
    assert.equal(body.provider_ref, 'BP123XYZ');
    assert.equal(h.journalEntries.length, 1, 'one journal entry written at completion');
    const entryInsert = h.journalEntries[0]!;
    assert.ok(entryInsert.values.includes('payout_initiated:po_ops1'), 'booked under the shared payout idempotency key');

    // Completing again is refused and books nothing more.
    const again = await call(base, 'POST', '/v1/ops/payouts/po_ops1/complete', { provider_ref: 'BP123XYZ' });
    assert.equal(again.status, 409);
    assert.equal(h.journalEntries.length, 1);
  });
});

test('reject and fail close a request out with no ledger movement at all', async () => {
  await withOps('awaiting_code', async (base, h) => {
    const res = await call(base, 'POST', '/v1/ops/payouts/po_ops1/reject', { reason: 'Owner declined.' });
    assert.equal(res.status, 200);
    assert.equal(h.row.status, 'rejected');
    assert.equal(h.journalEntries.length, 0);
  });
  await withOps('awaiting_code', async (base, h) => {
    await call(base, 'POST', '/v1/ops/payouts/po_ops1/begin', {});
    const res = await call(base, 'POST', '/v1/ops/payouts/po_ops1/fail', { reason: 'Gateway rejected the transfer.' });
    assert.equal(res.status, 200);
    assert.equal(h.row.status, 'failed');
    assert.equal(h.journalEntries.length, 0, 'nothing was ever booked, so nothing is reversed');
  });
});

test('unknown parks a begun transfer for verification and can still complete', async () => {
  await withOps('awaiting_code', async (base, h) => {
    await call(base, 'POST', '/v1/ops/payouts/po_ops1/begin', {});
    const res = await call(base, 'POST', '/v1/ops/payouts/po_ops1/unknown', { provider_ref: 'BP999' });
    assert.equal(res.status, 200);
    assert.equal(h.row.status, 'unknown');
    const done = await call(base, 'POST', '/v1/ops/payouts/po_ops1/complete', { provider_ref: 'BP999' });
    assert.equal(done.status, 200);
    assert.equal(h.row.status, 'paid');
    assert.equal(h.journalEntries.length, 1);
  });
});

test('an unknown payout id answers 404', async () => {
  await withOps('awaiting_code', async (base) => {
    const res = await call(base, 'GET', '/v1/ops/payouts/po_missing1');
    assert.equal(res.status, 404);
  });
});
