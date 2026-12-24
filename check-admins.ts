import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);

const rows = await sql`
  SELECT id::text, email, name, role::text, disabled_at
  FROM admin_users
  ORDER BY created_at
`;
console.log(JSON.stringify(rows, null, 2));
