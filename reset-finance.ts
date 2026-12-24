import { neon } from '@neondatabase/serverless';
import { hashPassword } from '@akwapay/identity';
const sql = neon(process.env.DATABASE_URL!);

const newPassword = 'REPLACE_WITH_YOUR_OWN_VALUE';
const hash = await hashPassword(newPassword);

await sql`
  UPDATE admin_users
  SET password_hash = ${hash}
  WHERE email = 'finance@gmail.com'
`;
console.log('Done. Login: finance@gmail.com / Finance2026!');
