-- Outbound merchant webhooks.
--
-- ---------------------------------------------------------------------------
-- FIRST, A CORRECTION
-- ---------------------------------------------------------------------------
--
-- 001 gave webhook_endpoints a `secret_hash` column, copying the API-key
-- pattern. That was wrong, and the two cases are exact opposites:
--
--   API key          we only ever VERIFY one the merchant presents to us.
--                    A hash is correct, and irreversibility is the whole point.
--
--   Webhook secret   we must PRODUCE an HMAC with it on every delivery.
--                    A hash cannot sign anything. It has to be recoverable.
--
-- So the secret is stored encrypted (AES-256-GCM under a key held outside the
-- database) rather than hashed. That is a weaker guarantee and it is the
-- correct one — a database dump alone does not yield signing secrets, but the
-- sender can still sign.
--
-- The hash column stays for now so existing rows are not broken; nothing reads
-- it. Dropping it is a later migration once no endpoint predates this one.

ALTER TABLE webhook_endpoints
  ADD COLUMN secret_encrypted BYTEA,
  ADD COLUMN secret_key_id    TEXT;

-- ---------------------------------------------------------------------------
-- Events
-- ---------------------------------------------------------------------------

-- What happened, in the merchant's language. Generated once per business event
-- and fanned out to every endpoint that wants it.
CREATE TABLE webhook_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  event_type    TEXT NOT NULL,          -- 'payment_intent.succeeded'

  -- Derived from the business event: 'payment_intent.succeeded:pi_01HXYZ'.
  -- Both the callback worker and the poller can resolve the same charge, and
  -- whichever gets there second must not emit a second event.
  idempotency_key TEXT NOT NULL UNIQUE,

  -- Per-intent, monotonically increasing. Delivery is unordered, so the
  -- merchant needs this to discard an event older than one already processed.
  sequence      BIGINT NOT NULL DEFAULT 1,

  payload       JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX webhook_events_merchant ON webhook_events (merchant_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Deliveries
-- ---------------------------------------------------------------------------

-- One row per (event, endpoint). A merchant with two endpoints gets two
-- deliveries of the same event, each retrying independently — one broken
-- endpoint must not hold up the other.
CREATE TABLE webhook_deliveries (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id      UUID NOT NULL REFERENCES webhook_events(id),
  endpoint_id   UUID NOT NULL REFERENCES webhook_endpoints(id),
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  url           TEXT NOT NULL,          -- snapshot: the endpoint may change later
  attempts      INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  delivered_at  TIMESTAMPTZ,
  last_status   INT,
  last_error    TEXT,
  last_attempt_ms INT,

  -- Retries exhausted. NOT deleted — a dead delivery is a merchant who does
  -- not know they were paid, and someone has to notice.
  dead_at       TIMESTAMPTZ,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE (event_id, endpoint_id)
);

-- The sender's working set. Partial so it stays small: delivered rows are the
-- overwhelming majority and are never scanned again.
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at)
  WHERE delivered_at IS NULL AND dead_at IS NULL;

CREATE INDEX webhook_deliveries_dead ON webhook_deliveries (dead_at)
  WHERE dead_at IS NOT NULL;

-- Deliveries are evidence of what we told a merchant and when.
CREATE TRIGGER webhook_deliveries_no_delete
  BEFORE DELETE ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
