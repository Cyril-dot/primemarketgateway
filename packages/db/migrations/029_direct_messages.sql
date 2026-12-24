-- 029: direct messages from an admin to ONE merchant (owner order 2026-11-08).
--
-- Broadcasts (admin_broadcasts) go to EVERY merchant. This table is the
-- 1-to-1 counterpart: a super-admin (owner role) writes to one
-- particular merchant, and only that merchant ever sees it.
--
-- A message is one of four kinds:
--
--   text   plain message in body
--   image  body is an optional caption; attachment_url is the image URL
--   file   body is an optional note; attachment_url is the file URL and
--          attachment_filename is the name shown to the merchant
--   link   attachment_url is the link; body is an optional caption
--
-- There is no file/image upload in this platform: the only upload
-- infra is the KYB document store (kyb_documents + DocumentStore),
-- which is application documents only and is deliberately NOT reused
-- here. For image/file/link kinds the admin pastes the URL, and the
-- merchant opens it from their bell. No storage backend was invented
-- for this table.
--
-- Read state is a column, not a join table: read_at NULL = unread,
-- following migration 018 (merchant_notifications). The merchant's
-- bell marks everything read on open via PATCH /v1/me/messages/read.

CREATE TABLE IF NOT EXISTS direct_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  sent_by UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file', 'link')),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  attachment_url TEXT,
  attachment_filename TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS direct_messages_merchant_idx
  ON direct_messages (merchant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS direct_messages_sent_by_idx
  ON direct_messages (sent_by, created_at DESC);
