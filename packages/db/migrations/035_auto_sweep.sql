-- 035: Auto-sweep — platform money out of the gateway (owner order 2026-11-27).
--
-- The Yebeck float is platform money (collections land there before
-- settlement moves them on), and the owner does not trust the gateway
-- to hold it: whenever the available balance reaches the threshold
-- (default GH₵5,000), the worker sweeps the FULL available balance to
-- an admin-set wallet. No commission, no customer fee — it is the
-- platform's own money moving to the admin.
--
-- sweep_wallets: one wallet per admin (UNIQUE admin_user_id). The
-- sweep rotates over the configured wallets in the order they were
-- set: first sweep → first wallet, next sweep → next wallet, then
-- back to the first. A wallet is a setting — an admin can change or
-- remove their own — so only the LOG is append-only.
--
-- sweep_logs: every sweep, newest first in the admin log tab. A sweep
-- that needs several Yebeck disbursements (GH₵10,000 cap per call)
-- writes one row per disbursement, all to the same wallet. Rows are
-- NEVER deleted. Status 'sending' marks a disbursement in flight so
-- a second settlement event cannot double-sweep the same crossing;
-- it resolves to 'sent' (with the Yebeck reference) or 'failed'
-- (with Yebeck's reason). A failed sweep is NOT blindly retried —
-- the next settlement event re-evaluates the balance.
--
-- platform_settings.sweep_threshold_minor: the trigger, minor units,
-- default GH₵5,000, changeable in the admin panel.

CREATE TABLE IF NOT EXISTS sweep_wallets (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id     UUID NOT NULL REFERENCES admin_users(id),
  admin_name        TEXT NOT NULL,               -- snapshot at set time
  destination_kind  TEXT NOT NULL CHECK (destination_kind IN ('mobile_money', 'bank')),
  account_number    TEXT NOT NULL,               -- MoMo number or bank account number
  network           TEXT,                        -- MTN | TELECEL | AIRTELTIGO (MoMo only)
  bank_code         TEXT,                        -- bank destination only
  account_name      TEXT NOT NULL,               -- verified name where the lookup ran
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (admin_user_id)
);

CREATE TABLE IF NOT EXISTS sweep_logs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  amount_minor        BIGINT NOT NULL CHECK (amount_minor > 0),
  admin_user_id       UUID REFERENCES admin_users(id),
  admin_name          TEXT NOT NULL,             -- snapshot: who the money went to
  destination_kind    TEXT NOT NULL,
  destination_account TEXT NOT NULL,             -- snapshot: the wallet it went to
  destination_network TEXT,
  destination_bank_code TEXT,
  yebeck_reference   TEXT,                      -- MVN-… once Yebeck accepts
  status              TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  failure_reason      TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sweep_logs_created_at_idx ON sweep_logs (created_at DESC);

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS sweep_threshold_minor BIGINT NOT NULL DEFAULT 500000 CHECK (sweep_threshold_minor >= 0);
