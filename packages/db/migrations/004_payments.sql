-- Payments core: intents, charges, provider attempts.
--
-- THE SHAPE, AND WHY
--
--   payment_intent   what the MERCHANT asked for. One per order. Immutable
--                    amount. This is the merchant's handle on the payment and
--                    the thing their API calls return.
--
--   charge           one attempt-group at collecting that intent. Usually one
--                    per intent; more if the customer retries after a decline.
--
--   provider_attempt one HTTP call to one gateway. A charge that failed over
--                    from Nalo to Flutterwave has two.
--
-- Splitting charge from attempt is what makes multi-gateway honest. The
-- merchant sees one payment; you see which rails carried it, what each one
-- said, and how long each took. Collapsing them means a failover destroys the
-- evidence of the first attempt, which is exactly the evidence you need when
-- reconciling a double-debit claim.

CREATE TYPE payment_status AS ENUM (
  'created',
  'requires_action',
  'processing',
  'succeeded',
  'failed',
  'unknown',          -- possibly-moved money. NEVER collapse into 'failed'.
  'expired',
  'manual_review',
  'reversed'
);

CREATE TYPE payment_method AS ENUM ('mobile_money', 'card', 'bank_transfer');
CREATE TYPE mno_network AS ENUM ('MTN', 'TELECEL', 'AIRTELTIGO');

-- ---------------------------------------------------------------------------
-- Payment intents
-- ---------------------------------------------------------------------------

CREATE TABLE payment_intents (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id     TEXT NOT NULL UNIQUE,          -- pi_01HXYZ, returned to the merchant
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  -- Pesewas. Set once at creation and never updated: if the merchant wants a
  -- different amount, that is a different intent. An amount that can drift
  -- after the customer has seen it is a dispute waiting to happen.
  amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
  currency      CHAR(3) NOT NULL DEFAULT 'GHS',

  -- The merchant's own order id. Unique per merchant so a retried API call
  -- with the same reference cannot create a second intent.
  reference     TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',

  method        payment_method NOT NULL,
  network       mno_network,

  customer_msisdn TEXT,
  customer_email  TEXT,
  customer_name   TEXT,

  status        payment_status NOT NULL DEFAULT 'created',
  return_url    TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}',

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Intents do not live forever. An unpaid intent from three weeks ago that
  -- suddenly completes is a reconciliation problem, not a happy surprise.
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours',

  UNIQUE (merchant_id, reference, mode),
  CONSTRAINT momo_needs_network CHECK (method <> 'mobile_money' OR network IS NOT NULL)
);

CREATE INDEX payment_intents_merchant ON payment_intents (merchant_id, created_at DESC);
CREATE INDEX payment_intents_status ON payment_intents (status) WHERE status IN ('processing', 'requires_action', 'unknown');

-- ---------------------------------------------------------------------------
-- Charges
-- ---------------------------------------------------------------------------

CREATE TABLE charges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id     TEXT NOT NULL UNIQUE,          -- chg_01HXYZ
  intent_id     UUID NOT NULL REFERENCES payment_intents(id),
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
  currency      CHAR(3) NOT NULL DEFAULT 'GHS',
  status        payment_status NOT NULL DEFAULT 'created',

  -- Fees resolved at capture. Nullable because the gateway's own fee is often
  -- unknown until their statement arrives — reconciliation trues it up.
  akwapay_fee_minor  BIGINT,
  gateway_fee_minor  BIGINT,
  reserve_minor      BIGINT,

  -- Which gateway ultimately carried it. Denormalised from the winning attempt
  -- because every reconciliation query wants it and nobody wants that join.
  settled_provider_key TEXT,

  -- Set when the charge enters 'unknown', so the poller knows how long it has
  -- been ambiguous and when to escalate to manual review.
  unknown_since TIMESTAMPTZ,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX charges_intent ON charges (intent_id);
CREATE INDEX charges_merchant ON charges (merchant_id, created_at DESC);
-- The poller's working set.
CREATE INDEX charges_unresolved ON charges (status, unknown_since)
  WHERE status IN ('unknown', 'processing', 'requires_action');

-- ---------------------------------------------------------------------------
-- Provider attempts
-- ---------------------------------------------------------------------------

