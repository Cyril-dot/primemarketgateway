-- Admin realm, sessions, payouts and complaints.
--
-- ---------------------------------------------------------------------------
-- WHY ADMINS ARE A SEPARATE TABLE
-- ---------------------------------------------------------------------------
--
-- An admin can approve a merchant, suspend an account and release money. That
-- is the highest privilege in the system. Merchant users live in
-- `merchant_users`; admins live here, authenticate through a different route,
-- and carry a different session cookie.
--
-- Sharing one users table with a `role` column is the common shortcut and it
-- means a single missed WHERE clause turns a merchant into an administrator.
-- Two tables cannot be confused by a forgotten predicate.

CREATE TYPE admin_role AS ENUM (
  'support',      -- read-only, plus replying to complaints
  'reviewer',     -- can approve or reject KYB
  'finance',      -- can request and approve payouts
  'owner'         -- everything, including managing admins
);

CREATE TABLE admin_users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,          -- scrypt, salted, versioned
  role          admin_role NOT NULL,

  -- Mandatory for finance and owner. Enforced in application code because the
  -- requirement follows the role, and roles change.
  totp_secret_encrypted BYTEA,
  totp_enabled_at TIMESTAMPTZ,

  disabled_at   TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    UUID REFERENCES admin_users(id)
);

-- ---------------------------------------------------------------------------
-- Sessions
-- ---------------------------------------------------------------------------

-- Server-side sessions rather than stateless JWTs.
--
-- The deciding factor is revocation. When an admin is compromised or a merchant
-- reports a stolen laptop, you need every session dead NOW. A JWT stays valid
-- until it expires, and building a revocation list means keeping server state
-- anyway, which is the thing JWTs were supposed to avoid.
--
-- Only a hash of the token is stored. A database dump does not yield live
-- sessions, exactly as with API keys.
CREATE TABLE sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    TEXT NOT NULL UNIQUE,

  -- Exactly one of these is set. The CHECK enforces it, so a session can never
  -- be ambiguous about which realm it belongs to.
  merchant_user_id UUID REFERENCES merchant_users(id) ON DELETE CASCADE,
  admin_user_id    UUID REFERENCES admin_users(id) ON DELETE CASCADE,

  ip            INET,
  user_agent    TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  revoked_reason TEXT,

  CONSTRAINT exactly_one_subject CHECK (
    (merchant_user_id IS NOT NULL AND admin_user_id IS NULL) OR
    (merchant_user_id IS NULL AND admin_user_id IS NOT NULL)
  )
);

CREATE INDEX sessions_live ON sessions (expires_at) WHERE revoked_at IS NULL;
CREATE INDEX sessions_merchant_user ON sessions (merchant_user_id) WHERE merchant_user_id IS NOT NULL;
CREATE INDEX sessions_admin_user ON sessions (admin_user_id) WHERE admin_user_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Payouts
-- ---------------------------------------------------------------------------

CREATE TYPE payout_status AS ENUM (
  'requested',        -- merchant asked for it
  'pending_approval', -- above the threshold, waiting on a second admin
  'approved',
  'processing',       -- sent to a gateway
  'paid',
  'failed',
  'rejected',
  'unknown'           -- gateway did not confirm. Never re-send blind.
);

CREATE TABLE payouts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id     TEXT NOT NULL UNIQUE,      -- po_01HXYZ
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  mode          api_mode NOT NULL,

  amount_minor  BIGINT NOT NULL CHECK (amount_minor > 0),
  currency      CHAR(3) NOT NULL DEFAULT 'GHS',
  status        payout_status NOT NULL DEFAULT 'requested',

  -- Snapshot of the destination AT REQUEST TIME. If the merchant later edits
  -- their settlement account, this payout still shows where the money actually
  -- went. Reading the current account would rewrite history.
  destination_kind TEXT NOT NULL,          -- 'mobile_money' | 'bank'
  destination_account TEXT NOT NULL,
  destination_name TEXT NOT NULL,
  destination_network TEXT,

  provider_key  TEXT,
  provider_ref  TEXT,
  failure_reason TEXT,

  requested_by  UUID REFERENCES merchant_users(id),
  requested_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at  TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payouts_merchant ON payouts (merchant_id, requested_at DESC);
