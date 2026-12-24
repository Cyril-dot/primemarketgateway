-- 042: strict Ghana Card registration (owner order, 2026-12-13).
--
-- Registration is strict from now on: an applicant uploads the front
-- and back of their Ghana Card and gives the card number, and nobody
-- goes live until the owner approves the card. This supersedes the
-- 2026-10-07 decision that documents do not gate submission.
--
-- Three schema pieces make that possible:
--
--   1. kyb_documents.doc_type becomes TEXT with a CHECK. The column
--      was the kyb_doc_type enum from 001 ('ghana_card', ...), but
--      the code inserts the DOCUMENT_TYPES keys from
--      packages/db/src/documents.ts ('ghana_card_front',
--      'ghana_card_back', 'selfie', ...) — every one of those
--      inserts fails against the enum today. The CHECK lists every
--      DOCUMENT_TYPES key plus the legacy enum values, so existing
--      rows survive the conversion untouched.
--
--   2. document_blobs holds the encrypted document bytes in
--      Postgres. Local disk does not survive a redeploy on the
--      current hosting, so uploads were one restart from gone. The
--      bytes stored here are already AES-256-GCM ciphertext from
--      DocumentStore (key outside the database) — never plaintext,
--      so a stolen dump still yields nothing.
--
--   3. merchant_applications.ghana_card_number: the card number the
--      applicant typed on the Ghana Card step. (business_owners
--      already has its own column; either one satisfies the
--      submission check, so an owner row created the old way still
--      counts.)
--
-- Safe to re-run (IF NOT EXISTS / IF EXISTS / guarded DO blocks
-- throughout) and independent of 038–041. Run once:
--   npm run migrate
-- Until it runs, document uploads of the new doc_types still fail
-- on the enum (the pre-existing bug), PATCH /v1/apply refuses a
-- ghana_card_number with 409 migration_required rather than
-- silently dropping it, and submission stays blocked on the
-- missing card — fail-closed, never fail-open.

-- ---------------------------------------------------------------------------
-- 1. doc_type: enum -> TEXT + CHECK
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'kyb_documents'
      AND column_name = 'doc_type'
      AND udt_name = 'kyb_doc_type'
  ) THEN
    ALTER TABLE kyb_documents
      ALTER COLUMN doc_type TYPE TEXT USING doc_type::text;
  END IF;
END $$;

ALTER TABLE kyb_documents DROP CONSTRAINT IF EXISTS kyb_documents_doc_type_check;
ALTER TABLE kyb_documents
  ADD CONSTRAINT kyb_documents_doc_type_check
  CHECK (doc_type IN (
    -- DOCUMENT_TYPES keys (packages/db/src/documents.ts)
    'ghana_card_front', 'ghana_card_back', 'selfie',
    'business_registration', 'tin_certificate',
    'proof_of_address', 'bank_statement',
    -- legacy kyb_doc_type enum values (migration 001)
    'ghana_card', 'director_id'
  ));

-- The enum type itself is now orphaned. Drop it only if nothing
-- else still uses it, so a surprise second column cannot break
-- this migration.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'kyb_doc_type')
     AND NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE udt_name = 'kyb_doc_type'
     ) THEN
    DROP TYPE kyb_doc_type;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Postgres-backed document storage (ciphertext only)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS document_blobs (
  storage_key TEXT PRIMARY KEY,
  -- AES-256-GCM ciphertext produced by DocumentStore/Vault. The
  -- encryption key lives in the environment, never in this table.
  ciphertext  BYTEA NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- 3. The card number from the Ghana Card step
-- ---------------------------------------------------------------------------

ALTER TABLE merchant_applications
  ADD COLUMN IF NOT EXISTS ghana_card_number TEXT;
