/**
 * Neon connection layer.
 *
 * Neon gives you two transports and two connection strings, and picking wrong
 * is quiet rather than loud — things work in development and fail at load.
 *
 *   HTTP  (`neon()`)        one round trip, no session state. Transactions are
 *                           NON-INTERACTIVE: you submit an array of statements
 *                           and cannot read a result mid-transaction.
 *   WS    (`Pool`/`Client`) full pg semantics, interactive transactions,
 *                           session state. Costs a connection handshake.
 *
 * Rule used throughout this codebase: HTTP for everything, including ledger
 * writes, because those were designed to need no mid-transaction reads (see
 * ledger-repo.ts). WebSocket only for migrations and admin tooling, which need
 * multi-statement DDL and session settings.
 *
 * CONNECTION STRINGS
 *   pooled   ...-pooler.region.aws.neon.tech   → PgBouncer. Default for the app.
 *   direct   ...region.aws.neon.tech           → no pooler. Migrations only.
 *
 * PgBouncer runs in transaction mode, so session state does not survive between
 * transactions. `SET search_path` in one query is gone by the next. Anything
 * that needs session state uses DIRECT_DATABASE_URL.
 */

import { neon, neonConfig, Pool, type NeonQueryFunction } from '@neondatabase/serverless';

export interface DbConfig {
  /** Pooled URL. Ends in `-pooler`. */
  readonly databaseUrl: string;
  /** Direct URL, for migrations and anything needing session state. */
  readonly directUrl?: string;
}

/**
 * HTTP client. Use for essentially all application queries.
 *
 * `fetchConnectionCache` is on by default in driver v1+; setting it explicitly
 * documents the intent and survives a future default change.
 */
export function createSqlClient(cfg: DbConfig): NeonQueryFunction<false, false> {
  if (!cfg.databaseUrl) throw new Error('DATABASE_URL is not set');

  if (!cfg.databaseUrl.includes('-pooler') && process.env.NODE_ENV === 'production') {
    // Not fatal — someone may have a deliberate reason — but in production a
    // direct URL means you'll exhaust connections under load rather than at a
    // convenient moment during testing.
    console.warn('[db] DATABASE_URL is not a pooled Neon endpoint. Expect connection exhaustion under load.');
  }

  return neon(cfg.databaseUrl);
}

/**
 * WebSocket pool. Only for migrations, admin scripts, and anything genuinely
 * needing interactive transactions.
 *
 * In a serverless runtime a WebSocket cannot outlive a request, so a pool held
 * in module scope will be silently dead on the next invocation. If you find
 * yourself reaching for this in request-handling code, check whether the query
 * can be restructured to avoid mid-transaction reads instead.
 */
export function createPool(cfg: DbConfig): Pool {
  const url = cfg.directUrl ?? cfg.databaseUrl;
  return new Pool({ connectionString: url });
}

/**
 * Node 22 has WebSocket built in. Under Node 18 or a runtime without it you
 * must supply one, or `Pool` fails with an unhelpful constructor error.
 */
export function configureWebSocketPolyfill(ws: unknown): void {
  neonConfig.webSocketConstructor = ws as never;
}

export function dbConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set. Copy the POOLED connection string from the Neon console (the host containing "-pooler").');
  }
  return { databaseUrl, directUrl: env.DIRECT_DATABASE_URL };
}

/**
 * Neon scales compute to zero after inactivity. The first query after an idle
 * period pays a cold start — typically a few hundred milliseconds, occasionally
 * more. The connection itself triggers the wake, so nothing special is needed
 * in application code, but it does have two practical consequences.
 *
 * First: do not put a hard sub-100ms budget on any code path whose first act is
 * a database query. The webhook ingress app in particular should acknowledge
 * from a queue write, not from a Postgres write, or a cold start turns into a
 * gateway-side timeout and a retry storm.
 *
 * Second: health checks that query the database keep the compute awake, which
 * defeats scale-to-zero and costs money. Poll something cheaper, or accept the
 * cold start.
 */
export async function warmUp(sql: NeonQueryFunction<false, false>): Promise<number> {
  const t0 = Date.now();
  await sql`SELECT 1`;
  return Date.now() - t0;
}
