import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
const rows = await sql`
  SELECT id, url, secret_last_four, secret_key_id, created_at
  FROM webhook_endpoints
  WHERE id = '9fb54e2f-1962-430a-b54b-9c235554f50c'
`;
console.log(JSON.stringify(rows, null, 2));
