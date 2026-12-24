-- 026: customer refund requests (owner order, 2026-10-19).
--
-- A customer who paid through the platform can request a refund from
-- the standalone refund site: they enter the BluPay reference from
-- their payment SMS and the number they paid with. The API verifies
-- both against a SUCCEEDED charge before a row is created here, so a
-- row in this table always names a real payment. Nothing moves on
-- creation: an admin approves (or rejects) in the console, approval
-- executes the refund from the BluPay wallet over the sealed chain,
-- and the customer is told by SMS at request and at completion.
--
-- The refund amount is the REQUESTED basis (amount_minor minus the
-- pinned customer fee) — what the merchant was credited for the
-- payment, mirroring the manual wallet refunds the owner already
-- makes. The charged (grossed) amount is kept alongside for display.

BEGIN;

CREATE TABLE IF NOT EXISTS refund_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id       TEXT NOT NULL UNIQUE,            -- rfd_…
  charge_id       UUID NOT NULL REFERENCES charges(id),
  merchant_id     UUID NOT NULL REFERENCES merchants(id),
  mode            api_mode NOT NULL,
  customer_msisdn TEXT NOT NULL,                   -- canonical 233… form, from the intent
  provider_ref    TEXT NOT NULL,                   -- the BluPay ref the customer entered (BP0R…)
  amount_minor    BIGINT NOT NULL CHECK (amount_minor > 0),   -- refund amount (requested basis)
  charged_minor   BIGINT NOT NULL CHECK (charged_minor > 0),  -- what the customer actually paid (grossed)
  currency        CHAR(3) NOT NULL DEFAULT 'GHS',
  reason          TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'sent', 'failed')),
  refund_ref      TEXT,                            -- BluPay ref of the refund send, once sent
  failure_reason  TEXT,
  decided_by      UUID,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One live request per charge: a charge can be refunded once. A
-- rejected request does not block a fresh one (partial unique index
-- over the states that mean "this money is spoken for").
CREATE UNIQUE INDEX IF NOT EXISTS refund_requests_charge_live
  ON refund_requests (charge_id)
  WHERE status IN ('pending', 'approved', 'sent');

CREATE INDEX IF NOT EXISTS refund_requests_status_created
  ON refund_requests (status, created_at DESC);

COMMIT;
