-- AkwaPay ledger.
--
-- Double-entry, append-only, integers only. Nothing in this file can be updated
-- or deleted once written — corrections are new reversing entries, which is what
-- makes the history defensible nine months later when a merchant disputes a
-- settlement and you need to show exactly what happened and when.
--
-- The balance invariant is enforced HERE, by a deferred constraint trigger, not
-- in application code. Application-level checks are advisory: they get bypassed
-- by a migration script, an admin console, a psql session at 2am. A database
-- constraint is the only kind that actually holds.

CREATE TYPE account_type AS ENUM ('asset', 'liability', 'revenue', 'expense', 'equity');
CREATE TYPE posting_direction AS ENUM ('debit', 'credit');

-- ---------------------------------------------------------------------------
-- Accounts
-- ---------------------------------------------------------------------------

CREATE TABLE ledger_accounts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- NULL for platform-wide accounts (gateway float, fee revenue).
  -- Set for per-merchant accounts (payable, reserve).
  merchant_id  UUID REFERENCES merchants(id),

  code         TEXT NOT NULL,
  -- Distinguishes gateway_float for nalo from gateway_float for flutterwave.
  -- NOT NULL with an empty-string default rather than nullable, because a
  -- nullable component in a unique index means NULLs never collide and you
  -- silently get duplicate accounts.
  scope        TEXT NOT NULL DEFAULT '',
  type         account_type NOT NULL,
  currency     CHAR(3) NOT NULL DEFAULT 'GHS',
  mode         api_mode NOT NULL,

  -- Some accounts must never go negative. A merchant's payable balance going
  -- below zero means you paid out money they didn't have, which is a real loss
  -- rather than a display bug.
  allow_negative BOOLEAN NOT NULL DEFAULT false,

  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at    TIMESTAMPTZ
);

-- Two partial unique indexes rather than one table-level UNIQUE, because
-- merchant_id is NULL on platform accounts and NULLs never compare equal — a
-- single UNIQUE would let you create the fee_revenue account twice.
CREATE UNIQUE INDEX ledger_accounts_merchant_unique
  ON ledger_accounts (merchant_id, code, scope, currency, mode)
  WHERE merchant_id IS NOT NULL;

CREATE UNIQUE INDEX ledger_accounts_platform_unique
  ON ledger_accounts (code, scope, currency, mode)
  WHERE merchant_id IS NULL;

-- ---------------------------------------------------------------------------
-- Journal entries
-- ---------------------------------------------------------------------------

CREATE TABLE journal_entries (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  -- The idempotency guarantee. Derived from the business event, e.g.
  -- 'collection_succeeded:chg_01HXYZ'. A replayed webhook, a retried job or a
  -- double-clicked admin button all produce the same key and the second insert
  -- is rejected by the database rather than silently doubling someone's balance.
  idempotency_key TEXT NOT NULL UNIQUE,

  description  TEXT NOT NULL,
  -- When the money actually moved, per the provider.
  occurred_at  TIMESTAMPTZ NOT NULL,
  -- When we recorded it. These differ, sometimes by hours, and reconciliation
  -- needs both: occurred_at to match the gateway's statement, created_at to
  -- explain why yesterday's report changed after you ran it.
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Corrections are reversals, never edits.
  reverses     UUID REFERENCES journal_entries(id),
  reversal_reason TEXT,

  mode         api_mode NOT NULL,
  metadata     JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX journal_entries_occurred ON journal_entries (occurred_at);
CREATE INDEX journal_entries_reverses ON journal_entries (reverses) WHERE reverses IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Postings
-- ---------------------------------------------------------------------------

CREATE TABLE postings (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id     UUID NOT NULL REFERENCES journal_entries(id),
  account_id   UUID NOT NULL REFERENCES ledger_accounts(id),
  direction    posting_direction NOT NULL,

  -- Pesewas. Always positive — direction carries the sign. Storing signed
  -- amounts and letting direction be cosmetic is how you end up with a credit
  -- of negative fifty that nobody can explain.
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency     CHAR(3) NOT NULL,

  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX postings_account ON postings (account_id, created_at);
CREATE INDEX postings_entry ON postings (entry_id);

-- ---------------------------------------------------------------------------
-- Append-only enforcement
-- ---------------------------------------------------------------------------

CREATE RULE journal_entries_no_update AS ON UPDATE TO journal_entries DO INSTEAD NOTHING;
CREATE RULE journal_entries_no_delete AS ON DELETE TO journal_entries DO INSTEAD NOTHING;
CREATE RULE postings_no_update AS ON UPDATE TO postings DO INSTEAD NOTHING;
CREATE RULE postings_no_delete AS ON DELETE TO postings DO INSTEAD NOTHING;

-- ---------------------------------------------------------------------------
-- The invariant: every entry balances, per currency
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION assert_entry_balances() RETURNS TRIGGER AS $$
DECLARE
  rec RECORD;
  n_postings INT;
BEGIN
  SELECT count(*) INTO n_postings FROM postings WHERE entry_id = NEW.entry_id;
  IF n_postings < 2 THEN
    RAISE EXCEPTION 'Journal entry % has % posting(s); double-entry requires at least 2',
      NEW.entry_id, n_postings;
  END IF;

  FOR rec IN
    SELECT currency,
           COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'debit'), 0)  AS debits,
           COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'credit'), 0) AS credits
    FROM postings
    WHERE entry_id = NEW.entry_id
    GROUP BY currency
  LOOP
    IF rec.debits <> rec.credits THEN
      RAISE EXCEPTION 'Journal entry % does not balance in %: debits % <> credits %',
        NEW.entry_id, rec.currency, rec.debits, rec.credits;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- DEFERRABLE INITIALLY DEFERRED: the check runs at COMMIT, not per row, so a
