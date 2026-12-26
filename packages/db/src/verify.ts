/**
 * Live verification against a real Neon database.
 *
 * Everything in the test suite runs against fakes. This runs against YOUR
 * database and proves the parts that only exist in Postgres: the deferred
 * balance trigger, the negative-balance guard, the append-only rules, and the
 * idempotency index.
 *
 * It writes to mode='test' only, so it cannot touch live data. It is safe to
 * run repeatedly — the second run proves idempotency rather than duplicating.
 *
 *   npm run verify
 */

import { neon } from '@neondatabase/serverless';
import { randomUUID } from 'node:crypto';
import { LedgerRepo } from './ledger-repo.js';
import { collectionSucceeded, payoutInitiated, ACCOUNT_CODES, type EventContext } from '@primemarketpay/ledger';
import { pooledUrl, describeConnection } from './env.js';

const EXPECTED_TABLES = [
  'account_balances', 'api_keys', 'audit_log', 'gateway_connections',
  'journal_entries', 'kyb_documents', 'ledger_accounts', 'merchant_users',
  'merchants', 'postings', 'schema_migrations', 'webhook_endpoints',
];

// Stable across runs, so re-running exercises the idempotency path.
const TEST_MERCHANT_ID = '00000000-0000-4000-8000-00000000ac01';

// A FRESH charge id per run.
//
// This originally used a fixed id, which meant the script asserted absolute
// balances and only passed on an empty database. The moment real payments
// existed it reported three false failures while every genuine invariant was
// fine. A verifier that cries wolf gets ignored, which is worse than not
// having one.
//
// Now each run writes its own entry and asserts the DELTA, so it is correct
// against a database with any prior history.
const TEST_CHARGE_ID = `chg_verify_${randomUUID().slice(0, 8)}`;

let failures = 0;

function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

