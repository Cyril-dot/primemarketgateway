import { neon } from '@neondatabase/serverless';
const sql = neon(process.env.DATABASE_URL!);
await sql`
  CREATE TABLE IF NOT EXISTS platform_settings (
    id BOOL PRIMARY KEY DEFAULT TRUE CHECK (id),
    payments_enabled BOOL NOT NULL DEFAULT TRUE,
    gateway_message TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by UUID
  )
`;
await sql`INSERT INTO platform_settings (id) VALUES (TRUE) ON CONFLICT DO NOTHING`;
await sql`ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS withdrawals_enabled BOOL NOT NULL DEFAULT TRUE`;
await sql`
  CREATE TABLE IF NOT EXISTS admin_broadcasts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message TEXT NOT NULL,
    sent_by UUID,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ
  )
`;
console.log('Migration done');
