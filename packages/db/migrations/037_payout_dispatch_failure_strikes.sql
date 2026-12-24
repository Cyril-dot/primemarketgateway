-- 037_payout_dispatch_failure_strikes.sql
--
-- Two-strike rule for terminal dispatch failures (owner order,
-- 2026-11-27, refined: "when the sweep runs and a payout fails,
-- check it AGAIN on the next sweep. If the error is still there on
-- that second check, THEN reject it and mark the payout as failed").
--
-- A single failed sweep must never mark a payout failed. The
-- dispatcher records each terminal refusal against the row:
-- `last_dispatch_error_code` is the code of the most recent
-- terminal failure, `consecutive_dispatch_failures` counts how many
-- sweeps in a row refused with THAT SAME code. A different code
-- resets the count to 1 (a new error, first strike); a success
-- (markProcessing) resets both. Timeout / unknown outcomes never
-- touch these columns — they are not errors for this rule.
--
-- Strike 2 (same code twice running) is what flips the payout to
-- `failed` (migration 036 made that transition legal). The columns
-- are read only by recordTerminalDispatchFailure in the repo; the
-- sweep keeps picking the row up while it is still `approved`, so
-- the second check happens on the very next sweep, ~60s later.

ALTER TABLE payouts ADD COLUMN IF NOT EXISTS last_dispatch_error_code TEXT;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS consecutive_dispatch_failures INT NOT NULL DEFAULT 0;
