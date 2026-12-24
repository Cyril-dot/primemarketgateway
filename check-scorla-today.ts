import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const rows = await sql`
  SELECT 
    SUM(c.amount_minor)::text AS gross_total,
    COUNT(*) AS charge_count,
    SUM(CASE WHEN c.status::text = 'succeeded' THEN c.amount_minor ELSE 0 END)::text AS succeeded_total,
    COUNT(CASE WHEN c.status::text = 'succeeded' THEN 1 END) AS succeeded_count
  FROM charges c
  JOIN merchants m ON m.id = c.merchant_id
  WHERE m.public_id = 'mch_638ef99a30'
    AND c.created_at >= CURRENT_DATE
    AND c.created_at < CURRENT_DATE + INTERVAL '1 day'
`;
console.log('Scorla123 today:', JSON.stringify(rows, null, 2));

// Also show individual transactions
const txns = await sql`
  SELECT 
    pi.reference,
    c.public_id,
    c.amount_minor::text,
    c.status::text,
    c.created_at,
    pi.network,
    pi.customer_msisdn
  FROM charges c
  JOIN payment_intents pi ON pi.id = c.intent_id
  JOIN merchants m ON m.id = c.merchant_id
  WHERE m.public_id = 'mch_638ef99a30'
    AND c.created_at >= CURRENT_DATE
    AND c.created_at < CURRENT_DATE + INTERVAL '1 day'
  ORDER BY c.created_at DESC
`;
console.log('Transactions:', JSON.stringify(txns, null, 2));
