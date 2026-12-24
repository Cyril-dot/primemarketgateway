-- 036_payout_failed_from_approved.sql
--
-- A payout the provider definitively refuses at dispatch must land as
-- `failed`, not sit at `approved` looking like it will still go out
-- (owner order, 2026-11-27: "if the payout is not paid due to a
-- failure u mk as fialed instad of approved and let hte admin know").
--
-- Until this migration the status machine (008, last replaced by 024)
-- only allowed approved -> processing | rejected, so the dispatcher
-- had nowhere legal to put a terminal dispatch failure and left the
-- row `approved` to be retried by every sweep forever. This adds
-- 'failed' and 'unknown' as legal targets from every pre-dispatch
-- status:
--
--   requested / pending_approval -> failed | unknown
--     (parked rows the sweep re-drives can fail at dispatch too)
--   approved -> failed | unknown
--     (terminal refusal -> failed; timeout / no answer -> unknown,
--      never failed, never blind-retried)
--
-- Unchanged: awaiting_code (portal loop) still only goes to
-- processing | rejected; processing still goes to paid | failed |
-- unknown; unknown still goes to paid | failed. Failed stays
-- terminal: nothing in findDueForDispatch picks it up again.
-- No ledger touch here — a pre-dispatch failure never debited
-- anything, so there is nothing to reverse.

CREATE OR REPLACE FUNCTION assert_legal_payout_transition() RETURNS TRIGGER AS $$
DECLARE allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  allowed := CASE OLD.status
    WHEN 'requested'        THEN ARRAY['pending_approval','approved','rejected','failed','unknown']
    WHEN 'pending_approval' THEN ARRAY['approved','rejected','failed','unknown']
    WHEN 'awaiting_code'    THEN ARRAY['processing','rejected']
    WHEN 'approved'         THEN ARRAY['processing','rejected','failed','unknown']
    WHEN 'processing'       THEN ARRAY['paid','failed','unknown']
    WHEN 'unknown'          THEN ARRAY['paid','failed']
    ELSE ARRAY[]::TEXT[]
  END;

  IF NOT (NEW.status::TEXT = ANY(allowed)) THEN
    RAISE EXCEPTION 'Illegal payout transition % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
