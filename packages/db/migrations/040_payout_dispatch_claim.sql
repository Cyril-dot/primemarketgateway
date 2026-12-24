-- 040_payout_dispatch_claim.sql
--
-- Payout dispatch claim (owner order, 2026-11-27 — "permanent fix so
-- payout is not double-paid or over-paid").
--
-- TWO trigger fixes, both about the claim the dispatcher takes before
-- it calls the provider (see PayoutRepo.claimDispatch):
--
--   1. requested / pending_approval -> processing. Commit 0a83b36
--      widened findDueForDispatch to pick up rows parked by the old
--      >= GH₵1,000 approval lock and send them on the sweep — but the
--      trigger never allowed those statuses to move to 'processing',
--      so a parked row reaching markProcessing throws check_violation
--      (caught by the sweep, logged, attempt recorded, never sent).
--      The parked rows the owner was told would "go out within a
--      minute" could not go out. This adds 'processing' as a legal
--      target from requested / pending_approval, matching the
--      documented 0a83b36 intent. The GH₵1,400 row was 'approved',
--      so it was never affected; genuinely 'requested' rows were.
--
--   2. processing -> approved, for CLAIM RELEASE ONLY. The claim
--      flips a dispatchable row to 'processing' before the provider
--      call (one atomic UPDATE — the flip, the lease and the attempt
--      stamp in the same step). When the provider definitively
--      refuses before any money moved (terminal strike 1) or refuses
--      transiently (429 / 5xx), the dispatcher releases the claim
--      and the row returns to exactly the state it was in —
--      'approved', due for the next sweep — via
--      PayoutRepo.releaseDispatch, which only ever releases a row
--      its own token holds AND that carries no provider_ref (an
--      accepted disbursement can never be released back). No other
--      code path writes processing -> approved; the trigger cannot
--      enforce the token guard, the repo method is the guard.
--
-- Pre-migration behaviour (code is SAFE, never double-pays):
--   - The claim UPDATE throws check_violation for a requested /
--     pending_approval row (same as markProcessing today) — the
--     dispatcher falls back to the old unclaimed flow, which throws
--     the same way at markProcessing. No worse than today.
--   - For an 'approved' row the claim flip itself is legal already,
--     but the release is not: a terminal/transient refusal leaves
--     the row 'processing' with no provider_ref, and the stranded
--     recovery in pollProcessing marks it 'unknown' after 10
--     minutes instead of returning it to 'approved' for the next
--     sweep. Safe (never re-sent, human-resolvable), but the
--     two-strike auto-retry waits on the migration. Run
--     `npm run migrate` once.
--
-- No ledger touch, no new columns, no new tables.

CREATE OR REPLACE FUNCTION assert_legal_payout_transition() RETURNS TRIGGER AS $$
DECLARE allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  allowed := CASE OLD.status
    WHEN 'requested'        THEN ARRAY['pending_approval','approved','rejected','failed','unknown','processing']
    WHEN 'pending_approval' THEN ARRAY['approved','rejected','failed','unknown','processing']
    WHEN 'awaiting_code'    THEN ARRAY['processing','rejected']
    WHEN 'approved'         THEN ARRAY['processing','rejected','failed','unknown']
    WHEN 'processing'       THEN ARRAY['paid','failed','unknown','approved']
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
