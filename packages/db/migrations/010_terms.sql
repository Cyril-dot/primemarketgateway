-- Terms acceptance.
--
-- Recorded as an EVENT with a version, a timestamp and an IP, not as a
-- boolean on the merchant row.
--
-- A boolean answers "did they agree", which is the easy question. The
-- one that actually gets asked, usually by a lawyer, is "which version
-- did they agree to, and when". Terms change; a flag cannot tell you
-- whether someone accepted the version that contains the clause now in
-- dispute.

CREATE TABLE terms_acceptances (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES merchant_users(id) ON DELETE CASCADE,
  application_id UUID REFERENCES merchant_applications(id) ON DELETE SET NULL,
  merchant_id    UUID REFERENCES merchants(id) ON DELETE SET NULL,

  -- Which document, and which revision of it.
  document       TEXT NOT NULL,          -- 'merchant_terms' | 'privacy_notice' | 'acceptable_use'
  version        TEXT NOT NULL,          -- '2026-08-01'

  -- Evidence, in case the acceptance is ever disputed.
  accepted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip             INET,
  user_agent     TEXT,

  UNIQUE (user_id, document, version)
);

CREATE INDEX terms_acceptances_user ON terms_acceptances (user_id);

-- Acceptance is evidence. It cannot be edited or deleted, for the same
-- reason ledger entries cannot.
CREATE TRIGGER terms_acceptances_append_only
  BEFORE UPDATE OR DELETE ON terms_acceptances
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
