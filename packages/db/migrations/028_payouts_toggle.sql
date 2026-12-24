-- 028: separate payouts toggle (owner order, 2026-10-27).
--
-- The platform_settings singleton gains payouts_enabled so SENDING
-- approved payouts can be opened and closed independently of
-- merchant withdrawal REQUESTS (migration 017's withdrawals_enabled):
--
--   withdrawals_enabled = false  → merchants cannot request new
--     withdrawals (move / disburse) and automated withdrawals stop
--     queueing. The dispatcher is NOT affected by this switch.
--   payouts_enabled = false      → the dispatcher sends NOTHING:
--     the sweep holds and the in-request instant dispatch holds.
--     Approved payouts wait, unfailed, until it reopens.
--
-- "Open payout but not withdrawals" is therefore withdrawals=false
-- + payouts=true: the approved queue drains while no new requests
-- come in. Default TRUE (open): before this migration runs, every
-- read of the switch fails soft to open, so sending is unchanged
-- until the column exists and an admin flips it.

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS payouts_enabled BOOL NOT NULL DEFAULT TRUE;
