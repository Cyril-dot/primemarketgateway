import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
await sql`ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'ussd'`;
await sql`ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS bank_code TEXT`;
console.log('Migration done');
