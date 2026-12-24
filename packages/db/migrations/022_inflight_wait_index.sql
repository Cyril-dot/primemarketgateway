-- 022: in-flight initiation wait period (owner decision, 2026-10-09).
--
-- While a payment for a number is still going (its intent has not
-- reached a terminal state), a new initiation for the same number
-- waits until 10 minutes after the in-flight attempt started — or
-- until it resolves, whichever comes first. The lookup lives in
-- phone-guard.ts (getInFlightInitiation) and reads recent
-- non-terminal intents by customer_msisdn; this partial index keeps
-- that lookup cheap. The wait period works without this index —
-- it is a performance aid, not a prerequisite.
CREATE INDEX IF NOT EXISTS payment_intents_inflight
  ON payment_intents (created_at DESC)
  WHERE status IN ('created', 'requires_action', 'processing', 'unknown', 'manual_review');
