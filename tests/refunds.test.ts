/**
 * Customer refunds.
 *
 * Contracts pinned here:
 *   - The chain cashout is sealed exactly like every chain call,
 *     sends the adapter's body shape, and reports three outcomes:
 *     sent (with BluPay's ref), failed, and pending (accepted but
 *     unsettled — callers must not blindly re-send).
 *   - A refund request is created ONLY when the BluPay ref + phone
 *     match a succeeded charge; the amount is amount − pinned fee;
 *     a live request for the same charge dedupes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  createRefundRequest,
  decideRefund,
  type RefundSender,
} from '@primemarketpay/api';
import { BluPayChainCashout } from '@primemarketpay/provider-blupay';

const SEAL = ['gate', 'seal', 'for', 'tests'].join('-');

/* ---- chain cashout ---- */

function fakeChain(handler: (path: string, body: Record<string, unknown>) => unknown) {
  const calls: Array<{ path: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: { body: string; headers: Record<string, string> }) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ path, body, headers: init.headers });
    const out = handler(path, body) as { status?: number; json: unknown };
    return {
      status: out.status ?? 200,
      ok: (out.status ?? 200) < 300,
      json: async () => out.json,
    } as Response;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('BluPayChainCashout: sealed send in the adapter shape, settles with BluPay ref', async () => {
  const { calls, fetchImpl } = fakeChain((path) => {
    if (path === '/blupay/processor') return { json: { status: 'success', data: { processor: 'telecel' } } };
    if (path === '/blupay/cashout') return { json: { status: 'success', data: [{}] } };
    if (path === '/blupay/status') return { json: { status: 'success', data: { status: 'successful', transactionReference: 'BP0RTEST99' } } };
    throw new Error(`unexpected ${path}`);
  });
  const client = new BluPayChainCashout({ chainUrl: 'https://proxy1.test', chainSeal: SEAL, fetchImpl, pollIntervalMs: 1 });
  const result = await client.sendRefund({
    amountMinor: 30000n,
    msisdn: '233540884587',
    recipientName: 'SENYO FIAGBADU',
    description: 'Refund - reversal of BP0RLb1oeWgca',
  });
  assert.deepEqual(result, { ok: true, providerRef: 'BP0RTEST99' });

  const cashout = calls.find((c) => c.path === '/blupay/cashout');
  assert.ok(cashout);
  const customers = cashout.body.customers as Array<Record<string, unknown>>;
  assert.equal(customers[0].amount, '300.00');
  assert.equal(customers[0].mobileNumber, '233540884587');
  assert.equal(customers[0].processor, 'telecel');
  assert.match(String(customers[0].clientTransactionRef), /^PRIMEMARKETPAY[A-Z0-9]{12}$/);
  assert.equal(cashout.body.currency, 'GHS');
  // Seal: HMAC-SHA256 hex of `${ts}.${rawBody}` under the gate seal.
  const status = calls.find((c) => c.path === '/blupay/status');
  assert.ok(status);
  assert.equal(status.body.transactionReference, customers[0].clientTransactionRef);
  for (const call of calls) {
    const expect = createHmac('sha256', SEAL).update(`${call.headers['x-chain-ts']}.${JSON.stringify(call.body)}`).digest('hex');
    assert.equal(call.headers['x-chain-sig'], expect);
  }
});

test('BluPayChainCashout: accepted-but-unsettled is pending, refusal is failed', async () => {
  const pending = fakeChain((path) => {
    if (path === '/blupay/processor') return { json: { status: 'success', data: { processor: 'mtn' } } };
    if (path === '/blupay/cashout') return { json: { status: 'success', data: [{}] } };
    return { json: { status: 'success', data: { status: 'pending' } } };
  });
  const pendingClient = new BluPayChainCashout({ chainUrl: 'https://proxy1.test', chainSeal: SEAL, fetchImpl: pending.fetchImpl, pollAttempts: 2, pollIntervalMs: 1 });
  const pendingResult = await pendingClient.sendRefund({ amountMinor: 100n, msisdn: '233540884587', recipientName: 'A', description: 'd' });
  assert.equal(pendingResult.ok, false);
  assert.equal(pendingResult.ok === false && pendingResult.pending, true);

  const refused = fakeChain((path) => {
    if (path === '/blupay/processor') return { json: { status: 'success', data: { processor: 'mtn' } } };
    return { json: { status: 'error', message: 'insufficient wallet balance' } };
  });
  const refusedClient = new BluPayChainCashout({ chainUrl: 'https://proxy1.test', chainSeal: SEAL, fetchImpl: refused.fetchImpl, pollIntervalMs: 1 });
  const refusedResult = await refusedClient.sendRefund({ amountMinor: 100n, msisdn: '233540884587', recipientName: 'A', description: 'd' });
  assert.equal(refusedResult.ok, false);
  assert.equal(refusedResult.ok === false && refusedResult.pending, false);
  assert.match(refusedResult.ok === false ? refusedResult.detail : '', /insufficient wallet balance/);
});

