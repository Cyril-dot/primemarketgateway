/**
 * LedgerRepo tests against a fake `sql` client.
 *
 * These verify the SHAPE of what we send Neon — that a write is one
 * transaction, that a replay writes nothing, that amounts cross the wire as
 * strings. They do not need a database, so they run in CI without one.
 *
 * They are not a substitute for running the migrations against a real Neon
 * branch and posting a real entry. They catch the class of bug where the code
 * looks right and sends the wrong thing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LedgerRepo } from '@primemarketpay/db';
import { collectionSucceeded, LedgerError, ACCOUNT_CODES, type EventContext } from '@primemarketpay/ledger';

/* ------------------------------------------------------------------ *
 * Fake Neon client
 * ------------------------------------------------------------------ */

interface Captured {
  text: string;
  values: unknown[];
}

/**
 * Mimics the tagged-template + `.transaction()` surface of `neon()`.
 * `entryWritten` toggles whether the entry insert returns a row, which is how
 * the real driver reports ON CONFLICT DO NOTHING.
 */
function fakeSql(opts: { entryWritten?: boolean } = {}) {
  const statements: Captured[] = [];
  const transactions: Captured[][] = [];

  const tag = (strings: TemplateStringsArray, ...values: unknown[]): Captured => {
    const captured = { text: strings.join('?'), values };
    statements.push(captured);
    return captured;
  };

  (tag as unknown as { transaction: unknown }).transaction = async (batch: Captured[]) => {
    transactions.push(batch);
    return batch.map((s) => {
      const isEntryInsert = s.text.includes('INSERT INTO journal_entries');
      if (isEntryInsert) return opts.entryWritten === false ? [] : [{ id: 'x' }];
      return [];
    });
  };

  return { sql: tag as never, statements, transactions };
}

const CTX: EventContext = {
  merchantId: '11111111-1111-1111-1111-111111111111',
  currency: 'GHS',
  mode: 'live',
  occurredAt: new Date('2026-08-01T10:00:00Z'),
};

const ENTRY = collectionSucceeded({
  ...CTX,
  chargeId: 'chg_1',
  grossMinor: 100_000n,
  primemarketpayFeeMinor: 1_950n,
  gatewayFeeMinor: 1_500n,
  reserveMinor: 5_000n,
  providerKey: 'paystack',
});

/* ------------------------------------------------------------------ *
 * Write path
 * ------------------------------------------------------------------ */

test('an entry is written in exactly one transaction', async () => {
  const { sql, transactions } = fakeSql();
  const result = await new LedgerRepo(sql).writeEntry(ENTRY);

  assert.equal(transactions.length, 1, 'one round trip — this is why entry ids are client-generated');
  assert.equal(result.written, true);
  assert.equal(result.postingCount, ENTRY.postings.length);
});

test('the transaction contains account upserts, the entry, then the postings', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const batch = transactions[0];
  const kinds = batch.map((s) =>
    s.text.includes('INSERT INTO ledger_accounts') ? 'account' : s.text.includes('INSERT INTO journal_entries') ? 'entry' : 'posting',
  );

  // Accounts must exist before postings reference them; the entry must exist
  // before the postings' EXISTS guard can pass.
  const entryIndex = kinds.indexOf('entry');
  assert.equal(kinds.slice(0, entryIndex).every((k) => k === 'account'), true);
  assert.equal(kinds.slice(entryIndex + 1).every((k) => k === 'posting'), true);
  assert.equal(kinds.filter((k) => k === 'posting').length, ENTRY.postings.length);
});

test('accounts are upserted once each, not once per posting', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const accountStmts = transactions[0].filter((s) => s.text.includes('INSERT INTO ledger_accounts'));
  // merchant_payable, merchant_reserve, gateway_float, fee_revenue, gateway_fee_expense
  assert.equal(accountStmts.length, 5);
});

test('a replayed entry writes no postings', async () => {
  const { sql } = fakeSql({ entryWritten: false });
  const result = await new LedgerRepo(sql).writeEntry(ENTRY);

  assert.equal(result.written, false);
  assert.equal(result.postingCount, 0);
  assert.equal(result.entryId, '');
});

