-- AkwaPay identity & onboarding schema.
--
-- Covers the merchant-side journey: account → verification → keys → gateway
-- connections. Everything here is what the merchant sees or owns.
--
-- Two conventions applied throughout:
--   * `mode` is a hard discriminator on every table that touches money or keys.
--     A test key must be INCAPABLE of reading live rows, not merely discouraged.
--   * secrets are stored as SHA-256 hashes. The plaintext exists exactly once,
--     in the HTTP response that created it. If a merchant loses it they rotate;
--     there is no recovery path, and that is the correct design.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE merchant_status AS ENUM (
  'pending_email',      -- signed up, email not confirmed
  'pending_profile',    -- email confirmed, business details incomplete
  'pending_kyb',        -- documents submitted, awaiting review
  'kyb_rejected',       -- rejected with a reason; can resubmit
  'active',             -- live keys issued
  'suspended',          -- compliance or risk action; live keys refuse
  'closed'
);

CREATE TYPE api_mode AS ENUM ('test', 'live');
CREATE TYPE api_key_type AS ENUM ('publishable', 'secret');

CREATE TABLE merchants (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Short public identifier shown in the dashboard: mch_7QWv2Kx9Lp.
  -- Safe to share; it identifies but does not authenticate.
  public_id           TEXT NOT NULL UNIQUE,
  legal_name          TEXT NOT NULL,
  trading_name        TEXT,
  status              merchant_status NOT NULL DEFAULT 'pending_email',
  country             CHAR(2) NOT NULL DEFAULT 'GH',

  -- Ghana-specific registration details, collected at the profile step.
  business_reg_number TEXT,
  tin                 TEXT,

  -- Risk tier, assigned at approval. Enforced on every charge.
  daily_volume_cap_minor    BIGINT,
  per_txn_max_minor         BIGINT,
  rolling_reserve_bps       INT NOT NULL DEFAULT 0,
  settlement_delay_days     INT NOT NULL DEFAULT 1,

  suspended_reason    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at        TIMESTAMPTZ
);

CREATE TYPE merchant_role AS ENUM ('owner', 'admin', 'developer', 'support', 'finance');

CREATE TABLE merchant_users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,          -- argon2id
  role          merchant_role NOT NULL,
  email_verified_at TIMESTAMPTZ,
  -- Mandatory for owner/admin/finance. Enforced in application code because
  -- the requirement is role-dependent and roles can change.
  totp_secret_encrypted BYTEA,
  totp_enabled_at TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, email)
);

-- ---------------------------------------------------------------------------
-- API keys
-- ---------------------------------------------------------------------------

CREATE TABLE api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id   UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  mode          api_mode NOT NULL,
  key_type      api_key_type NOT NULL,

  -- Lookup happens on this, not on the hash: it's the short random segment
  -- printed in the key itself, so we can find the candidate row with an index
  -- hit and then verify the full secret in constant time. Without it you'd be
  -- hashing against every key in the table on every request.
  lookup_prefix TEXT NOT NULL,
  -- SHA-256 of the full plaintext key. Never reversible, never logged.
  key_hash      TEXT NOT NULL,
  -- Last four characters, for "which key is this?" in the dashboard.
  last_four     CHAR(4) NOT NULL,

  label         TEXT,
  created_by    UUID REFERENCES merchant_users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,

  -- Rotation with a grace period: set revoked_at in the future, both keys work
  -- until then. Immediate revocation sets it to now().
  revoked_at    TIMESTAMPTZ,

  UNIQUE (lookup_prefix)
);

CREATE INDEX api_keys_merchant_mode ON api_keys (merchant_id, mode) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- KYB documents
-- ---------------------------------------------------------------------------

CREATE TYPE kyb_doc_type AS ENUM (
  'ghana_card', 'business_registration', 'tin_certificate',
  'proof_of_address', 'director_id', 'bank_statement'
);

CREATE TABLE kyb_documents (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  doc_type     kyb_doc_type NOT NULL,
  storage_key  TEXT NOT NULL,           -- encrypted object store, never a public URL
  uploaded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at  TIMESTAMPTZ,
  reviewed_by  UUID,
  approved     BOOLEAN,
  reject_reason TEXT
);

-- ---------------------------------------------------------------------------
-- Gateway connections — the "connect to the gateways" step
-- ---------------------------------------------------------------------------

-- Two models, and a merchant can mix them per gateway:
--
--   'platform'  AkwaPay's own gateway account carries the charge. Funds land in
--               AkwaPay's collection account and settle to the merchant on T+N.
--               This is aggregation + custody — a licensed activity in Ghana
--               under Act 987. See the architecture doc §0.2.
--
--   'byo'       The merchant's OWN gateway account carries the charge. AkwaPay
--               orchestrates, routes, retries and reconciles, but funds settle
--               from the gateway directly to the merchant. AkwaPay never holds
--               customer money, which keeps this side of the product in
--               Technical Service Provider territory.
--
-- Supporting both is deliberate. 'byo' merchants can go live without waiting on
-- a licence, and it is also the honest answer for a large merchant who already
-- has better Nalo pricing than you could negotiate on their behalf.
CREATE TYPE connection_model AS ENUM ('platform', 'byo');

CREATE TABLE gateway_connections (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  provider_key   TEXT NOT NULL,          -- 'nalo' | 'flutterwave' | 'expresspay'
  mode           api_mode NOT NULL,
  model          connection_model NOT NULL,

  enabled        BOOLEAN NOT NULL DEFAULT true,
  -- Routing hints the merchant controls from the dashboard.
  pinned         BOOLEAN NOT NULL DEFAULT false,
  excluded       BOOLEAN NOT NULL DEFAULT false,

  -- Populated only when model = 'byo'. A KMS key reference plus ciphertext —
  -- never the raw credential, and never readable by the dashboard service.
  credentials_kms_key_id TEXT,
  credentials_ciphertext BYTEA,
  -- Set after a successful test charge. A connection that has never proven it
  -- works must not be routable, or the first real customer discovers the typo.
  verified_at    TIMESTAMPTZ,
  last_error     TEXT,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, provider_key, mode),

  CONSTRAINT byo_needs_credentials CHECK (
    model = 'platform' OR credentials_ciphertext IS NOT NULL
  ),
  CONSTRAINT pinned_xor_excluded CHECK (NOT (pinned AND excluded))
);

-- ---------------------------------------------------------------------------
-- Webhook endpoints the merchant registers
-- ---------------------------------------------------------------------------

CREATE TABLE webhook_endpoints (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  mode         api_mode NOT NULL,
  url          TEXT NOT NULL,
  -- whsec_... shown once at creation, same rule as API keys.
  secret_hash  TEXT NOT NULL,
  secret_last_four CHAR(4) NOT NULL,
  enabled_events TEXT[] NOT NULL DEFAULT ARRAY['*'],
  disabled_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT https_only CHECK (url LIKE 'https://%')
);

-- ---------------------------------------------------------------------------
-- Audit log — append-only, who did what
-- ---------------------------------------------------------------------------

CREATE TABLE audit_log (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  merchant_id  UUID,
  actor_user_id UUID,
  actor_type   TEXT NOT NULL,     -- 'merchant_user' | 'internal_admin' | 'system'
  action       TEXT NOT NULL,     -- 'api_key.created', 'gateway.connected', ...
  target       TEXT,
  metadata     JSONB NOT NULL DEFAULT '{}',
  ip           INET,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE RULE audit_log_no_update AS ON UPDATE TO audit_log DO INSTEAD NOTHING;
CREATE RULE audit_log_no_delete AS ON DELETE TO audit_log DO INSTEAD NOTHING;
