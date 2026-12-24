import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
await sql`
  CREATE TABLE IF NOT EXISTS payout_destinations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id UUID REFERENCES merchants(id),
    kind TEXT NOT NULL CHECK (kind IN ('mobile_money', 'bank')),
    label TEXT NOT NULL,
    momo_network TEXT, momo_msisdn TEXT,
    bank_name TEXT, bank_account_number TEXT, bank_account_name TEXT,
    is_default BOOL NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_by UUID
  )
`;
await sql`CREATE INDEX IF NOT EXISTS idx_payout_destinations_merchant ON payout_destinations(merchant_id)`;
console.log('Migration done');
