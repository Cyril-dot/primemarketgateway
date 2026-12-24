-- Fix: charges stuck at 'requires_action' forever when a genuine amount
-- mismatch is detected.
--
-- The callback worker (packages/worker/src/callback-worker.ts) tries to
-- move a charge straight from 'requires_action' to 'manual_review' when the
-- gateway-reported amount doesn't match what we expect (see the "AMOUNT
-- MISMATCH — holding for review" log line). But the status state machine
-- defined in 004_payments.sql only allowed 'manual_review' to be reached
-- from 'unknown', not from 'requires_action' directly. The DB trigger
-- rejected the update, the job retried ~7 times, crashed every time, and
-- was dead-lettered — leaving the charge stuck at 'requires_action'
-- indefinitely even though the customer's money had already moved.
--
-- This migration adds 'manual_review' as a legal destination from
-- 'requires_action', matching how the worker actually needs to use it.
-- No other transitions change.

CREATE OR REPLACE FUNCTION assert_legal_status_transition() RETURNS TRIGGER AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;  -- idempotent re-delivery of the same callback
  END IF;

  allowed := CASE OLD.status
    WHEN 'created'         THEN ARRAY['requires_action','processing','failed','expired']
    WHEN 'requires_action' THEN ARRAY['processing','succeeded','failed','expired','unknown','manual_review']
    WHEN 'processing'      THEN ARRAY['succeeded','failed','unknown']
    WHEN 'unknown'         THEN ARRAY['succeeded','failed','manual_review']
    WHEN 'manual_review'   THEN ARRAY['succeeded','failed']
    WHEN 'succeeded'       THEN ARRAY['reversed']
    ELSE ARRAY[]::TEXT[]
  END;

  IF NOT (NEW.status::TEXT = ANY(allowed)) THEN
    RAISE EXCEPTION 'Illegal status transition % → % on %', OLD.status, NEW.status, TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
