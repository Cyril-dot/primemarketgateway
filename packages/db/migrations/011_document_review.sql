-- Manual identity review: stored documents, access logging, retention.
--
-- ---------------------------------------------------------------------------
-- WHY THIS MIGRATION IS DIFFERENT FROM THE OTHERS
-- ---------------------------------------------------------------------------
--
-- Every other table here holds business data. This one holds photographs of
-- people's faces and their national ID cards, which under the Data Protection
-- Act, 2012 (Act 843) is SENSITIVE personal data.
--
-- The automated path deliberately stored none of it: frames went to a
-- verification vendor and were never written down. Manual review cannot work
-- that way, because a human has to look at both images side by side.
--
-- So if we must hold them, three things follow, and they are built in here
-- rather than left as policy nobody implements:
--
--   1. ENCRYPTED AT REST. The bytes on disk are AES-256-GCM ciphertext under a
--      key held outside the database. A stolen backup yields nothing.
--   2. EVERY VIEW LOGGED. Who opened whose ID, when, and from where. Without
--      this you cannot answer "did a staff member browse customer IDs", which
--      is the question that gets asked after an incident.
--   3. A DELETION DEADLINE. Set when the decision is made. Data kept "just in
--      case" is data you will one day have to explain.

-- ---------------------------------------------------------------------------
-- Documents
-- ---------------------------------------------------------------------------

ALTER TABLE kyb_documents
  -- Where the ciphertext lives. Opaque and random, so the path itself leaks
  -- nothing about whose document it is.
  ADD COLUMN IF NOT EXISTS storage_backend TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN encryption_key_id TEXT,
  ADD COLUMN sha256 TEXT,

  -- Set when the application is decided. A nightly job removes the bytes and
  -- keeps the row, so the audit trail survives the deletion.
  ADD COLUMN delete_after TIMESTAMPTZ,
  ADD COLUMN deleted_at TIMESTAMPTZ,

  -- 'selfie' documents are captured live in the browser rather than uploaded,
  -- which is a meaningful distinction: an uploaded selfie is just a photo
  -- someone had, and proves considerably less.
  ADD COLUMN captured_live BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX kyb_documents_purge ON kyb_documents (delete_after)
  WHERE delete_after IS NOT NULL AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Access log
-- ---------------------------------------------------------------------------

-- One row per view. Append-only, because a log an insider can edit is not a
-- log.
--
-- Deliberately records the reason. "I was reviewing application app_x" is
-- checkable against the application's state; a view with no matching open
-- application is exactly the thing worth noticing.
CREATE TABLE document_access_log (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    UUID NOT NULL REFERENCES kyb_documents(id) ON DELETE CASCADE,
  admin_user_id  UUID NOT NULL REFERENCES admin_users(id),
  application_id UUID REFERENCES merchant_applications(id),

  reason         TEXT NOT NULL DEFAULT 'application_review',
  ip             INET,
  user_agent     TEXT,
  viewed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX document_access_by_admin ON document_access_log (admin_user_id, viewed_at DESC);
CREATE INDEX document_access_by_document ON document_access_log (document_id, viewed_at DESC);

CREATE TRIGGER document_access_log_append_only
  BEFORE UPDATE OR DELETE ON document_access_log
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ---------------------------------------------------------------------------
-- Manual identity decisions
-- ---------------------------------------------------------------------------

-- The automated table records what a vendor concluded. This records what a
-- PERSON concluded, and the two are not interchangeable: one is a confidence
-- score, the other is someone's judgement with their name against it.
ALTER TABLE identity_verifications
  ADD COLUMN reviewed_by UUID REFERENCES admin_users(id),
  ADD COLUMN reviewed_at TIMESTAMPTZ,
  ADD COLUMN reviewer_note TEXT,

  -- What the reviewer actually checked. Separate booleans rather than one
  -- "approved", because a rejection needs to say WHICH check failed for the
  -- applicant to have any chance of fixing it.
  ADD COLUMN face_matches_card BOOLEAN,
  ADD COLUMN card_appears_genuine BOOLEAN,
  ADD COLUMN details_match_application BOOLEAN;

-- 'manual' joins 'smile_id' as a provider. Nothing to enumerate; the column is
-- already TEXT.

-- Retention default: 90 days after a decision, unless a longer statutory
-- period applies. Applied at decision time by the application, not here, so it
-- is visible in code rather than hidden in a schema default.
