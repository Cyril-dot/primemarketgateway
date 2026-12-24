-- Requested withdrawal commission.
--
-- The platform commission moved from collection time to withdrawal time
-- (2026-10-07 fee model: per-deposit fees total 3% at settlement, and the
-- commission — 7% by default — is charged on withdrawals only). An
-- applicant may ASK for the commission rate they want to be charged on
-- withdrawals; the request lives here, on the application that created
-- the merchant.
--
-- A request is not a promise. Resolution order at withdrawal time
-- (resolveWithdrawalCommissionBps in packages/db/src/payments-repo.ts):
--
--   1. the admin-set per-merchant override (migration 015,
--      merchants.fee_akwapay_bps_override) — FINAL, wins over everything;
--   2. this requested value;
--   3. the platform default, 700 bps.
--
-- NULL (the default, and the state of every existing application) means
-- "never asked" — the default applies unless an admin sets an override.

ALTER TABLE merchant_applications
  ADD COLUMN requested_commission_bps INTEGER
  CHECK (requested_commission_bps IS NULL
         OR (requested_commission_bps >= 0 AND requested_commission_bps <= 10000));

COMMENT ON COLUMN merchant_applications.requested_commission_bps IS
  'Withdrawal commission the applicant asked for, in basis points. Advisory only: the admin-set override (merchants.fee_akwapay_bps_override) is final. NULL = no request, platform default applies.';

-- Application contact person (same decision, same day): the simplified
-- application form collects who to talk to — the team contacts merchants
-- in person, so these three fields are the whole point of the form.
-- Plain columns on the application; the applicant's own GET uses
-- SELECT *, and the admin review queue selects them explicitly.

ALTER TABLE merchant_applications
  ADD COLUMN contact_name TEXT,
  ADD COLUMN contact_phone TEXT,
  ADD COLUMN contact_email TEXT;
