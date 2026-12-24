-- 033: Yebeck gateway settings (owner order, 2026-11-27).
--
-- Yebeck replaces Payteller as the Ghana gateway. Its credentials
-- are set by a super admin from the admin console, NOT from
-- environment variables on the server — so they live in their own
-- single-row table, in the same shape as the old payteller_settings
-- (migration 031, whose table is kept for history but no longer read):
--
--   api_key          ENCRYPTED at rest (Vault, AES-256-GCM) — we must
--                    present it on every Yebeck call, so hashing is
--                    not an option. Last four kept for display.
--   callback_token   ENCRYPTED at rest. The path token in the ingress
--                    webhook URL; generated server-side on first save
--                    (or adopted from YEBECK_CALLBACK_TOKEN when the
--                    operator already set it in the environment).
--
-- Yebeck has ONE secret (the API key) — no merchant id, username or
-- webhook secret columns. Yebeck documents NO webhook signature
-- scheme, so there is nothing to verify a callback against: callbacks
-- are doorbells only and settlement always comes from a status
-- re-query (see packages/providers/yebeck/v1/index.ts).
--
-- The settings row is created lazily by the first admin save (no seed
-- row): an absent row means "Yebeck not configured", and every
-- reader fails soft to that.

BEGIN;

CREATE TABLE IF NOT EXISTS yebeck_settings (
  id                        BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  api_key_encrypted         BYTEA,
  api_key_last_four         TEXT,
  api_key_key_id            TEXT,
  callback_token_encrypted  BYTEA,
  callback_token_last_four  TEXT,
  callback_token_key_id     TEXT,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by                UUID
);

COMMIT;
