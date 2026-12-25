-- 043: Paystack gateway option (owner order, 2026-12-25).
--
-- Paystack joins BluPay / MojoPay / Yebeck as a selectable gateway
-- — nothing existing is removed. Direct MoMo push collections,
-- card + bank through hosted checkout, payouts by transfer.
--
--   paystack_settings   single-row admin-set credentials, same
--     shape as yebeck_settings (033): secret key, public key,
--     optional whsec_ webhook signing secret and the ingress
--     callback token, all ENCRYPTED at rest (Vault AES-256-GCM)
--     with last-four for display. Per-method enable toggles
--     (MoMo / card / bank / payouts) live beside the keys.
--   active_gateway      widens to include 'paystack' (the MoMo +
--     payout rail selector; constraint rebuilt the same way as
--     migration 034, name not assumed).
--   card_gateway / bank_gateway   per-method selectors for card
--     and bank collections. NULL = not enabled (the honest state
--     today); 'paystack' is the only value for now, widened later
--     when another card/bank gateway lands.
--
-- No fee columns: PrimeMarket Pay's fee model is unchanged (platform
-- settings carry the rates; Paystack's own fee is read off its
-- verify response, never hard-coded).
--
-- Runs automatically on deploy (autoMigrate) — no manual SQL.

BEGIN;

CREATE TABLE IF NOT EXISTS paystack_settings (
  id                          BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  secret_key_encrypted        BYTEA,
  secret_key_last_four        TEXT,
  secret_key_key_id           TEXT,
  public_key_encrypted        BYTEA,
  public_key_last_four        TEXT,
  public_key_key_id           TEXT,
  webhook_secret_encrypted    BYTEA,
  webhook_secret_last_four    TEXT,
  webhook_secret_key_id       TEXT,
  callback_token_encrypted    BYTEA,
  callback_token_last_four    TEXT,
  callback_token_key_id       TEXT,
  momo_enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  card_enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  bank_enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  payouts_enabled             BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by                  UUID
);

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname LIKE '%active_gateway%'
  LOOP
    EXECUTE 'ALTER TABLE platform_settings DROP CONSTRAINT ' || quote_ident(c.conname);
  END LOOP;
END $$;

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_active_gateway_check
  CHECK (active_gateway IN ('blupay', 'mojopay', 'yebeck', 'paystack'));

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS card_gateway TEXT
  CHECK (card_gateway IS NULL OR card_gateway IN ('paystack'));

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS bank_gateway TEXT
  CHECK (bank_gateway IS NULL OR bank_gateway IN ('paystack'));

COMMIT;