test('postings are guarded so a replay cannot orphan them', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const postings = transactions[0].filter((s) => s.text.includes('INSERT INTO postings'));
  for (const p of postings) {
    // Without this guard, a duplicate idempotency key would skip the entry but
    // still insert postings — orphaned, unbalanced, and very hard to unpick.
    assert.match(p.text, /EXISTS \(SELECT 1 FROM journal_entries/);
  }
});

test('the entry insert is ON CONFLICT DO NOTHING on the idempotency key', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const entryStmt = transactions[0].find((s) => s.text.includes('INSERT INTO journal_entries'))!;
  assert.match(entryStmt.text, /ON CONFLICT \(idempotency_key\) DO NOTHING/);
  assert.match(entryStmt.text, /RETURNING id/);
  assert.ok(entryStmt.values.includes('collection_succeeded:chg_1'));
});

test('amounts cross the wire as strings, never as JavaScript numbers', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const postings = transactions[0].filter((s) => s.text.includes('INSERT INTO postings'));
  for (const p of postings) {
    const numeric = p.values.filter((v) => typeof v === 'number');
    assert.equal(numeric.length, 0, 'a Number here silently rounds above 2^53 pesewas');
  }
  // The gross amount appears as the string '100000'.
  assert.ok(postings.some((p) => p.values.includes('100000')));
});

test('a NULL merchant_id is matched with IS NOT DISTINCT FROM', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const postings = transactions[0].filter((s) => s.text.includes('INSERT INTO postings'));
  for (const p of postings) {
    // `= NULL` is never true, so platform accounts would never match and every
    // fee posting would silently insert zero rows.
    assert.match(p.text, /merchant_id IS NOT DISTINCT FROM/);
  }
});

test('platform accounts are sent with a null merchant id, merchant accounts with a uuid', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const accountStmts = transactions[0].filter((s) => s.text.includes('INSERT INTO ledger_accounts'));
  const feeRevenue = accountStmts.find((s) => s.values.includes(ACCOUNT_CODES.FEE_REVENUE))!;
  const payable = accountStmts.find((s) => s.values.includes(ACCOUNT_CODES.MERCHANT_PAYABLE))!;

  assert.ok(feeRevenue.values.includes(null));
  assert.ok(payable.values.includes(CTX.merchantId));
});

test('gateway float carries its provider as scope', async () => {
  const { sql, transactions } = fakeSql();
  await new LedgerRepo(sql).writeEntry(ENTRY);

  const accountStmts = transactions[0].filter((s) => s.text.includes('INSERT INTO ledger_accounts'));
  const float = accountStmts.find((s) => s.values.includes(ACCOUNT_CODES.GATEWAY_FLOAT))!;
  // Without scope, all three gateways share one float account and a
  // reconciliation discrepancy is visible but not attributable.
  assert.ok(float.values.includes('paystack'));
});

test('an invalid entry is rejected before any statement is sent', async () => {
  const { sql, transactions } = fakeSql();
  const repo = new LedgerRepo(sql);

  await assert.rejects(
    () =>
      repo.writeEntry({
        idempotencyKey: 'bad:1',
        description: 'unbalanced',
        occurredAt: new Date(),
        mode: 'live',
        postings: [
          { account: { code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: 'paystack', currency: 'GHS', mode: 'live' }, direction: 'debit', amount: 100n },
          { account: { code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: CTX.merchantId, currency: 'GHS', mode: 'live' }, direction: 'credit', amount: 99n },
        ],
      }),
    (e: LedgerError) => e.code === 'unbalanced',
  );

  assert.equal(transactions.length, 0, 'nothing should reach the database');
});

test('each entry write uses a fresh entry id', async () => {
  const { sql, transactions } = fakeSql();
  const repo = new LedgerRepo(sql);
  await repo.writeEntry(ENTRY);
  await repo.writeEntry(ENTRY);

  const idOf = (batch: Captured[]) => batch.find((s) => s.text.includes('INSERT INTO journal_entries'))!.values[0];
  // The idempotency KEY is what dedupes, not the id — so two attempts at the
  // same event carry different ids and the database rejects the second.
  assert.notEqual(idOf(transactions[0]), idOf(transactions[1]));
});
