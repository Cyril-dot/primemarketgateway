-- Per-merchant fee override.
--
-- Every existing merchant currently uses the single global fee config
-- (FEE_AKWAPAY_BPS / FEE_RESERVE_BPS env vars — see packages/db/src/
-- payments-repo.ts calculateFees()). That's a genuine gap: a merchant's
-- risk-tier rolling_reserve_bps column was already sitting there unused by
-- the actual fee calculation, since nothing ever read it. This migration
-- doesn't fix that old gap generally — it adds a narrower, deliberate
-- override for a specific business decision: new merchants approved from
-- now on get a flat 5% total commission (fee + reserve combined, reserve
-- set to 0 so nothing is silently withheld on top), while every merchant
-- approved before today keeps using the global config exactly as it does
-- today. Nothing here changes any existing merchant's rate.
--
-- NULL on both columns (the default for every row until explicitly set)
-- means "use the global env config" — see the fee resolution logic in
-- payments-repo.ts (resolveFeeConfig()) for exactly how NULL falls
-- through.

ALTER TABLE merchants
  ADD COLUMN fee_akwapay_bps_override INT,
  ADD COLUMN fee_reserve_bps_override INT;

COMMENT ON COLUMN merchants.fee_akwapay_bps_override IS
  'Per-merchant override of FEE_AKWAPAY_BPS. NULL = use the global env config. Set once at merchant approval, never retroactively changed by an env var edit.';
COMMENT ON COLUMN merchants.fee_reserve_bps_override IS
  'Per-merchant override of FEE_RESERVE_BPS. NULL = use the global env config. Set once at merchant approval, never retroactively changed by an env var edit.';
