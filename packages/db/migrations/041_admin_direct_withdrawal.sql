-- 041: admin direct withdrawal (owner order, 2026-11-28).
--
-- POST /v1/admin/withdraw lets an admin withdraw straight from the
-- gateway float to a MoMo number. The payout row for it carries no
-- merchant, so:
--
--   * merchant_id becomes nullable (admin rows store NULL);
--   * the source CHECK gains 'admin_withdrawal';
--   * requested_by_admin records which admin asked for it
--     (requested_by still references merchant_users, so it stays
--     NULL on these rows);
--   * idempotency_key + a partial unique index make a retried
--     request return the original payout instead of paying twice;
--   * narration stores the admin-supplied disbursement narration
--     the dispatcher sends to the gateway.
--
-- Safe to re-run (IF NOT EXISTS / IF EXISTS throughout). Run once:
--   npm run migrate
-- Until it runs, POST /v1/admin/withdraw answers 409
-- migration_required — the endpoint cannot create its row without
-- these columns, and it refuses rather than 500ing.

ALTER TABLE payouts ALTER COLUMN merchant_id DROP NOT NULL;

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_source_check;
ALTER TABLE payouts
  ADD CONSTRAINT payouts_source_check
  CHECK (source IN ('merchant_requested', 'auto_withdrawal', 'payout_account', 'admin_withdrawal'));

ALTER TABLE payouts ADD COLUMN IF NOT EXISTS requested_by_admin UUID REFERENCES admin_users(id);
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS narration TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS payouts_admin_withdrawal_idempotency_key
  ON payouts (idempotency_key)
  WHERE idempotency_key IS NOT NULL AND source = 'admin_withdrawal';
