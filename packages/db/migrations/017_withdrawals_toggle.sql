-- 017: global withdrawals toggle.
--
-- The platform_settings singleton (created ad hoc by run-migration.ts
-- when the payments toggle shipped) gains a withdrawals switch, so an
-- admin can pause ALL withdrawals platform-wide: merchants can no
-- longer request a payout (POST /v1/me/payouts answers 403
-- withdrawals_disabled) and automated withdrawals stop queueing new
-- payouts. Payouts already in the queue are untouched — they can
-- still be approved, rejected and marked paid, because money already
-- promised a route out should not be stranded by a pause.
--
-- The CREATE TABLE mirrors run-migration.ts so a fresh database that
-- only ever ran the numbered migrations still ends up with the
-- singleton this column hangs off.

CREATE TABLE IF NOT EXISTS platform_settings (
  id BOOL PRIMARY KEY DEFAULT TRUE CHECK (id),
  payments_enabled BOOL NOT NULL DEFAULT TRUE,
  gateway_message TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by UUID
);

INSERT INTO platform_settings (id) VALUES (TRUE) ON CONFLICT DO NOTHING;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS withdrawals_enabled BOOL NOT NULL DEFAULT TRUE;
