-- Payment links (2026-10-08).
--
-- A payment link is a merchant-owned, shareable page that collects
-- mobile-money payments without any integration work: the merchant
-- creates a link in the dashboard, shares the URL (or its QR code),
-- and the customer pays on a public page. Paying a link creates an
-- ordinary payment intent through the same execution path as
-- POST /v1/payment_intents — same idempotency, same surcharge rules,
-- same provider, same settlement. Link payments carry the reference
-- prefix 'plink_<slug>_' (the durable tag reporting can group by),
-- and the provider call carries source='payment_link' metadata.
--
-- amount_minor NULL means the customer enters the amount on the pay
-- page (the "scan and pay any amount" case, which is also what the
-- merchant QR code points at). A non-NULL amount is fixed: the pay
-- page shows it and the pay endpoint refuses any other amount.
--
-- Links are never hard-deleted from the dashboard. Deactivation
-- (is_active = false) is the delete: a URL already printed on a
-- poster or encoded in a QR code must fail politely, not vanish
-- from the merchant's own list while support figures out which
-- link a customer is holding.

CREATE TABLE payment_links (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id  UUID NOT NULL REFERENCES merchants(id),
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  description  TEXT,
  amount_minor BIGINT CHECK (amount_minor IS NULL OR amount_minor > 0),
  currency     TEXT NOT NULL DEFAULT 'GHS',
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payment_links_merchant_idx ON payment_links (merchant_id, created_at DESC);

COMMENT ON TABLE payment_links IS
  'Merchant shareable payment pages. Paying one creates a normal payment intent (metadata source=payment_link). amount_minor NULL = customer-entered amount.';
COMMENT ON COLUMN payment_links.slug IS
  'Public URL segment: /pay/<slug>. Unguessable suffix appended at creation; the slug alone is the capability, like the checkout client_secret model.';
