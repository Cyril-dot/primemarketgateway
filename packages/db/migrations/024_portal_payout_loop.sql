-- 024_portal_payout_loop.sql
--
-- The owner-confirmed payout loop (owner decision, 2026-10-15).
--
-- Payout-account disbursements no longer dispatch automatically.
-- A merchant's payout request now waits in a new status,
-- `awaiting_code`, while the owner confirms the transfer on the
-- gateway portal with a one-time code relayed over WhatsApp. The
-- 7% withdrawal commission is taken at the request (the amount
-- left is what is sent); the ledger entry is written only when
-- the transfer completes, so a request that is rejected or never
-- confirmed never touches the books.
--
--   awaiting_code → processing   the owner began the portal transfer
--   awaiting_code → rejected     the owner declined / request dropped
--   processing    → paid|failed|unknown   (existing transitions)
--
-- Requires 023 (payout_account source). Run in the Neon console.

ALTER TYPE payout_status ADD VALUE IF NOT EXISTS 'awaiting_code';

CREATE OR REPLACE FUNCTION assert_legal_payout_transition() RETURNS TRIGGER AS $$
DECLARE allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  allowed := CASE OLD.status
    WHEN 'requested'        THEN ARRAY['pending_approval','approved','rejected']
    WHEN 'pending_approval' THEN ARRAY['approved','rejected']
    WHEN 'awaiting_code'    THEN ARRAY['processing','rejected']
    WHEN 'approved'         THEN ARRAY['processing','rejected']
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
