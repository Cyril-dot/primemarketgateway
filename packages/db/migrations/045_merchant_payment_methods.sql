-- 045: per-merchant payment method flags (owner order, 2026-12-26).
-- Defaults enabled so existing merchants are never silently disabled.
BEGIN;
ALTER TABLE merchants
  ADD COLUMN IF NOT EXISTS momo_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS card_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS bank_enabled BOOLEAN NOT NULL DEFAULT TRUE;
COMMIT;