/* ---- refund request verification + decisions (fake sql) ---- */

type Row = Record<string, unknown>;

function fakeSql(routes: Array<{ match: string; rows: Row[] | ((values: unknown[]) => Row[]) }>) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    calls.push({ text, values });
    for (const route of routes) {
      if (text.includes(route.match)) {
        return typeof route.rows === 'function' ? route.rows(values) : route.rows;
      }
    }
    return [];
  }) as unknown;
  return { sql, calls };
}

const MATCHED_CHARGE: Row = {
  charge_id: 'c1111111-1111-4111-8111-111111111111',
  charge_public_id: 'chg_test',
  merchant_id: 'm1111111-1111-4111-8111-111111111111',
  mode: 'live',
  amount_minor: '30600',
  pin_minor: '600',
  customer_msisdn: '233540884587',
};

test('createRefundRequest: creates at the requested basis when ref + phone match', async () => {
  const { sql, calls } = fakeSql([
    { match: 'FROM provider_attempts', rows: [MATCHED_CHARGE] },
    { match: 'FROM refund_requests', rows: [] },
    { match: 'INSERT INTO refund_requests', rows: [] },
  ]);
  const result = await createRefundRequest(sql, { providerRef: 'BP0RLb1oeWgca', phone: '0540884587' });
  assert.equal(result.outcome, 'created');
  assert.equal(result.outcome === 'created' && result.amountMinor, 30000n);
  const insert = calls.find((c) => c.text.includes('INSERT INTO refund_requests'));
  assert.ok(insert);
  assert.ok(insert.values.includes('30000'));
  assert.ok(insert.values.includes('30600'));
});

test('createRefundRequest: no match, and duplicate live request', async () => {
  const noMatch = fakeSql([{ match: 'FROM provider_attempts', rows: [] }]);
  const missed = await createRefundRequest(noMatch.sql, { providerRef: 'BP0RXXXX', phone: '0540884587' });
  assert.equal(missed.outcome, 'not_matched');

  const dup = fakeSql([
    { match: 'FROM provider_attempts', rows: [MATCHED_CHARGE] },
    { match: 'FROM refund_requests', rows: [{ public_id: 'rfd_existing', status: 'pending' }] },
  ]);
  const dupe = await createRefundRequest(dup.sql, { providerRef: 'BP0RLb1oeWgca', phone: '0540884587' });
  assert.equal(dupe.outcome, 'duplicate');
});

test('decideRefund approve: claims, sends, marks sent; reject: marks rejected without sending', async () => {
  const pendingRow: Row = {
    public_id: 'rfd_abc',
    status: 'pending',
    amount_minor: '30000',
    customer_msisdn: '233540884587',
    provider_ref: 'BP0RLb1oeWgca',
  };
  const approveSql = fakeSql([
    { match: 'FROM refund_requests WHERE public_id', rows: [pendingRow] },
    { match: 'UPDATE refund_requests', rows: [{ public_id: 'rfd_abc' }] },
  ]);
  let sentInput: unknown = null;
  const sender: RefundSender = {
    async sendRefund(input) {
      sentInput = input;
      return { ok: true, providerRef: 'BP0RNEWREF' };
    },
  };
  const approved = await decideRefund(approveSql.sql, sender, { publicId: 'rfd_abc', adminId: 'a1111111-1111-4111-8111-111111111111', action: 'approve' });
  assert.deepEqual(approved, { outcome: 'sent', refundRef: 'BP0RNEWREF' });
  assert.equal((sentInput as { amountMinor: bigint }).amountMinor, 30000n);
  assert.ok(approveSql.calls.some((c) => c.text.includes("status = 'sent'")));

  const rejectSql = fakeSql([
    { match: 'FROM refund_requests WHERE public_id', rows: [pendingRow] },
    { match: 'UPDATE refund_requests', rows: [{ public_id: 'rfd_abc' }] },
  ]);
  let senderCalled = false;
  const spySender: RefundSender = {
    async sendRefund() {
      senderCalled = true;
      return { ok: true, providerRef: 'X' };
    },
  };
  const rejected = await decideRefund(rejectSql.sql, spySender, { publicId: 'rfd_abc', adminId: 'a1111111-1111-4111-8111-111111111111', action: 'reject' });
  assert.deepEqual(rejected, { outcome: 'rejected' });
  assert.equal(senderCalled, false);
});
