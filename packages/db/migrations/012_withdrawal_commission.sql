-- Withdrawal commission.
--
-- The merchant is debited the FULL amount they requested. We keep the
-- commission and send the rest, so three figures matter and all three are
-- stored rather than derived:
--
--   amount_minor      what the merchant asked to withdraw
--   commission_minor  what we kept
--   net_minor         what actually left for their account
--
-- Storing net rather than recomputing it is deliberate. A pricing change
-- must not retroactively alter what a historical payout says it sent, and
-- "recompute from the current rate" is exactly how that happens.

ALTER TABLE payouts
  ADD COLUMN commission_minor BIGINT NOT NULL DEFAULT 0 CHECK (commission_minor >= 0),
  ADD COLUMN net_minor BIGINT;

-- Existing payouts predate the fee, so they sent their full amount.
UPDATE payouts SET net_minor = amount_minor WHERE net_minor IS NULL;

ALTER TABLE payouts ALTER COLUMN net_minor SET NOT NULL;

-- The three must always agree. A payout whose parts do not add up is a
-- reconciliation problem discovered months later, so it is refused now.
ALTER TABLE payouts
  ADD CONSTRAINT payout_amounts_balance CHECK (net_minor = amount_minor - commission_minor),
  ADD CONSTRAINT payout_net_positive CHECK (net_minor > 0);
