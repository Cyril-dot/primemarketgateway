-- Make the webhook URL constraint mode-aware.
--
-- WHAT WENT WRONG
--
-- The rule "webhook URLs must be HTTPS" ended up written in three places:
--
--   1. the API route handler
--   2. WebhookRepo.createEndpoint
--   3. this CHECK constraint, added in 001
--
-- When test-mode loopback was allowed, (1) was relaxed and (2) was not, so the
-- route accepted a URL the repository rejected. That was fixed by extracting a
-- shared checkWebhookUrl() — and then (3) rejected it anyway, from the database,
-- with an error message that mentioned none of the reasoning.
--
-- Three copies of one rule is two too many. The constraint stays, because a
-- database backstop is genuinely worth having: it holds against an admin
-- console, a migration script, a psql session at 2am. But it now expresses the
-- SAME rule as the application, rather than a stricter one nobody remembered.
--
-- The application check gives a good error message; this one guarantees the
-- invariant. Both should say the same thing, and now they do.

ALTER TABLE webhook_endpoints DROP CONSTRAINT IF EXISTS https_only;

ALTER TABLE webhook_endpoints
  ADD CONSTRAINT https_or_test_loopback CHECK (
    url LIKE 'https://%'
    OR (
      -- Loopback only, and only in test mode. A developer cannot reasonably be
      -- asked to obtain a certificate before receiving their first test
      -- webhook. Anchored so http://localhost.evil.com does not match.
      mode = 'test'
      AND url ~ '^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$)'
    )
  );
