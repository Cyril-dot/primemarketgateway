/**
 * Migration runner.
 *
 * Uses the DIRECT connection, not the pooled one. Migrations issue DDL and
 * session-scoped statements, and PgBouncer's transaction mode drops session
 * state between transactions — so a migration that half-works through the
 * pooler is a genuinely confusing failure. Direct connection, always.
 *
 * Neon branching note: a branch is a copy-on-write snapshot taken at creation
 * time. Creating a branch BEFORE running a migration gives you a branch on the
 * old schema, and migrations must then be applied to each branch separately.
 * There is no propagation. If a preview environment is mysteriously missing a
 * column, this is why.
 *
 *   npm run migrate
 *   npm run migrate -- --dry-run
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Pool } from '@neondatabase/serverless';
import { directUrl as resolveDirectUrl, describeConnection } from './env.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/**
 * Fixed advisory-lock key for the migration runner.
 *
 * 0x414B5741 is 'AKWA' in ASCII — distinctive enough that nothing else
 * using advisory locks on this database will collide with it. The value
 * only has to be identical in every process that runs migrate(): two
 * concurrent boots (or a boot racing a manual `npm run migrate`) then
 * serialise on this lock instead of applying the same migration twice.
 * Session-scoped, so it releases automatically if the process dies;
 * we also release it explicitly in the finally below.
 */
const MIGRATION_LOCK_KEY = 0x414b5741;

const BOOTSTRAP = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename    TEXT PRIMARY KEY,
  checksum    TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export async function migrate(opts: { directUrl: string; dryRun?: boolean } = { directUrl: '' }): Promise<void> {
  const url = opts.directUrl || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('Set DIRECT_DATABASE_URL (the Neon connection string WITHOUT "-pooler").');

  if (url.includes('-pooler')) {
    throw new Error(
      'Refusing to migrate through the pooled endpoint. PgBouncer runs in transaction mode and drops session state between transactions, which breaks DDL in ways that are hard to diagnose. Use the direct connection string.',
    );
  }

  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  let lockHeld = false;

  try {
    // Serialise concurrent runners: a deploy that boots two processes at
    // once (or a boot racing a manual `npm run migrate`) must not apply
    // the same migration twice. pg_advisory_lock blocks until the holder
    // releases, so the second runner simply waits its turn, then sees
    // the migration already recorded and skips it. Session-scoped on
    // this same client — the same session semantics the per-migration
    // BEGIN/COMMIT below already relies on.
    console.log('  lock  waiting for the migration lock…');
    await client.query('SELECT pg_advisory_lock($1::bigint)', [String(MIGRATION_LOCK_KEY)]);
    lockHeld = true;

    await client.query(BOOTSTRAP);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const { rows: applied } = await client.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations',
    );
    const appliedMap = new Map(applied.map((r) => [r.filename, r.checksum]));

    for (const file of files) {
      const sqlText = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      const checksum = createHash('sha256').update(sqlText).digest('hex').slice(0, 16);
      const previous = appliedMap.get(file);

      if (previous) {
        // An edited migration means your database and your repo disagree about
        // history. Failing loudly is the only safe response — silently skipping
        // it lets the drift compound until nobody can reproduce production.
        if (previous !== checksum) {
          throw new Error(
            `Migration ${file} has changed since it was applied (${previous} → ${checksum}). Never edit an applied migration; add a new one.`,
          );
        }
        console.log(`  skip  ${file}`);
        continue;
      }

      if (opts.dryRun) {
        console.log(`  would apply  ${file}`);
        continue;
      }

      console.log(`  apply ${file}`);
      // Each migration in its own transaction, so a failure leaves the earlier
      // ones applied and recorded rather than rolling back an hour of work.
      await client.query('BEGIN');
      try {
        await client.query(sqlText);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }

    console.log('Migrations up to date.');
  } finally {
    if (lockHeld) {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [String(MIGRATION_LOCK_KEY)]);
      } catch {
        // Connection already gone — the lock dies with the session anyway.
      }
    }
    client.release();
    await pool.end();
  }
}

/**
 * "Am I being run directly?"
 *
 * Do NOT write this as `import.meta.url === \`file://${process.argv[1]}\``.
 * That string-concatenation happens to work on Linux and silently fails on
 * Windows, where argv[1] is `C:\Users\...\migrate.js` (backslashes, drive
 * letter) while import.meta.url is `file:///C:/Users/.../migrate.js`. The
 * comparison is never true, the block never runs, and the script exits 0 having
 * done nothing at all — no error, no output, no migration.
 *
 * pathToFileURL does the platform-correct conversion.
 */
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const dryRun = process.argv.includes('--dry-run');

  let url: string;
  try {
    // Reads .env, derives the direct URL from the pooled one. Nothing to set by hand.
    url = resolveDirectUrl();
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }

  console.log(`${dryRun ? 'Dry run' : 'Migrating'} → ${describeConnection(url)}`);

  migrate({ directUrl: url, dryRun })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`\nMigration failed: ${err.message}`);
      process.exit(1);
    });
}
