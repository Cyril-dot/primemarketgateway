-- Hosted checkout: client secret and persisted next action.
--
-- THE PROBLEM THIS SOLVES
--
-- A checkout page runs in a browser. It has to read one payment intent to
-- know what to show, and it holds no API key, because a page anyone can open
-- cannot hold a secret key.
--
-- So the intent needs its own credential: a value that grants read access to
-- exactly one intent and nothing else. That is the client secret.
--
-- WHY NOT JUST USE THE PUBLIC ID
--
-- Because `pi_01HXYZ` appears in merchant server logs, in webhook payloads, in
-- support emails and in the URL bar. Anything that leaked a public id would
-- then leak the ability to read a customer's payment. The secret is separate,
-- never logged, and never sent to a webhook.
--
-- WRITTEN TO BE RE-RUNNABLE
--
-- Every statement below tolerates having already been applied. Some of these
-- columns may already exist from work done outside the migration runner, and a
-- migration that aborts because a column it wanted is already there is a
-- migration that has to be hand-edited under pressure.

ALTER TABLE payment_intents
  ADD COLUMN IF NOT EXISTS client_secret TEXT;

-- What the customer must do next, as returned by whichever gateway took the
-- charge.
--
-- Persisted rather than recomputed. The gateway is asked once; asking again on
-- every page load would mean a refresh could re-issue a prompt, and a customer
-- who refreshes must not be charged twice.
ALTER TABLE payment_intents
  ADD COLUMN IF NOT EXISTS next_action JSONB;

-- Backfill anything created before the column existed, so no row is left with
-- a NULL credential that would silently match a NULL lookup.
UPDATE payment_intents
SET client_secret = 'cs_' || encode(gen_random_bytes(16), 'hex')
WHERE client_secret IS NULL;

-- Safe to repeat: setting NOT NULL on a column that already has it is a no-op.
ALTER TABLE payment_intents ALTER COLUMN client_secret SET NOT NULL;

-- Unique, because a lookup by secret must resolve to exactly one intent.
-- Without this a collision would silently return the wrong payment.
CREATE UNIQUE INDEX IF NOT EXISTS payment_intents_client_secret
  ON payment_intents (client_secret);

-- Lookups always use (public_id, client_secret) together, never the secret
-- alone: possession of BOTH is the requirement, so someone holding one of the
-- two still has nothing.
CREATE INDEX IF NOT EXISTS payment_intents_checkout_lookup
  ON payment_intents (public_id, client_secret);
