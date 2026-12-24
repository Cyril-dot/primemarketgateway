import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
const rows = await sql`
  SELECT public_id, amount_minor::text, net_minor::text, commission_minor::text, status::text
  FROM payouts
  WHERE status = 'paid' AND mode::text = 'live'
  ORDER BY updated_at DESC LIMIT 5
`;
console.log(JSON.stringify(rows, null, 2));
