import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
const rows = await sql`
  SELECT column_name, data_type
  FROM information_schema.columns
  WHERE table_name = 'webhook_endpoints'
  ORDER BY ordinal_position
`;
console.log(JSON.stringify(rows, null, 2));
