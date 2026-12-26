-- 048: collection percentage removed; customer fee per merchant
-- (owner correction, 2026-12-26).
--
-- The merchant-side collection deduction is gone: a GH₵100 deposit
-- credits the merchant GH₵100 in full. The customer service fee
-- stays and becomes PER MERCHANT: merchants.customer_fee_bps is the
-- admin-set percentage for that merchant (NULL = platform default
-- in platform_settings.customer_fee_bps). The fee amount is pinned
-- on each charge at creation, so a rate change never reprices an
-- in-flight or settled charge. Historical charges keep their
-- stamped collection rate and settle exactly as created.
--
-- Runs automatically on deploy (autoMigrate) — no manual SQL.
-- Idempotent.

BEGIN;

ALTER TABLE merchants
  ADD COLUMN IF NOT EXISTS customer_fee_bps INT
  CHECK (customer_fee_bps IS NULL OR customer_fee_bps BETWEEN 0 AND 2000);

-- Heal the stored platform collection rate to zero. Reads also
-- force zero in code, so a pre-migration backend cannot re-price.
UPDATE platform_settings SET collection_fee_bps = 0 WHERE id = TRUE;

COMMIT;
