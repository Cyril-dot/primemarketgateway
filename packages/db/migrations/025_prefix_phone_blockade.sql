-- 025: prefix-keyed phone blockade (owner decision, 2026-10-16).
--
-- Migration 021 keyed the blockade by the FULL canonical number, so
-- a fraudster dodges it by rotating the ending digits of the number.
-- The guard now keys every row by the number's first 6 digits in
-- local 0… form — in the canonical 233… key that is the first 8
-- characters (233536600886 → 23353660, i.e. local 053660). Any number
-- sharing that prefix shares the blockade: same streak, same offence
-- count, same block.
--
-- This migration folds existing full-number rows into their prefix
-- rows, merging duplicates conservatively (highest streak, highest
-- offence count, latest block end wins). Deploying the code before
-- running it is safe: lookups simply miss the old full-number rows
-- and new rows are written under prefix keys, so payments are never
-- affected — the fold only preserves the old rows' history.

BEGIN;

WITH agg AS (
  SELECT CASE
           WHEN LENGTH(phone) <= 8 THEN phone
           WHEN phone LIKE '233%' AND LENGTH(phone) = 12 THEN LEFT(phone, 8)
           ELSE LEFT(phone, 6)
         END AS prefix,
         MAX(consecutive_failures) AS consecutive_failures,
         MAX(offences) AS offences,
         MAX(blocked_until) AS blocked_until,
         MAX(updated_at) AS updated_at
  FROM phone_initiation_guards
  GROUP BY 1
),
del AS (
  DELETE FROM phone_initiation_guards RETURNING 1
)
INSERT INTO phone_initiation_guards (phone, consecutive_failures, offences, blocked_until, updated_at)
SELECT a.prefix, a.consecutive_failures, a.offences, a.blocked_until, a.updated_at
FROM agg a CROSS JOIN (SELECT COUNT(*) AS n FROM del) d;

COMMIT;
