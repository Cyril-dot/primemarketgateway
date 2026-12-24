-- 021: per-phone initiation blockade (owner decision, 2026-10-08).
--
-- A phone number whose payment INITIATIONS fail 2 times in a row is
-- blocked from starting new payments for 1 hour. If the same number
-- earns a second blockade, the block is 24 hours (and 24 hours for
-- every blockade after that). A successful initiation resets the
-- consecutive-failure streak; the offence count never resets.
--
-- One row per canonical phone number (233… form), shared across
-- merchants: abuse follows the number, and the merchant whose
-- initiation triggered the blockade is the one notified (via
-- merchant_notifications, migration 018).
--
-- The API degrades gracefully before this migration runs: the
-- guard module probes for the table and treats its absence as
-- "no blockade", so deploying the code first cannot break payments.

CREATE TABLE IF NOT EXISTS phone_initiation_guards (
  phone TEXT PRIMARY KEY,
  consecutive_failures INT NOT NULL DEFAULT 0,
  offences INT NOT NULL DEFAULT 0,
  blocked_until TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
