-- Next-day payouts + admin authorization (owner order, 2026-12-26).
--
-- "here payout is the next day and admins is the one to authorize
-- and authorize payment"
--
-- 1. Money collected on day D (Africa/Accra) is payout-eligible
--    from day D+1. Each payout row stamps eligible_at; the
--    dispatcher and the admin authorize endpoint both refuse
--    before it.
-- 2. Every payout needs an admin authorization before the
--    Paystack transfer sends. New payouts are created in the
--    stored 'requested' status (presented as
--    'awaiting_authorization'); only an admin authorize flips
--    them to 'approved', which is the only status the dispatcher
--    sends. Authorize/reject record who + when here and in
--    audit_log / payout_approvals.

ALTER TABLE payouts ADD COLUMN IF NOT EXISTS eligible_at TIMESTAMPTZ;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS authorized_by UUID REFERENCES admin_users(id);
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS authorized_at TIMESTAMPTZ;
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS rejected_by UUID REFERENCES admin_users(id);
ALTER TABLE payouts ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;

-- Existing open rows: eligibility is the Accra day after the
-- request day (Accra = UTC+0, so date_trunc on the UTC instant
-- is the Accra calendar day). Rows already paid/failed/rejected
-- keep NULL — history is not rewritten.
UPDATE payouts
SET eligible_at = date_trunc('day', requested_at AT TIME ZONE 'UTC') + interval '1 day'
WHERE eligible_at IS NULL
  AND status IN ('requested', 'pending_approval', 'approved');

-- Approved-but-never-sent rows were created under the old
-- instant rule with no admin authorization. Under the new rule
-- they wait for an admin like everything else. A row carrying a
-- provider_ref was already accepted by the gateway — it is in
-- flight, not waiting, and is left exactly as it is.
UPDATE payouts
SET status = 'requested'
WHERE status = 'approved'
  AND provider_ref IS NULL;

-- Legacy owner-code rows (awaiting_code) also wait for admin
-- authorization under the new rule; the ops loop no longer
-- creates or completes new payouts.
UPDATE payouts
SET status = 'requested'
WHERE status = 'awaiting_code'
  AND provider_ref IS NULL;
