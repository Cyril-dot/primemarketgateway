-- Automated withdrawal.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS ADDS
-- ---------------------------------------------------------------------------
--
-- Today a merchant withdraws by asking (POST /v1/me/payouts in
-- packages/api/src/me.ts), and above a threshold two admins approve it
-- (migration 008). That flow is untouched.
--
-- This migration adds a SECOND path, opt-in per merchant: the moment a
-- collection succeeds, its net proceeds are queued for withdrawal
-- automatically — no merchant click, no admin approval — but the money does
-- not actually leave until the next nightly cutoff. "Queued immediately,
-- paid out after 10pm" is one row inserted early (`scheduled_for` in the
-- future) and one dispatcher that only picks it up once that time has
-- passed. See packages/worker/src/payout-dispatcher.ts for the dispatcher
-- and packages/db/src/payout-repo.ts for the queries below.
--
-- ---------------------------------------------------------------------------
-- WHY THIS IS SAFE TO BYPASS DUAL CONTROL FOR
-- ---------------------------------------------------------------------------
--
-- Migration 008's dual-control approval exists to stop one compromised or
-- dishonest admin from redirecting a HUMAN-INITIATED payout to an account
-- they chose. An auto-withdrawal payout is never destination-editable by a
-- request: it always goes to the merchant's own PRIMARY, VERIFIED settlement
-- account, resolved server-side at dispatch time, never from request input.
-- Removing the second-admin step here removes a control against a threat
-- that does not apply to this path, not the control itself.
--
-- What this migration does NOT remove: the merchant-level opt-in
-- (`auto_withdraw_enabled`, defaulted OFF), the per-payout amount cap
-- (`auto_withdraw_max_minor`), and the append-only audit trail every payout
-- already has via `payouts_status_transition` (migration 008). A merchant
-- who never turns this on is entirely unaffected.

ALTER TABLE merchants
  ADD COLUMN auto_withdraw_enabled BOOLEAN NOT NULL DEFAULT false,
  -- A charge that nets less than this is left to accumulate rather than
  -- generating a payout of a few pesewas. 0 = queue everything.
  ADD COLUMN auto_withdraw_min_minor BIGINT NOT NULL DEFAULT 0 CHECK (auto_withdraw_min_minor >= 0),
  -- Safety ceiling per auto-queued payout. NULL = no extra ceiling beyond
  -- whatever the merchant's normal per-transaction limits already impose.
  -- A single runaway charge (fat-fingered amount, a bug upstream) should
  -- not be able to auto-drain an account with no human ever looking at it.
  ADD COLUMN auto_withdraw_max_minor BIGINT CHECK (auto_withdraw_max_minor IS NULL OR auto_withdraw_max_minor > 0),
  -- Which registered adapter actually sends the money. NULL defers to
  -- AUTO_WITHDRAWAL_PROVIDER_KEY in the environment (see .env.example),
  -- which is what most merchants should use; this column exists for the
  -- rare merchant who needs a different payout rail than the platform
  -- default.
  ADD COLUMN auto_withdraw_provider_key TEXT;

ALTER TABLE payouts
  -- Distinguishes a merchant clicking "withdraw" from the system queuing one
  -- automatically. Only cosmetic for money-movement purposes — both paths
  -- share the exact same status machine and dispatcher — but essential for
  -- support and for the dashboard to explain why a payout exists that nobody
  -- remembers requesting.
  ADD COLUMN source TEXT NOT NULL DEFAULT 'merchant_requested'
    CHECK (source IN ('merchant_requested', 'auto_withdrawal')),
  -- The charge whose proceeds this payout represents. Only set for
  -- source = 'auto_withdrawal'. The partial unique index below is the
  -- idempotency guard: the same charge can never queue two payouts, even if
  -- the succeeded-collection hook runs twice (poller and callback worker
  -- both resolving the same charge is a normal race, not a bug).
  ADD COLUMN charge_id UUID REFERENCES charges(id),
  -- NULL = eligible for dispatch as soon as it reaches 'approved' (this is
  -- the existing merchant-requested behaviour, now made explicit rather than
  -- silently going nowhere — see the note on the dispatcher below). A
  -- non-null value holds it until that instant, which is how "immediately
  -- queued, paid out after 10pm" is implemented: queued now, scheduled for
  -- the next cutoff.
  ADD COLUMN scheduled_for TIMESTAMPTZ,
  -- How many times the dispatcher has tried to send this to a gateway.
  -- Mirrors charges.poll_attempts (migration 005) for the same reason: a
  -- payout that keeps failing needs to back off and eventually escalate,
  -- not be hammered every sweep forever.
  ADD COLUMN dispatch_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN last_dispatched_at TIMESTAMPTZ;

-- One payout per charge. Without this, the same succeeded collection could
-- be queued twice by an unlucky race between the status poller and the
-- callback worker both resolving it around the same moment, and the
-- merchant would be paid out twice for one sale.
CREATE UNIQUE INDEX payouts_one_per_charge ON payouts (charge_id) WHERE charge_id IS NOT NULL;

-- The dispatcher's query, indexed. 'approved' is the only status the
-- dispatcher acts on; everything before that is still someone's decision to
-- make, and everything after is already in flight or done.
--
-- NOTE — this index and the dispatcher it supports also close a gap that
-- predates this migration: previously nothing in this codebase ever called
-- provider.initiatePayout() for a payout that reached 'approved' (grep it —
-- true as of the migration before this one). Manual, admin-approved payouts
-- now dispatch through the exact same path as automated ones, distinguished
-- only by `scheduled_for` being NULL (dispatch now) vs a future cutoff
-- (dispatch at 10pm). If manual payouts were being sent by some out-of-band
-- process until now, coordinate before deploying this, or the same payout
-- can be sent twice from two different places.
CREATE INDEX payouts_due_for_dispatch ON payouts (scheduled_for, requested_at)
  WHERE status = 'approved';

COMMENT ON COLUMN payouts.scheduled_for IS
  'NULL = dispatch as soon as approved. A future timestamp holds dispatch until then — used by auto-withdrawal to batch at the nightly cutoff (AUTO_WITHDRAWAL_CUTOFF_HOUR_UTC).';
COMMENT ON COLUMN merchants.auto_withdraw_enabled IS
  'Opt-in, default off. When true, successful collections are queued for withdrawal to the primary settlement account automatically instead of waiting for a manual request. See packages/worker/src/payout-dispatcher.ts.';