-- transaction can insert the debit and the credit in whatever order it likes.
-- A non-deferred trigger would reject every entry at its first posting.
CREATE CONSTRAINT TRIGGER postings_balance_check
  AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_entry_balances();

-- ---------------------------------------------------------------------------
-- Balances
-- ---------------------------------------------------------------------------

-- Maintained incrementally in the same transaction as the posting. Summing
-- postings on read is correct but gets slow; this is the cache, and the
-- reconciliation job re-derives it from postings nightly to prove it hasn't
-- drifted. If it ever has, the postings are the truth and this is wrong.
CREATE TABLE account_balances (
  account_id    UUID PRIMARY KEY REFERENCES ledger_accounts(id),
  balance_minor BIGINT NOT NULL DEFAULT 0,
  currency      CHAR(3) NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  posting_count BIGINT NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION apply_posting_to_balance() RETURNS TRIGGER AS $$
DECLARE
  acct RECORD;
  delta BIGINT;
  new_balance BIGINT;
BEGIN
  SELECT type, allow_negative, currency INTO acct
  FROM ledger_accounts WHERE id = NEW.account_id;

  IF acct.currency <> NEW.currency THEN
    RAISE EXCEPTION 'Posting currency % does not match account currency %',
      NEW.currency, acct.currency;
  END IF;

  -- Assets and expenses increase on debit. Liabilities, revenue and equity
  -- increase on credit. This is the whole of double-entry sign convention.
  IF acct.type IN ('asset', 'expense') THEN
    delta := CASE WHEN NEW.direction = 'debit' THEN NEW.amount_minor ELSE -NEW.amount_minor END;
  ELSE
    delta := CASE WHEN NEW.direction = 'credit' THEN NEW.amount_minor ELSE -NEW.amount_minor END;
  END IF;

  INSERT INTO account_balances (account_id, balance_minor, currency, posting_count)
  VALUES (NEW.account_id, delta, NEW.currency, 1)
  ON CONFLICT (account_id) DO UPDATE
    SET balance_minor = account_balances.balance_minor + delta,
        posting_count = account_balances.posting_count + 1,
        updated_at = now()
  RETURNING balance_minor INTO new_balance;

  IF new_balance < 0 AND NOT acct.allow_negative THEN
    RAISE EXCEPTION 'Account % would go negative (% pesewas). Refusing.',
      NEW.account_id, new_balance;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER postings_apply_balance
  AFTER INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION apply_posting_to_balance();

-- ---------------------------------------------------------------------------
-- Trial balance — must always be zero
-- ---------------------------------------------------------------------------

-- Assets = Liabilities + Equity + Revenue - Expenses, rearranged to sum to zero.
-- Run this in the nightly reconciliation. A non-zero result means something
-- wrote to this database outside the posting path, and everything downstream
-- is suspect until you find it.
CREATE VIEW trial_balance AS
SELECT
  a.mode,
  a.currency,
  SUM(CASE WHEN a.type IN ('asset', 'expense') THEN b.balance_minor ELSE -b.balance_minor END) AS imbalance_minor
FROM account_balances b
JOIN ledger_accounts a ON a.id = b.account_id
GROUP BY a.mode, a.currency;
