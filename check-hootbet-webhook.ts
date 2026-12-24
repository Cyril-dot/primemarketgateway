import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
const rows = await sql`
  SELECT we.id, we.url, we.created_at, m.public_id, m.legal_name
  FROM webhook_endpoints we
  JOIN merchants m ON m.id = we.merchant_id
  WHERE m.id = '4a234d69-0819-4728-bdbb-0ac8c2597e53'
`;
console.log(JSON.stringify(rows, null, 2));
