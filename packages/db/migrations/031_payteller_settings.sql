-- 031: Payteller gateway settings + active-gateway toggle widening
-- (owner order, 2026-11-23).
--
-- Payteller joins as a COLLECTIONS-ONLY rail (hosted checkout). Its
-- credentials are set by a super admin from the admin console, NOT
-- from environment variables on the server — so they live in their
-- own single-row table, in the same shape as the MojoPay/AlphaPay
-- super-admin settings pattern:
--
--   merchant_id            TTM-xxxxxxxx, plaintext (an identifier, not a secret)
--   username               plaintext
--   api_key                ENCRYPTED at rest (Vault, AES-256-GCM) — we must
--                          present it on every Payteller call, so hashing
--                          is not an option. Last four kept for display.
--   webhook_secret         ENCRYPTED at rest, same reason: we must verify
--                          HMAC-SHA256 signatures with it.
--   callback_token         ENCRYPTED at rest. The path token in the ingress
--                          webhook URL; generated server-side on first save.
--                          Ingress still reads its tokens from the
--                          environment (PAYTELLER_CALLBACK_TOKEN) — the
--                          admin console shows the URL built from the
--                          stored token, and the operator must put the
--                          SAME token in the ingress env and restart it.
--
-- The settings row is created lazily by the first admin save (no seed
-- row): an absent row means "Payteller not configured", and every
-- reader fails soft to that.
--
-- The active_gateway CHECK widens to include 'payteller', so the
-- toggle in platform_settings can name it. The constraint name is
-- not assumed: migration 027 created it once inline in CREATE TABLE
-- and once via ADD COLUMN, so there may be one or two constraints
-- with PG-generated names. The DO block drops every constraint whose
-- name mentions active_gateway, then a single canonical constraint
-- is added back.
--
-- PAYOUTS: Payteller's public API describes collections only — no
-- payout endpoint exists. Nothing in this migration, or anywhere in
-- the Payteller build, routes a payout to it (see
-- payout-dispatcher.ts resolveProviderKey and main.ts
-- resolveDisbursementProviderKey, which both treat 'payteller' as
-- "not a payout rail").

BEGIN;

CREATE TABLE IF NOT EXISTS payteller_settings (
  id                        BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  merchant_id               TEXT,
  username                  TEXT,
  api_key_encrypted         BYTEA,
  api_key_last_four         TEXT,
  api_key_key_id            TEXT,
  webhook_secret_encrypted  BYTEA,
  webhook_secret_last_four  TEXT,
  webhook_secret_key_id     TEXT,
  callback_token_encrypted  BYTEA,
  callback_token_last_four  TEXT,
  callback_token_key_id     TEXT,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by                UUID
);

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'platform_settings'::regclass
      AND conname LIKE '%active_gateway%'
  LOOP
    EXECUTE 'ALTER TABLE platform_settings DROP CONSTRAINT ' || quote_ident(c.conname);
  END LOOP;
END $$;

ALTER TABLE platform_settings
  ADD CONSTRAINT platform_settings_active_gateway_check
  CHECK (active_gateway IN ('blupay', 'mojopay', 'payteller'));

COMMIT;
