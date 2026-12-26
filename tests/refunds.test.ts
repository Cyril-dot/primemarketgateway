/**
 * Customer refunds (Paystack-only).
 *
 * Contracts pinned here:
 *   - A refund request is created ONLY when the provider reference
 *     + phone match a succeeded charge; the amount is the
 *     requested basis (gross − pinned customer fee); a live
 *     request for the same charge dedupes.
 *   - Approving claims, sends through the refund sender (the
 *     Paystack native refund in production — pinned in
 *     tests/paystack.test.ts), and marks sent; rejecting marks
 *     rejected without sending.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createRefundRequest,
  decideRefund,
  type RefundSender,
} from '@primemarketpay/api';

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
  customer_msisdn: '233244123456',
};

test('createRefundRequest: creates at the requested basis when ref + phone match', async () => {
  const { sql, calls } = fakeSql([
    { match: 'FROM provider_attempts', rows: [MATCHED_CHARGE] },
    { match: 'FROM refund_requests', rows: [] },
    { match: 'INSERT INTO refund_requests', rows: [] },
  ]);
  const result = await createRefundRequest(sql, { providerRef: 'PS-REF-001', phone: '0244123456' });
  assert.equal(result.outcome, 'created');
  assert.equal(result.outcome === 'created' && result.amountMinor, 30000n);
  const insert = calls.find((c) => c.text.includes('INSERT INTO refund_requests'));
  assert.ok(insert);
  assert.ok(insert.values.includes('30000'));
  assert.ok(insert.values.includes('30600'));
});

test('createRefundRequest: no match, and duplicate live request', async () => {
  const noMatch = fakeSql([{ match: 'FROM provider_attempts', rows: [] }]);
  const missed = await createRefundRequest(noMatch.sql, { providerRef: 'PS-REF-XXX', phone: '0244123456' });
  assert.equal(missed.outcome, 'not_matched');

  const dup = fakeSql([
    { match: 'FROM provider_attempts', rows: [MATCHED_CHARGE] },
    { match: 'FROM refund_requests', rows: [{ public_id: 'rfd_existing', status: 'pending' }] },
  ]);
  const dupe = await createRefundRequest(dup.sql, { providerRef: 'PS-REF-001', phone: '0244123456' });
  assert.equal(dupe.outcome, 'duplicate');
});

test('decideRefund approve: claims, sends, marks sent; reject: marks rejected without sending', async () => {
  const pendingRow: Row = {
    public_id: 'rfd_abc',
    status: 'pending',
    amount_minor: '30000',
    customer_msisdn: '233244123456',
    provider_ref: 'PS-REF-001',
  };
  const approveSql = fakeSql([
    { match: 'FROM refund_requests WHERE public_id', rows: [pendingRow] },
    { match: 'UPDATE refund_requests', rows: [{ public_id: 'rfd_abc' }] },
  ]);
  let sentInput: unknown = null;
  const sender: RefundSender = {
    async sendRefund(input) {
      sentInput = input;
      return { ok: true, providerRef: 'PS-REFUND-001' };
    },
  };
  const approved = await decideRefund(approveSql.sql, sender, { publicId: 'rfd_abc', adminId: 'a1111111-1111-4111-8111-111111111111', action: 'approve' });
  assert.deepEqual(approved, { outcome: 'sent', refundRef: 'PS-REFUND-001' });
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
