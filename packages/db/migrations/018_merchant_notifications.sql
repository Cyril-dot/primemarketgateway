-- 018: per-merchant notifications (payout alerts).
--
-- Until now the only thing in a merchant's bell was platform
-- broadcasts (admin_broadcasts) — announcements to everyone. A
-- merchant whose withdrawal was approved, rejected or paid heard
-- nothing; they found out by opening the dashboard and looking.
-- This table carries alerts addressed to ONE merchant, written at
-- the moment the event happens:
--
--   payout_approved  final approval recorded (admin console)
--   payout_rejected  rejected, with the admin's note (admin console)
--   payout_paid      money sent — admin mark-paid, or the payout
--                    dispatcher confirming with the gateway
--   payout_failed    the gateway refused the disbursement
--   payout_unknown   the gateway never confirmed — never re-sent
--
-- Read state is a column, not a join table: read_at NULL = unread,
-- and the merchant's bell marks everything read on open via
-- POST /v1/me/alerts/read. Alerts are best-effort by design — the
-- writers swallow failures, because an alert must never be able to
-- break the money movement it describes.

CREATE TABLE IF NOT EXISTS merchant_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  payout_public_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS merchant_notifications_merchant_idx
  ON merchant_notifications (merchant_id, created_at DESC);
