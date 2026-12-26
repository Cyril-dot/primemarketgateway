-- 046: Paystack only (owner order, 2026-12-26).
--
-- Every other gateway was removed from the backend; Paystack
-- carries MoMo, card, bank and payouts. This migration heals the
-- stored gateway selectors so the database agrees with the code
-- (which already heals any stored value to 'paystack' on read —
-- this file is belt and braces, and no manual SQL is needed):
--
--   platform_settings.active_gateway / card_gateway /
--     bank_gateway   rewritten to 'paystack', defaults set to
--     'paystack', CHECK constraints narrowed to 'paystack' only.
--   merchants.auto_withdraw_provider_key   any saved selection
--     rewritten to 'paystack'; new rows default to 'paystack'.
--
-- Historical records are NOT touched: payouts, provider_attempts
-- and ledger entries keep their original provider labels for
-- rendering and accounting. A historical payout pinned to a
-- removed provider stays pinned and is never silently re-sent
-- through Paystack.
--
-- Runs automatically on deploy (autoMigrate) — no manual SQL.

BEGIN;

-- Drop the old selector constraints first (names not assumed,
-- same pattern as migrations 031/034/043) so the heal UPDATE
-- below cannot trip a constraint that does not know 'paystack'
-- is the only value now.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND (conname LIKE '%active_gateway%'
        OR conname LIKE '%card_gateway%'
        OR conname LIKE '%bank_gateway%')
  LOOP
    EXECUTE 'ALTER TABLE platform_settings DROP CONSTRAINT ' || quote_ident(c.conname);
  END LOOP;
END $$;

UPDATE platform_settings
SET active_gateway = 'paystack',
    card_gateway = 'paystack',
    bank_gateway = 'paystack';

ALTER TABLE platform_settings
  ALTER COLUMN active_gateway SET DEFAULT 'paystack',
  ALTER COLUMN card_gateway SET DEFAULT 'paystack',
  ALTER COLUMN bank_gateway SET DEFAULT 'paystack';

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_active_gateway_check
  CHECK (active_gateway IN ('paystack'));

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_card_gateway_check
  CHECK (card_gateway IN ('paystack'));

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_bank_gateway_check
  CHECK (bank_gateway IN ('paystack'));

UPDATE merchants
SET auto_withdraw_provider_key = 'paystack'
WHERE auto_withdraw_provider_key IS NOT NULL
  AND auto_withdraw_provider_key <> 'paystack';

ALTER TABLE merchants
  ALTER COLUMN auto_withdraw_provider_key SET DEFAULT 'paystack';

COMMIT;
