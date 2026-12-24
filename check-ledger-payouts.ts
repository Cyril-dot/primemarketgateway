import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const rows = await sql`
  SELECT 
    je.idempotency_key,
    p.direction::text,
    p.amount_minor::text,
    la.code
  FROM journal_entries je
  JOIN postings p ON p.entry_id = je.id
  JOIN ledger_accounts la ON la.id = p.account_id
  WHERE je.idempotency_key IN (
    'payout_initiated:po_e712bf936d304b41',
    'payout_initiated:po_9115dc2ac6db492a',
    'payout_initiated:po_42ca59a5a8e245b3'
  )
  ORDER BY je.idempotency_key, p.direction
`;
console.log(JSON.stringify(rows, null, 2));
