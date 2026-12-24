-- 023: the per-merchant payout account (owner decision, 2026-10-14).
--
-- Withdrawals are replaced by a two-account flow the merchant drives
-- themselves:
--
--   1. MOVE      — the merchant moves money from their main balance
--                  (merchant_payable) into a new per-merchant ledger
--                  account, merchant_payout. The withdrawal commission
--                  (7% default, per-merchant override final) is taken
--                  AT THE MOVE, into fee_revenue.
--   2. DISBURSE  — from the payout account the merchant sends money
--                  straight to their MoMo. The disbursement is a
--                  payouts row with source = 'payout_account', created
--                  already 'approved' (no admin approval queue — BluPay
--                  pays out instantly, so the old withdrawal rules,
--                  including the T+1 maturity wait, do not apply), and
--                  the dispatcher debits merchant_payout, not
--                  merchant_payable, when it sends.
--
-- A failed disbursement reverses back into merchant_payout, so the
-- money is never lost — it sits in the payout account for a retry.
--
-- payout_moves is the read model for step 1 (the ledger entry is the
-- money truth; this row is what the dashboard lists).

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_source_check;
ALTER TABLE payouts
  ADD CONSTRAINT payouts_source_check
  CHECK (source IN ('merchant_requested', 'auto_withdrawal', 'payout_account'));

CREATE TABLE IF NOT EXISTS payout_moves (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_id        TEXT NOT NULL UNIQUE,
  merchant_id      UUID NOT NULL REFERENCES merchants(id),
  mode             api_mode NOT NULL,
  currency         TEXT NOT NULL DEFAULT 'GHS',
  amount_minor     BIGINT NOT NULL CHECK (amount_minor > 0),
  commission_minor BIGINT NOT NULL CHECK (commission_minor >= 0),
  net_minor        BIGINT NOT NULL CHECK (net_minor > 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payout_moves_merchant_created_idx
  ON payout_moves (merchant_id, created_at DESC);