CREATE INDEX payouts_queue ON payouts (status, requested_at)
  WHERE status IN ('requested', 'pending_approval', 'approved', 'processing', 'unknown');

-- ---------------------------------------------------------------------------
-- Dual control on payouts
-- ---------------------------------------------------------------------------

-- Above a threshold a payout needs two different admins: one to request the
-- release, another to approve it. This is the single most effective control
-- against insider fraud, and it is far easier to build now than to retrofit
-- once money is moving.
--
-- The UNIQUE constraint means one admin cannot record both decisions, even by
-- calling the endpoint twice.
CREATE TABLE payout_approvals (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id     UUID NOT NULL REFERENCES payouts(id),
  admin_user_id UUID NOT NULL REFERENCES admin_users(id),
  decision      TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  UNIQUE (payout_id, admin_user_id)
);

CREATE TRIGGER payout_approvals_append_only
  BEFORE UPDATE OR DELETE ON payout_approvals
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ---------------------------------------------------------------------------
-- Complaints
-- ---------------------------------------------------------------------------

CREATE TYPE complaint_status AS ENUM ('open', 'in_progress', 'waiting_on_merchant', 'resolved', 'closed');

-- Bank of Ghana expects a complaints procedure with recorded outcomes, so this
-- is a table with owners and resolutions rather than an inbox folder.
CREATE TABLE complaints (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id     TEXT NOT NULL UNIQUE,      -- cmp_01HXYZ
  merchant_id   UUID REFERENCES merchants(id),
  charge_id     UUID REFERENCES charges(id),

  -- Complaints often come from the CUSTOMER, who has no account with us.
  reporter_name  TEXT NOT NULL,
  reporter_email TEXT,
  reporter_phone TEXT,

  subject       TEXT NOT NULL,
  body          TEXT NOT NULL,
  status        complaint_status NOT NULL DEFAULT 'open',
  priority      TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),

  assigned_to   UUID REFERENCES admin_users(id),
  resolution    TEXT,
  resolved_at   TIMESTAMPTZ,
  resolved_by   UUID REFERENCES admin_users(id),

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX complaints_open ON complaints (created_at) WHERE resolved_at IS NULL;
CREATE INDEX complaints_merchant ON complaints (merchant_id);

-- ---------------------------------------------------------------------------
-- Merchant suspension detail
-- ---------------------------------------------------------------------------

ALTER TABLE merchants
  ADD COLUMN suspended_at TIMESTAMPTZ,
  ADD COLUMN suspended_by UUID REFERENCES admin_users(id),
  ADD COLUMN kyb_reviewed_at TIMESTAMPTZ,
  ADD COLUMN kyb_reviewed_by UUID REFERENCES admin_users(id),
  ADD COLUMN kyb_reject_reason TEXT;

CREATE TRIGGER payouts_touch BEFORE UPDATE ON payouts
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TRIGGER complaints_touch BEFORE UPDATE ON complaints
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Payout status machine. Same principle as charges: `unknown` means the gateway
-- never confirmed and the money may already have left, so it can never go back
-- to processing and be sent again.
CREATE OR REPLACE FUNCTION assert_legal_payout_transition() RETURNS TRIGGER AS $$
DECLARE allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  allowed := CASE OLD.status
    WHEN 'requested'        THEN ARRAY['pending_approval','approved','rejected']
    WHEN 'pending_approval' THEN ARRAY['approved','rejected']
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

CREATE TRIGGER payouts_status_transition BEFORE UPDATE OF status ON payouts
  FOR EACH ROW EXECUTE FUNCTION assert_legal_payout_transition();
