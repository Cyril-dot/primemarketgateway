import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const rows = await sql`
  SELECT 
    pi.reference,
    c.public_id,
    c.amount_minor::text,
    c.currency,
    c.status::text,
    c.created_at,
    pi.network,
    pi.customer_msisdn
  FROM charges c
  JOIN payment_intents pi ON pi.id = c.intent_id
  WHERE pi.customer_msisdn LIKE '%0546428620%'
     OR pi.customer_msisdn LIKE '%233546428620%'
  ORDER BY c.created_at DESC
  LIMIT 20
`;
console.log(JSON.stringify(rows, null, 2));