CREATE TABLE provider_attempts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_id     UUID REFERENCES charges(id),
  merchant_id   UUID REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  provider_key    TEXT NOT NULL,
  -- Callbacks are routed by the version recorded HERE, never by current config.
  -- Get that wrong and every in-flight payment at a version cutover becomes an
  -- orphan nobody can resolve.
  adapter_version TEXT NOT NULL,
  attempt_number  INT NOT NULL DEFAULT 1,

  operation     TEXT NOT NULL,             -- 'collection', 'status', 'payout'
  -- The gateway's own handle. This is what its callback will echo, so it is the
  -- lookup key for every inbound callback.
  provider_ref  TEXT,

  http_method   TEXT,
  url           TEXT,
  http_status   INT,
  -- Already redacted by the adapter. This table is long-lived and widely read;
  -- an unredacted secret in it is a durable breach, not a transient one.
  request_body  JSONB,
  response_body JSONB,

  latency_ms    INT,
  outcome       TEXT NOT NULL,             -- 'ok' | 'error' | 'timeout'
  error_code    TEXT,                      -- canonical ErrorCode
  failed_over   BOOLEAN NOT NULL DEFAULT false,

  started_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX provider_attempts_charge ON provider_attempts (charge_id, attempt_number);
-- THE lookup an inbound callback performs. Must be fast and must be scoped by
-- provider: two gateways can legitimately issue the same reference string.
CREATE INDEX provider_attempts_ref ON provider_attempts (provider_key, provider_ref)
  WHERE provider_ref IS NOT NULL;
CREATE INDEX provider_attempts_created ON provider_attempts (created_at DESC);

-- Attempts are evidence. Same rule as the ledger: append-only.
CREATE TRIGGER provider_attempts_append_only
  BEFORE DELETE ON provider_attempts
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ---------------------------------------------------------------------------
-- Raw callbacks
-- ---------------------------------------------------------------------------

-- Every callback body, exactly as received, before anything interprets it.
-- When a gateway insists they sent something and your system disagrees, this
-- table settles it. Cheap to keep, impossible to reconstruct later.
CREATE TABLE raw_callbacks (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_key  TEXT NOT NULL,
  mode          api_mode NOT NULL,
  body          TEXT NOT NULL,
  headers       JSONB NOT NULL DEFAULT '{}',
  source_ip     TEXT,
  received_at   TIMESTAMPTZ NOT NULL,

  -- Set once the worker has interpreted it.
  processed_at  TIMESTAMPTZ,
  charge_id     UUID REFERENCES charges(id),
  process_error TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX raw_callbacks_unprocessed ON raw_callbacks (received_at) WHERE processed_at IS NULL;
CREATE INDEX raw_callbacks_charge ON raw_callbacks (charge_id) WHERE charge_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- API idempotency
-- ---------------------------------------------------------------------------

-- Stripe-style: the same Idempotency-Key with the same body returns the stored
-- response; with a DIFFERENT body it returns 409. That second case almost
-- always means a bug in the caller's retry logic, and telling them beats
-- guessing which body they meant.
CREATE TABLE idempotency_keys (
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  key           TEXT NOT NULL,
  mode          api_mode NOT NULL,
  request_hash  TEXT NOT NULL,
  response_status INT,
  response_body JSONB,
  -- Set at the start, cleared on completion. A key that is locked and stale
  -- means a request died mid-flight and needs investigating.
  locked_at     TIMESTAMPTZ,
  completed_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL DEFAULT now() + interval '24 hours',

  PRIMARY KEY (merchant_id, key, mode)
);

CREATE INDEX idempotency_keys_expiry ON idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_intents_touch BEFORE UPDATE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TRIGGER charges_touch BEFORE UPDATE ON charges
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------------------
-- Status transition enforcement
-- ---------------------------------------------------------------------------

-- The state machine, in the database rather than only in application code.
--
-- The rule that matters: 'unknown' can resolve to succeeded, failed or
-- manual_review, but NEVER back to processing. Allowing that would let a
-- retry path re-issue a charge that may already have debited the customer.
CREATE OR REPLACE FUNCTION assert_legal_status_transition() RETURNS TRIGGER AS $$
DECLARE
  allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;  -- idempotent re-delivery of the same callback
  END IF;

  allowed := CASE OLD.status
    WHEN 'created'         THEN ARRAY['requires_action','processing','failed','expired']
    WHEN 'requires_action' THEN ARRAY['processing','succeeded','failed','expired','unknown']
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

CREATE TRIGGER charges_status_transition BEFORE UPDATE OF status ON charges
  FOR EACH ROW EXECUTE FUNCTION assert_legal_status_transition();

CREATE TRIGGER payment_intents_status_transition BEFORE UPDATE OF status ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION assert_legal_status_transition();
