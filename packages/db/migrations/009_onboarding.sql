-- Two-stage onboarding, beneficial owners, and identity verification.
--
-- ---------------------------------------------------------------------------
-- 1. A USER IS NOT A MERCHANT
-- ---------------------------------------------------------------------------
--
-- Until now every account WAS a merchant. That forced anyone who
-- signed up to declare a business before they had looked at anything.
--
-- Now `merchant_users.merchant_id` is nullable. A person can hold an
-- account, read the docs and poke at the sandbox, and only later apply
-- to take money. The application is a deliberate, separate act.

ALTER TABLE merchant_users ALTER COLUMN merchant_id DROP NOT NULL;

ALTER TABLE merchant_users
  ADD COLUMN full_name TEXT,
  ADD COLUMN phone TEXT;

-- Email is unique per merchant today, which cannot work when merchant_id
-- is NULL. Identity now belongs to the person, so email is globally unique.
ALTER TABLE merchant_users DROP CONSTRAINT IF EXISTS merchant_users_merchant_id_email_key;
CREATE UNIQUE INDEX merchant_users_email_unique ON merchant_users (lower(email));

-- ---------------------------------------------------------------------------
-- 2. THE APPLICATION
-- ---------------------------------------------------------------------------

CREATE TYPE application_status AS ENUM (
  'draft',            -- being filled in, nobody is waiting on us
  'submitted',        -- the clock starts here
  'under_review',
  'more_info_needed', -- back to the applicant with specifics
  'approved',
  'rejected'
);

