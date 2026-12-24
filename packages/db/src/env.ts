/**
 * Environment loading.
 *
 * You set DATABASE_URL once, in `.env`, and nothing else.
 *
 * Neon gives you two connection strings that differ by one substring: the
 * pooled host contains `-pooler`, the direct host doesn't. Asking a human to
 * keep both in sync is asking for the failure where migrations silently run
 * through PgBouncer, so we derive one from the other instead.
 *
 * `.env` is loaded by Node itself (20.6+), so there is no dotenv dependency.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

let loaded = false;

/** Load `.env` from the project root if present. Idempotent, never throws. */
export function loadEnv(): void {
  if (loaded) return;
  loaded = true;

  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;

  try {
    // Node 20.12+ / 22+. Falls through quietly on older runtimes, where the
    // user can still export variables by hand.
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* malformed .env — the caller's missing-variable error is clearer than ours */
  }
}

export class MissingDatabaseUrl extends Error {
  constructor() {
    super(
      [
        'DATABASE_URL is not set.',
        '',
        'Create a file named  .env  in the project root containing:',
        '',
        '  DATABASE_URL=postgresql://user:pass@ep-xxx-pooler.region.aws.neon.tech/neondb?sslmode=require',
        '',
        'Use the POOLED string from the Neon console (the host contains "-pooler").',
        'You do not need to set anything else — the direct URL is derived from it.',
      ].join('\n'),
    );
    this.name = 'MissingDatabaseUrl';
  }
}

/** The pooled URL. Used by the application for all normal queries. */
export function pooledUrl(): string {
  loadEnv();
  const url = process.env.DATABASE_URL;
  if (!url) throw new MissingDatabaseUrl();
  return url;
}

/**
 * The direct URL, for migrations and admin tooling.
 *
 * Derived by removing `-pooler` from the host, unless DIRECT_DATABASE_URL is
 * set explicitly (for a non-Neon Postgres, where the substring doesn't apply).
 *
 * Migrations must not go through PgBouncer: it runs in transaction mode and
 * drops session state between transactions, so DDL half-works in ways that are
 * genuinely hard to diagnose.
 */
export function directUrl(): string {
  loadEnv();
  const explicit = process.env.DIRECT_DATABASE_URL;
  if (explicit) return explicit;

  const pooled = pooledUrl();
  if (!pooled.includes('-pooler')) return pooled; // already direct, or not Neon
  return pooled.replace('-pooler', '');
}

/** Host only, safe to print. Never log a connection string — it holds the password. */
export function describeConnection(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return '<unparseable connection string>';
  }
}
