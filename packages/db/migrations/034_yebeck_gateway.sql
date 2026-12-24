-- 034: Yebeck gateway toggle + payout limits (owner order, 2026-11-27).
--
-- Yebeck replaces Payteller as the Ghana gateway:
--
--   active_gateway  widens to include 'yebeck' and drops
--     'payteller' — Payteller is removed entirely, so no dead
--     gateway stays selectable. The constraint name is not
--     assumed: migration 031 created a canonical constraint, but
--     older databases may still carry PG-generated names from
--     migration 027. The DO block drops every constraint whose
--     name mentions active_gateway, then a single canonical
--     constraint is added back.
--
--   CRITICAL: the live platform_settings row currently names
--     'payteller' as active_gateway. The UPDATE below renames it
--     to 'yebeck' in the SAME transaction, before the new CHECK
--     is added — otherwise the new constraint would break the
--     existing row the moment it is applied.
--
--   max_disbursement_minor  the largest single disbursement the
--     platform will send: 1,000,000 minor (GH₵10,000) — Yebeck's
--     per-disbursement maximum, enforced again in the adapter.
--   max_withdrawal_minor    the largest single withdrawal a merchant
--     may request: 1,000,000 minor (GH₵10,000) by default. Neither
--     column existed before this migration (platform_settings
--     previously carried only the toggles, gateway_message and
--     active_gateway; the per-merchant caps live on merchants).
--
-- No Yebeck fee column: PrimeMarket Pay's fee model is unchanged (2% paid
-- by the customer on top, 1% deducted at settlement, 5% commission
-- on withdrawals only) and Yebeck's own fee is read off its API
-- response at settlement, never hard-coded — so no fee bps column
-- is added here.

BEGIN;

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

-- Rename the live row BEFORE the new CHECK lands, or the CHECK
-- breaks the existing 'payteller' row.
UPDATE platform_settings SET active_gateway = 'yebeck' WHERE active_gateway = 'payteller';

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_active_gateway_check
  CHECK (active_gateway IN ('blupay', 'mojopay', 'yebeck'));

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS max_disbursement_minor BIGINT NOT NULL DEFAULT 1000000
  CHECK (max_disbursement_minor >= 0);

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS max_withdrawal_minor BIGINT NOT NULL DEFAULT 1000000
  CHECK (max_withdrawal_minor >= 0);

COMMIT;
