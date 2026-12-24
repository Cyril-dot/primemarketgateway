import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const [row] = await sql`
  SELECT 
    COALESCE(SUM(c.amount_minor), 0)::text AS total,
    COUNT(*) AS count
  FROM charges c
  JOIN merchants m ON m.id = c.merchant_id
  WHERE m.public_id = 'mch_638ef99a30'
    AND c.status::text = 'succeeded'
    AND c.created_at >= CURRENT_DATE
`;
console.log('Scorla123 today:', 'GH₵ ' + (Number(row.total) / 100).toFixed(2), '(' + row.count + ' payments)');