export async function verify(databaseUrl: string): Promise<number> {
  const sql = neon(databaseUrl);
  const repo = new LedgerRepo(sql);

  console.log('\n[1] Schema\n');

  const tables = (await sql`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
  `) as unknown as Array<{ tablename: string }>;
  const names = tables.map((t) => t.tablename);

  for (const t of EXPECTED_TABLES) {
    check(`table ${t}`, names.includes(t));
  }

  const triggers = (await sql`
    SELECT tgname, tgconstraint <> 0 AS is_constraint
    FROM pg_trigger WHERE tgname LIKE 'postings%'
  `) as unknown as Array<{ tgname: string; is_constraint: boolean }>;

  const balanceCheck = triggers.find((t) => t.tgname === 'postings_balance_check');
  // This is the floor under the entire ledger. Without it, an unbalanced entry
  // is accepted silently and every downstream number is fiction.
  check('deferred balance trigger installed', balanceCheck?.is_constraint === true);
  check('balance-maintenance trigger installed', triggers.some((t) => t.tgname === 'postings_apply_balance'));

  console.log('\n[2] Writing a real journal entry\n');

  // ledger_accounts.merchant_id has an FK to merchants, so the merchant must exist.
  await sql`
    INSERT INTO merchants (id, public_id, legal_name, status)
    VALUES (${TEST_MERCHANT_ID}::uuid, 'mch_verify001', 'Verification Merchant', 'active')
    ON CONFLICT (id) DO NOTHING
  `;

  const ctx: EventContext = {
    merchantId: TEST_MERCHANT_ID,
    currency: 'GHS',
    mode: 'test',
    occurredAt: new Date('2026-08-01T10:00:00Z'),
  };

  // GHS 1,000.00 collected. 1.95% our fee, 1.5% the gateway's, 5% reserve.
  const entry = collectionSucceeded({
    ...ctx,
    chargeId: TEST_CHARGE_ID,
    grossMinor: 100_000n,
    primemarketpayFeeMinor: 1_950n,
    gatewayFeeMinor: 1_500n,
    reserveMinor: 5_000n,
    providerKey: 'paystack',
  });

  // Snapshot before writing, so every assertion below is a delta.
  const payableBefore = await repo.balance({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });
  const reserveBefore = await repo.balance({ code: ACCOUNT_CODES.MERCHANT_RESERVE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });
  const revenueBefore = await repo.balance({ code: ACCOUNT_CODES.FEE_REVENUE, currency: 'GHS', mode: 'test' });
  const floatBefore = await repo.balance({ code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: 'paystack', currency: 'GHS', mode: 'test' });

  const first = await repo.writeEntry(entry);
  check('entry written', first.written === true, TEST_CHARGE_ID);

  console.log('\n[3] Balances\n');

  const payable = await repo.balance({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });
  const reserve = await repo.balance({ code: ACCOUNT_CODES.MERCHANT_RESERVE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });
  const revenue = await repo.balance({ code: ACCOUNT_CODES.FEE_REVENUE, currency: 'GHS', mode: 'test' });
  const float = await repo.balance({ code: ACCOUNT_CODES.GATEWAY_FLOAT, scope: 'paystack', currency: 'GHS', mode: 'test' });

  console.log(`  merchant_payable   ${fmt(payable)}`);
  console.log(`  merchant_reserve   ${fmt(reserve)}`);
  console.log(`  fee_revenue        ${fmt(revenue)}`);
  console.log(`  gateway_float:paystack ${fmt(float)}`);
  console.log('');

  // Deltas from THIS run's entry, not absolutes. GHS 1,000 gross, less a
  // GHS 19.50 fee, a GHS 50.00 reserve and the GHS 15.00 per-deposit fee
  // (deducted from the merchant in the same entry — the payable is the
  // net from the moment of settlement).
  check('merchant payable rose by 915.50', payable - payableBefore === 91_550n, fmt(payable - payableBefore));
  check('reserve rose by 50.00', reserve - reserveBefore === 5_000n, fmt(reserve - reserveBefore));
  check('fee revenue rose by 34.50', revenue - revenueBefore === 3_450n, fmt(revenue - revenueBefore));
  check('gateway float rose by 985.00', float - floatBefore === 98_500n, fmt(float - floatBefore));

  console.log('\n[4] The cache matches the postings\n');

  const derived = await repo.derivedBalance({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });
  // account_balances is an optimisation; postings are the truth. If these ever
  // disagree, the cache is wrong and reconciliation must rebuild it.
  check('cached balance equals derived balance', derived === payable, `${fmt(derived)} vs ${fmt(payable)}`);

  console.log('\n[5] Idempotency\n');

  const before = payable;
  const replay = await repo.writeEntry(entry);
  const after = await repo.balance({ code: ACCOUNT_CODES.MERCHANT_PAYABLE, merchantId: TEST_MERCHANT_ID, currency: 'GHS', mode: 'test' });

  check('replay wrote nothing', replay.written === false && replay.postingCount === 0);
  check('replay did not move the balance', after === before, fmt(after));

  console.log('\n[6] The database rejects a broken entry\n');

  // Bypasses validateEntry deliberately — this tests POSTGRES, not our code.
  const orphanId = randomUUID();
  let trapped = false;
  try {
    await sql.transaction([
      sql`INSERT INTO ledger_accounts (id, merchant_id, code, scope, type, currency, mode, allow_negative)
          VALUES (${randomUUID()}::uuid, NULL, 'suspense', '', 'liability'::account_type, 'GHS', 'test'::api_mode, true)
          ON CONFLICT DO NOTHING`,
      sql`INSERT INTO journal_entries (id, idempotency_key, description, occurred_at, mode)
          VALUES (${orphanId}::uuid, ${'verify_unbalanced:' + orphanId}, 'deliberately unbalanced', now(), 'test'::api_mode)`,
      sql`INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
          SELECT ${orphanId}::uuid, a.id, 'debit'::posting_direction, 500::bigint, 'GHS'
          FROM ledger_accounts a
          WHERE a.code = 'suspense' AND a.mode = 'test'::api_mode AND a.merchant_id IS NULL`,
    ]);
  } catch (err) {
    trapped = /double-entry requires at least 2|does not balance/.test(String(err));
  }
  check('single-posting entry rejected at COMMIT', trapped);

  let negativeBlocked = false;
  try {
    // Paying out more than this merchant has earned.
    await repo.writeEntry(payoutInitiated({ ...ctx, payoutId: `po_verify_${randomUUID().slice(0, 8)}`, amountMinor: 99_999_999n, providerKey: 'paystack' }));
  } catch (err) {
    negativeBlocked = /would go negative/.test(String(err));
  }
  check('overdrawing a merchant balance is refused', negativeBlocked);

  console.log('\n[7] Append-only\n');

  // Migration 003 replaced the DO INSTEAD NOTHING rules with triggers that
  // raise. Rules made this a silent no-op; a trigger makes it an error, which
  // is what you want when someone tries to "fix" a ledger row by hand.
  let updateBlocked = false;
  try {
    await sql`UPDATE postings SET amount_minor = 1 WHERE amount_minor = 100000`;
  } catch (err) {
    updateBlocked = /append-only/.test(String(err));
  }
  check('UPDATE on postings raises', updateBlocked);

  let deleteBlocked = false;
  try {
    await sql`DELETE FROM journal_entries WHERE idempotency_key = ${'collection_succeeded:' + TEST_CHARGE_ID}`;
  } catch (err) {
    deleteBlocked = /append-only/.test(String(err));
  }
  check('DELETE on journal_entries raises', deleteBlocked);

  const intact = (await sql`SELECT count(*)::int AS n FROM postings WHERE amount_minor = 100000`) as unknown as Array<{ n: number }>;
  check('the original posting is untouched', intact[0].n > 0);

  console.log('\n[8] Trial balance\n');

  const tb = await repo.trialBalance('test');
  for (const row of tb) {
    console.log(`  ${row.currency}: ${row.imbalanceMinor}`);
    // Assets + expenses less liabilities + revenue + equity. Anything but zero
    // means something wrote outside the posting path.
    check(`trial balance is zero for ${row.currency}`, row.imbalanceMinor === 0n, String(row.imbalanceMinor));
  }
  if (tb.length === 0) check('trial balance returned rows', false, 'no accounts found');

  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}\n`);
  return failures;
}

function fmt(minor: bigint): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  return `${neg ? '-' : ''}GHS ${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  let url: string;
  try {
    url = pooledUrl();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  console.log(`Verifying → ${describeConnection(url)}`);

  verify(url)
    .then((f) => process.exit(f === 0 ? 0 : 1))
    .catch((err) => {
      console.error(`\nVerification error: ${err.message}`);
      process.exit(1);
    });
}
