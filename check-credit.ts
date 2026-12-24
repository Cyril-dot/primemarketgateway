import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const rows = await sql`
  SELECT 
    c.public_id,
    c.amount_minor::text,
    c.status::text,
    c.created_at,
    EXISTS (
      SELECT 1 FROM journal_entries je
      WHERE je.idempotency_key LIKE '%' || c.public_id || '%'
    ) AS has_ledger_entry
  FROM charges c
  WHERE c.public_id IN (
    'chg_d62844bc369744a3',
    'chg_bb209671ac7647d3',
    'chg_0fa8fe655a9d4219',
    'chg_db16db2c9b2e4ad6'
  )
`;
console.log(JSON.stringify(rows, null, 2));
