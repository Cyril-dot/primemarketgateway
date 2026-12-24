-- 030: per-merchant payment-confirmation SMS toggle (owner order, 2026-11-11).
--
-- Until now the "Payment confirmed" text to the customer after a
-- successful payment was all-or-nothing: on for every merchant
-- (hardcoded Arkesel key, sender SHINOBI) or off for the whole
-- platform (ARKESEL_SMS=off). This adds one flag per merchant so
-- the merchant — or an admin on their behalf — can turn their own
-- payment-success texts off without touching anyone else's.
--
--   sms_payment_confirmation_enabled = true   → the customer gets
--     the "Payment confirmed. GHS … received by <merchant> via
--     ShinobiPay." text exactly once, as today (DEFAULT).
--   sms_payment_confirmation_enabled = false  → no payment-success
--     text is sent for that merchant's charges. Settlement, the
--     merchant webhook and the ledger are untouched — SMS was
--     already notification-only (settlement first, try/catch).
--
-- Scope is deliberately the payment-confirmation text only.
-- Refund lifecycle texts (request received / sent / rejected) are
-- a separate flow and are NOT gated by this flag.
--
-- Default TRUE (on): before this migration runs, every read of
-- the flag fails soft to on (see makeSettlementSmsHandler), so
-- sending is unchanged until the column exists and someone flips it.

ALTER TABLE merchants
  ADD COLUMN IF NOT EXISTS sms_payment_confirmation_enabled BOOL NOT NULL DEFAULT TRUE;