CREATE TABLE merchant_applications (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id     TEXT NOT NULL UNIQUE,          -- app_01HXYZ
  user_id       UUID NOT NULL REFERENCES merchant_users(id) ON DELETE CASCADE,
  merchant_id   UUID REFERENCES merchants(id), -- created on approval

  status        application_status NOT NULL DEFAULT 'draft',

  -- Business
  legal_name        TEXT,
  trading_name      TEXT,
  business_type     TEXT,   -- 'sole_proprietor' | 'limited_company' | 'partnership' | 'ngo'
  registration_number TEXT,
  tin               TEXT,
  sector            TEXT,
  website           TEXT,
  description       TEXT,

  -- Address
  address_line      TEXT,
  city              TEXT,
  region            TEXT,
  digital_address   TEXT,   -- GhanaPostGPS, e.g. GA-123-4567

  -- Expected activity. Feeds the risk tier, and a wild mismatch between
  -- what was declared and what actually happens is a monitoring signal.
  expected_monthly_volume_minor BIGINT,
  expected_avg_transaction_minor BIGINT,

  -- The 7-day clock. Stored rather than computed so a change of policy
  -- does not silently rewrite what an applicant was already promised.
  submitted_at      TIMESTAMPTZ,
  review_due_at     TIMESTAMPTZ,

  decided_at        TIMESTAMPTZ,
  decided_by        UUID REFERENCES admin_users(id),
  decision_note     TEXT,
  more_info_request TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX applications_queue ON merchant_applications (review_due_at)
  WHERE status IN ('submitted', 'under_review', 'more_info_needed');
CREATE UNIQUE INDEX applications_one_open_per_user ON merchant_applications (user_id)
  WHERE status NOT IN ('approved', 'rejected');

-- ---------------------------------------------------------------------------
-- 3. BENEFICIAL OWNERS
-- ---------------------------------------------------------------------------

-- Anyone holding 25% or more must be identified. This is not optional
-- decoration: it is the core of AML beneficial-ownership rules, the
-- Financial Intelligence Centre expects it, and a BoG licence
-- application will ask for it directly.
--
-- The PEP flag matters too. A politically exposed person is not barred,
-- but they require enhanced due diligence, and discovering one after
-- onboarding is far worse than declaring one during it.
CREATE TABLE business_owners (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID NOT NULL REFERENCES merchant_applications(id) ON DELETE CASCADE,

  full_name      TEXT NOT NULL,
  role           TEXT NOT NULL,        -- 'director' | 'shareholder' | 'signatory'
  ownership_percent NUMERIC(5,2),
  date_of_birth  DATE,
  nationality    TEXT,

  ghana_card_number TEXT,
  phone          TEXT,
  email          TEXT,

  is_pep         BOOLEAN NOT NULL DEFAULT false,
  pep_detail     TEXT,

  -- Set once identity verification passes for this person.
  verified_at    TIMESTAMPTZ,

  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT pep_needs_detail CHECK (NOT is_pep OR pep_detail IS NOT NULL),
  CONSTRAINT sane_ownership CHECK (ownership_percent IS NULL OR (ownership_percent >= 0 AND ownership_percent <= 100))
);

-- ---------------------------------------------------------------------------
-- 4. IDENTITY VERIFICATION
-- ---------------------------------------------------------------------------

CREATE TYPE verification_status AS ENUM ('pending', 'passed', 'failed', 'manual_review', 'expired');

-- WHAT THIS TABLE DELIBERATELY DOES NOT CONTAIN
--
-- No selfie. No video. No face template. No biometric of any kind.
--
-- Biometric data is SENSITIVE personal data under the Data Protection
-- Act, 2012 (Act 843). Storing it means a far higher duty of care, a
-- breach becomes catastrophic rather than merely bad, and there is no
-- product reason to keep it: the vendor performed the match, and what
-- we need is the ANSWER.
--
-- So the images go from the browser to the verification provider and
-- are never persisted here. What lands in this table is the provider's
-- job reference, the outcome, and enough of an audit trail to explain a
-- decision months later.
CREATE TABLE identity_verifications (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id UUID REFERENCES merchant_applications(id) ON DELETE CASCADE,
  owner_id       UUID REFERENCES business_owners(id) ON DELETE CASCADE,

  provider       TEXT NOT NULL,          -- 'smile_id'
  provider_job_id TEXT,                  -- their reference, for support and disputes
  job_type       TEXT NOT NULL,          -- 'biometric_kyc' | 'document_verification'

  id_type        TEXT,                   -- 'GHANA_CARD' | 'PASSPORT' | 'DRIVERS_LICENSE'
  id_number_last4 TEXT,                  -- last four only. Never the full number.

  status         verification_status NOT NULL DEFAULT 'pending',

  -- Two separate results, because they fail for different reasons and a
  -- merchant deserves to be told which. Liveness failing usually means
  -- bad lighting or a photo-of-a-photo; a face mismatch means the
  -- selfie is not the person on the card.
  liveness_passed BOOLEAN,
  face_match_passed BOOLEAN,
  id_authority_checked BOOLEAN,

  result_code    TEXT,
  result_text    TEXT,

  -- The whole provider response, redacted of anything image-shaped.
  raw_result     JSONB,

  attempted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ
);

CREATE INDEX identity_verifications_application ON identity_verifications (application_id);
CREATE INDEX identity_verifications_pending ON identity_verifications (attempted_at) WHERE status = 'pending';

-- Verification attempts are evidence of a decision. Append-only.
CREATE TRIGGER identity_verifications_no_delete
  BEFORE DELETE ON identity_verifications
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ---------------------------------------------------------------------------
-- 5. SETTLEMENT ACCOUNTS
-- ---------------------------------------------------------------------------

-- Where the money goes. Verified by name enquiry BEFORE anything is
-- paid out, because a typo'd account number that happens to exist sends
-- a merchant's takings to a stranger, and that is not recoverable.
CREATE TABLE settlement_accounts (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    UUID REFERENCES merchants(id) ON DELETE CASCADE,
  application_id UUID REFERENCES merchant_applications(id) ON DELETE CASCADE,

  kind           TEXT NOT NULL CHECK (kind IN ('bank', 'mobile_money')),
  account_number TEXT NOT NULL,
  account_name   TEXT NOT NULL,
  bank_code      TEXT,
  network        TEXT,

  -- The name the bank or MNO returned, which is what matters. If it
  -- disagrees with what the merchant typed, that is a stop, not a
  -- warning.
  enquiry_name   TEXT,
  enquiry_at     TIMESTAMPTZ,
  verified       BOOLEAN NOT NULL DEFAULT false,

  is_primary     BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX settlement_primary_per_merchant
  ON settlement_accounts (merchant_id) WHERE is_primary AND merchant_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. DOCUMENTS AGAINST APPLICATIONS
-- ---------------------------------------------------------------------------

ALTER TABLE kyb_documents
  ADD COLUMN application_id UUID REFERENCES merchant_applications(id) ON DELETE CASCADE,
  ADD COLUMN owner_id UUID REFERENCES business_owners(id) ON DELETE CASCADE,
  ADD COLUMN original_filename TEXT,
  ADD COLUMN content_type TEXT,
  ADD COLUMN size_bytes BIGINT;

ALTER TABLE kyb_documents ALTER COLUMN merchant_id DROP NOT NULL;

-- Test keys are issued at signup, before any merchant exists, so they
-- belong to the user until an application is approved.
ALTER TABLE api_keys ALTER COLUMN merchant_id DROP NOT NULL;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES merchant_users(id);

CREATE TRIGGER applications_touch BEFORE UPDATE ON merchant_applications
  FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Application status machine. Same discipline as charges and payouts.
CREATE OR REPLACE FUNCTION assert_legal_application_transition() RETURNS TRIGGER AS $$
DECLARE allowed TEXT[];
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  allowed := CASE OLD.status
    WHEN 'draft'            THEN ARRAY['submitted']
    WHEN 'submitted'        THEN ARRAY['under_review','more_info_needed','approved','rejected']
    WHEN 'under_review'     THEN ARRAY['more_info_needed','approved','rejected']
    -- An applicant who supplies what was asked for goes back into the
    -- queue rather than starting again.
    WHEN 'more_info_needed' THEN ARRAY['submitted','under_review','rejected']
    ELSE ARRAY[]::TEXT[]
  END;

  IF NOT (NEW.status::TEXT = ANY(allowed)) THEN
    RAISE EXCEPTION 'Illegal application transition % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER applications_status_transition BEFORE UPDATE OF status ON merchant_applications
  FOR EACH ROW EXECUTE FUNCTION assert_legal_application_transition();
