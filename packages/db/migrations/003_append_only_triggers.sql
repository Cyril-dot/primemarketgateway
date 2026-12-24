-- Replace the append-only RULES with TRIGGERS.
--
-- WHY THIS MIGRATION EXISTS
--
-- 002 enforced append-only with `ON UPDATE/DELETE DO INSTEAD NOTHING` rules.
-- That works, but Postgres refuses `INSERT ... ON CONFLICT` on any table that
-- carries an INSERT or UPDATE rule:
--
--   ERROR: INSERT with ON CONFLICT clause cannot be used with table that has
--          INSERT or UPDATE rules
--
-- The ledger's entire idempotency guarantee is
-- `ON CONFLICT (idempotency_key) DO NOTHING` on journal_entries. So the
-- append-only enforcement silently disabled the replay protection it was
-- sitting next to. Nothing failed at migration time; it failed on the first
-- real write.
--
-- Triggers have no such restriction, and they are the better choice anyway:
--
--   RULE    UPDATE affects 0 rows, reports success, does nothing.
--   TRIGGER UPDATE raises an exception naming the table and the operation.
--
-- Silently discarding a write to a financial ledger is the worse failure mode.
-- Someone running a "quick fix" UPDATE in psql should be told no, loudly, not
-- left believing it worked.
--
-- FOR EACH ROW rather than FOR EACH STATEMENT: a statement matching zero rows
-- is harmless and should not error.

DROP RULE IF EXISTS journal_entries_no_update ON journal_entries;
DROP RULE IF EXISTS journal_entries_no_delete ON journal_entries;
DROP RULE IF EXISTS postings_no_update ON postings;
DROP RULE IF EXISTS postings_no_delete ON postings;
DROP RULE IF EXISTS audit_log_no_update ON audit_log;
DROP RULE IF EXISTS audit_log_no_delete ON audit_log;

CREATE OR REPLACE FUNCTION reject_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION
    '% is append-only; % is not permitted. Correct a mistake with a reversing entry, never by editing history.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER journal_entries_append_only
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TRIGGER postings_append_only
  BEFORE UPDATE OR DELETE ON postings
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();
