import { neon } from '@neondatabase/serverless';
import { randomUUID } from 'crypto';
const sql = neon(process.env.DATABASE_URL!);

const unpaidDebits = await sql`
  SELECT 
    p.id, p.public_id, p.merchant_id::text, p.amount_minor::text,
    p.commission_minor::text, p.net_minor::text, p.currency, p.mode::text
  FROM payouts p
  WHERE p.status = 'paid'
    AND p.mode::text = 'live'
    AND NOT EXISTS (
      SELECT 1 FROM journal_entries je
      WHERE je.idempotency_key = 'payout_initiated:' || p.public_id
        AND je.mode::text = 'live'
    )
`;

console.log('Payouts missing live ledger debit:', unpaidDebits.length);

let fixed = 0;
let skipped = 0;

for (const payout of unpaidDebits) {
  const [payableAcct] = await sql`
    SELECT id FROM ledger_accounts
    WHERE merchant_id = ${payout.merchant_id}::uuid
      AND code = 'merchant_payable' AND mode::text = 'live' LIMIT 1
  `;
  const [floatAcct] = await sql`
    SELECT id FROM ledger_accounts
    WHERE merchant_id IS NULL AND code = 'gateway_float' AND mode::text = 'live'
    ORDER BY (SELECT COALESCE(balance_minor,0) FROM account_balances WHERE account_id = ledger_accounts.id) DESC
    LIMIT 1
  `;
  const [feeAcct] = await sql`
    SELECT id FROM ledger_accounts
    WHERE merchant_id IS NULL AND code = 'fee_revenue' AND mode::text = 'live' LIMIT 1
  `;

  if (!payableAcct || !floatAcct) { console.warn('Missing accounts for', payout.public_id); skipped++; continue; }

  const ikey = 'payout_initiated:' + payout.public_id;
  const entryId = randomUUID();
  const amount = BigInt(payout.amount_minor);
  const commission = BigInt(payout.commission_minor ?? '0');
  const net = BigInt(payout.net_minor ?? payout.amount_minor);

  try {
    await sql.transaction([
      sql`INSERT INTO journal_entries (id, idempotency_key, description, occurred_at, mode, metadata)
          VALUES (${entryId}::uuid, ${ikey}, ${'Payout ' + payout.public_id + ' to merchant ' + payout.merchant_id},
                  NOW()::timestamptz, 'live'::api_mode, '{}'::jsonb)
          ON CONFLICT (idempotency_key) DO NOTHING`,
      sql`INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
          SELECT ${entryId}::uuid, ${floatAcct.id}::uuid, 'credit'::posting_direction, ${net.toString()}::bigint, ${payout.currency}
          WHERE EXISTS (SELECT 1 FROM journal_entries WHERE id = ${entryId}::uuid)`,
      ...(commission > 0n && feeAcct ? [sql`INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
          SELECT ${entryId}::uuid, ${feeAcct.id}::uuid, 'credit'::posting_direction, ${commission.toString()}::bigint, ${payout.currency}
          WHERE EXISTS (SELECT 1 FROM journal_entries WHERE id = ${entryId}::uuid)`] : []),
      sql`INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
          SELECT ${entryId}::uuid, ${payableAcct.id}::uuid, 'debit'::posting_direction, ${amount.toString()}::bigint, ${payout.currency}
          WHERE EXISTS (SELECT 1 FROM journal_entries WHERE id = ${entryId}::uuid)`,
    ]);
    console.log('Fixed:', payout.public_id, '- debited', payout.amount_minor);
    fixed++;
  } catch (err) {
    console.error('Failed:', payout.public_id, (err as Error).message);
    skipped++;
  }
}

console.log('Done. Fixed:', fixed, '| Skipped:', skipped);
const live = await sql`SELECT * FROM trial_balance WHERE mode = 'live'`;
console.log('LIVE trial balance:', live);
