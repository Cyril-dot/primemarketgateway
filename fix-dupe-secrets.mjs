// One-off fix: some payment_intents rows share a client_secret, which
// blocks migration 013_checkout.sql from creating the unique index.
//
// Run from the project root (same place you run `npm run migrate`):
//
//   node fix-dupe-secrets.mjs
//
// Uses the same DIRECT_DATABASE_URL / DATABASE_URL your migration already
// connects with successfully, so no separate credentials needed.

import { Pool } from '@neondatabase/serverless';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Minimal .env loader (same idea as packages/db/src/env.ts) so this
// standalone script picks up the same values without importing the built package.
function loadEnvFile() {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnvFile();

let url = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL (check your .env) before running this.');
  process.exit(1);
}
// Same derivation as packages/db/src/env.ts directUrl(): strip "-pooler" from
// the host unless DIRECT_DATABASE_URL was given explicitly. Migrations must
// not go through PgBouncer.
if (!process.env.DIRECT_DATABASE_URL && url.includes('-pooler')) {
  url = url.replace('-pooler', '');
}

const pool = new Pool({ connectionString: url });
const client = await pool.connect();

try {
  console.log('Checking for duplicate client_secret values...\n');

  const { rows: dupeGroups } = await client.query(`
    SELECT client_secret, count(*) AS n
    FROM payment_intents
    WHERE client_secret IS NOT NULL
    GROUP BY client_secret
    HAVING count(*) > 1
  `);

  if (dupeGroups.length === 0) {
    console.log('No duplicates found. If the migration still fails, the issue is something else — paste the new error.');
  } else {
    console.log(`Found ${dupeGroups.length} duplicated client_secret value(s):`);
    for (const row of dupeGroups) {
      console.log(`  ${row.client_secret}  (${row.n} rows)`);
    }

    console.log('\nRegenerating secrets for all but the oldest row in each group...');

    const { rows: fixed } = await client.query(`
      WITH dupes AS (
        SELECT id,
               row_number() OVER (PARTITION BY client_secret ORDER BY created_at) AS rn
        FROM payment_intents
        WHERE client_secret IS NOT NULL
      )
      UPDATE payment_intents pi
      SET client_secret = 'cs_' || encode(gen_random_bytes(16), 'hex')
      FROM dupes
      WHERE pi.id = dupes.id AND dupes.rn > 1
      RETURNING pi.id
    `);

    console.log(`Regenerated ${fixed.length} row(s). Duplicates cleared.`);
  }

  console.log('\nAlso checking for NULL client_secret values (013_checkout.sql backfills these, but confirming first)...');
  const { rows: nullRows } = await client.query(`
    SELECT count(*) AS n FROM payment_intents WHERE client_secret IS NULL
  `);
  console.log(`  ${nullRows[0].n} row(s) with NULL client_secret (these get backfilled automatically by the migration).`);

  console.log('\nDone. Now re-run:  npm run migrate');
} finally {
  client.release();
  await pool.end();
}
