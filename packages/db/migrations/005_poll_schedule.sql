-- Poll scheduling for unresolved charges.
--
-- A charge in `unknown` means we asked a gateway to move money and never got a
-- clear answer. The customer's wallet may or may not have been debited. Nothing
-- currently chases these, so they sit there forever — which is the single
-- worst state for a payment to be in, because both the merchant and the
-- customer are waiting and neither knows on what.
--
-- These columns give the poller its own schedule rather than borrowing
-- updated_at. Reusing updated_at would mean any unrelated write reset the
-- backoff, and a charge could be polled every second forever.

ALTER TABLE charges
  ADD COLUMN last_polled_at TIMESTAMPTZ,
  ADD COLUMN poll_attempts  INT NOT NULL DEFAULT 0,
  -- When the poller should next look. NULL means "as soon as possible".
  ADD COLUMN next_poll_at   TIMESTAMPTZ;

-- The poller's working set. Partial so the index stays small: settled charges
-- are the overwhelming majority and none of them are ever polled.
CREATE INDEX charges_poll_queue ON charges (next_poll_at NULLS FIRST)
  WHERE status IN ('unknown', 'processing', 'requires_action');

-- Existing unresolved charges become eligible immediately.
UPDATE charges SET next_poll_at = now()
WHERE status IN ('unknown', 'processing', 'requires_action');

-- ---------------------------------------------------------------------------
-- Manual review queue
-- ---------------------------------------------------------------------------

-- A charge that stays ambiguous past the backoff schedule stops being an
-- engineering problem and becomes someone's job. This is that queue.
--
-- Deliberately a real table rather than a log line or an alert. An alert gets
-- acknowledged and forgotten; a row with an owner and a resolution note does
-- not, and in nine months when a merchant disputes something this is what you
-- show them.
CREATE TABLE review_items (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_id    UUID REFERENCES charges(id),
  merchant_id  UUID REFERENCES merchants(id),
  mode         api_mode NOT NULL,

  reason       TEXT NOT NULL,          -- 'ambiguous_timeout', 'amount_mismatch', ...
  detail       TEXT,
  amount_minor BIGINT,
  provider_key TEXT,
  provider_ref TEXT,

  -- Nobody has looked at it yet.
  assigned_to  UUID,
  resolved_at  TIMESTAMPTZ,
  resolved_by  UUID,
  resolution   TEXT,

  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- One open item per charge. Without this, a poller loop would create a new
  -- row on every pass and the queue would be unusable within a day.
  UNIQUE (charge_id, reason)
);

CREATE INDEX review_items_open ON review_items (created_at) WHERE resolved_at IS NULL;
