-- 027: active-gateway toggle + provider fee capture (owner order, 2026-10-19).
--
-- MojoPay joins BluPay as a full second rail. Which gateway carries
-- NEW traffic is a platform decision the owner flips from the admin
-- console, so it lives on the platform_settings singleton beside the
-- payments/withdrawals switches:
--
--   active_gateway  'blupay' (default — today's behaviour) | 'mojopay'
--
-- Routing rule (charge creation + payout dispatch): a merchant pin
-- wins, else the active gateway when that provider is registered,
-- else the configured default. In-flight work is NEVER rerouted by a
-- flip: charges and payouts resolve through the provider recorded on
-- their own rows.
--
-- The two fee columns make provider send/settle costs visible per row
-- instead of being absorbed invisibly:
--
--   charges.provider_fee_minor   what the provider deducted from the
--     charge amount before settling to us (MojoPay: amount −
--     merchant_settlement_amount from the collection response; 0 when
--     the customer bears the fee on top). NULL for BluPay charges —
--     BluPay states no settlement at initiation, and admin gross
--     reporting keeps using its exact per-charge 2% formula for them.
--
--   payouts.provider_fee_minor   the provider send fee charged ON TOP
--     of a payout, debited from the funding account alongside it. On
--     the MojoPay rail this is the move-fee pass-through
--     (MOJOPAY_MOVE_FEE_BPS, default 100 = 1% of the sent amount,
--     mirroring how BluPay's wallet bills its sends amount + 1%).
--     NULL = none charged (yet).

BEGIN;

-- Idempotent table creation mirrors migration 017: on any database
-- where platform_settings somehow does not exist yet, create it with
-- today's full column set so this migration is self-sufficient.
CREATE TABLE IF NOT EXISTS platform_settings (
  id                 BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  payments_enabled   BOOLEAN NOT NULL DEFAULT TRUE,
  withdrawals_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  gateway_message    TEXT,
  active_gateway     TEXT NOT NULL DEFAULT 'blupay'
                     CHECK (active_gateway IN ('blupay', 'mojopay')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by         UUID
);

INSERT INTO platform_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS active_gateway TEXT NOT NULL DEFAULT 'blupay'
  CHECK (active_gateway IN ('blupay', 'mojopay'));

ALTER TABLE charges
  ADD COLUMN IF NOT EXISTS provider_fee_minor BIGINT;

ALTER TABLE payouts
  ADD COLUMN IF NOT EXISTS provider_fee_minor BIGINT;

COMMIT;
