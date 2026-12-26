-- 044: admin-set commission rates (owner order, 2026-12-26).
--
-- The percentage/commission rates are set by the admin, not
-- hard-coded. The four rates that used to live as constants in
-- packages/db/src/payments-repo.ts move onto the platform_settings
-- singleton, seeded with exactly the values they replace so money
-- semantics do not change until an admin changes a rate:
--
--   collection_fee_bps          100 = 1%  merchant-side deduction
--                               at settlement (was GATEWAY_FEE_BPS)
--   withdrawal_commission_bps   500 = 5%  platform commission on
--                               withdrawals when no per-merchant
--                               override/request exists (was
--                               DEFAULT_WITHDRAWAL_COMMISSION_BPS)
--   customer_fee_bps            300 = 3%  customer-borne gross-up
--                               pinned on the charge at creation
--                               (was CUSTOMER_FEE_BPS)
--   payout_platform_fee_bps     200 = 2%  flat platform fee stacked
--                               on auto-withdrawal payouts (was
--                               PAYOUT_PLATFORM_FEE_BPS)
--
-- Each rate is validated 0–2000 bps (0–20%) in the API; the CHECKs
-- below are the backstop for writers that bypass it.
--
-- charges.collection_fee_bps_pinned stamps the collection rate on
-- the charge at creation, beside the customer-fee pin
-- (akwapay_fee_minor): an admin rate change applies to NEW
-- transactions immediately and never reprices an in-flight or
-- settled charge. NULL = created before this migration (or before
-- it ran); those charges were created under the hard-coded 1% and
-- settle at exactly that.
--
-- Runs automatically on deploy (autoMigrate) — no manual SQL.
-- Idempotent and seed-only-if-unset: re-running never overwrites
-- a rate an admin has set.

BEGIN;

CREATE TABLE IF NOT EXISTS platform_settings (
  id                  BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  payments_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  withdrawals_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  gateway_message     TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by          UUID
);

INSERT INTO platform_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS collection_fee_bps INT DEFAULT 100;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS withdrawal_commission_bps INT DEFAULT 500;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS customer_fee_bps INT DEFAULT 300;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS payout_platform_fee_bps INT DEFAULT 200;

-- Seed only where unset: a column that already holds an
-- admin-chosen rate (including 0) is never overwritten.
UPDATE platform_settings SET collection_fee_bps = 100
  WHERE id = TRUE AND collection_fee_bps IS NULL;
UPDATE platform_settings SET withdrawal_commission_bps = 500
  WHERE id = TRUE AND withdrawal_commission_bps IS NULL;
UPDATE platform_settings SET customer_fee_bps = 300
  WHERE id = TRUE AND customer_fee_bps IS NULL;
UPDATE platform_settings SET payout_platform_fee_bps = 200
  WHERE id = TRUE AND payout_platform_fee_bps IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname = 'platform_settings_collection_fee_bps_check'
  ) THEN
    ALTER TABLE platform_settings
      ADD CONSTRAINT platform_settings_collection_fee_bps_check
      CHECK (collection_fee_bps BETWEEN 0 AND 2000);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname = 'platform_settings_withdrawal_commission_bps_check'
  ) THEN
    ALTER TABLE platform_settings
      ADD CONSTRAINT platform_settings_withdrawal_commission_bps_check
      CHECK (withdrawal_commission_bps BETWEEN 0 AND 2000);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname = 'platform_settings_customer_fee_bps_check'
  ) THEN
    ALTER TABLE platform_settings
      ADD CONSTRAINT platform_settings_customer_fee_bps_check
      CHECK (customer_fee_bps BETWEEN 0 AND 2000);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname = 'platform_settings_payout_platform_fee_bps_check'
  ) THEN
    ALTER TABLE platform_settings
      ADD CONSTRAINT platform_settings_payout_platform_fee_bps_check
      CHECK (payout_platform_fee_bps BETWEEN 0 AND 2000);
  END IF;
END $$;

ALTER TABLE charges
  ADD COLUMN IF NOT EXISTS collection_fee_bps_pinned INT
  CHECK (collection_fee_bps_pinned IS NULL
         OR collection_fee_bps_pinned BETWEEN 0 AND 2000);

COMMIT;
