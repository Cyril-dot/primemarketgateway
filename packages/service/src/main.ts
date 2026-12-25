/**
 * PrimeMarket Pay — ONE backend service (owner order, 2026-12-25).
 *
 * One process, one port (PORT), one hosting bill:
 *
 *   ingress layer (gateway.ts: request IDs, logs, security headers,
 *   body ceiling, rate limit — webhooks exempt)
 *     → webhook ingress   POST /provider/{provider}/callback/{token}
 *     → API               /v1/* (auth, admin, me, checkout, links…)
 *     → worker jobs       in-process (callbacks, status poller,
 *                         webhook sender, payout dispatcher,
 *                         reconciliation, auto-withdrawal, sweep retry)
 *
 * Env is set ONCE on this service and assigned to its parts here:
 * DATABASE_URL / CREDENTIAL_VAULT_KEY → api+worker,
 * UPSTASH_REDIS_* → ingress queue + callback consumer,
 * *_CALLBACK_TOKEN → ingress, CORS_ORIGINS/WEB_ORIGIN → api CORS,
 * PUBLIC_BASE_URL → callback/webhook URLs shown in admin.
 * Gateway keys are NOT env: they are set in Admin Settings.
 *
 * Standalone api/ingress/worker entries still exist for local dev;
 * this is the deployable. Run ONE instance: worker claims are atomic
 * and payout dispatch is lease-guarded, but job sweeps assume a
 * single scheduler — do not scale replicas without a leader lock.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApiRuntime, frontendOrigins } from '@primemarketpay/api';
import { createIngressHandler, callbackTokensFromEnv } from '@primemarketpay/ingress';
import { RedisQueue } from '@primemarketpay/queue';
import { Vault, getPaystackSettings, getYebeckSettings } from '@primemarketpay/db';
import { hashPassword } from '@primemarketpay/identity';
import { createGatewayServer, type ReadinessReport } from './gateway.js';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* the named missing-env errors below are clearer */
  }
}

function log(level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, msg: `[PM-SERVICE] ${msg}`, ts: new Date().toISOString(), ...fields }));
}

/** The one public origin of this service — webhook URLs point here. */
export function publicBaseUrl(port: number, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PUBLIC_BASE_URL ?? env.CALLBACK_BASE_URL ?? env.PUBLIC_CALLBACK_BASE_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  if (env.RAILWAY_PUBLIC_DOMAIN) return `https://${env.RAILWAY_PUBLIC_DOMAIN}`;
  if (env.RENDER_EXTERNAL_URL) return env.RENDER_EXTERNAL_URL.replace(/\/$/, '');
  return `http://localhost:${port}`;
}

const JOB_ENV: Record<string, string> = {
  callbacks: 'WORKER_CALLBACKS',
  statusPoller: 'WORKER_STATUS_POLLER',
  webhookSender: 'WORKER_WEBHOOK_SENDER',
  payoutDispatcher: 'WORKER_PAYOUT_DISPATCHER',
  reconciliation: 'WORKER_RECONCILIATION',
  autoWithdrawal: 'WORKER_AUTO_WITHDRAWAL',
  sweepRetry: 'WORKER_SWEEP_RETRY',
};

export function workerJobsFromEnv(env: NodeJS.ProcessEnv = process.env): Record<string, boolean> {
  const jobs: Record<string, boolean> = {};
  for (const [job, envName] of Object.entries(JOB_ENV)) {
    jobs[job] = env[envName] !== 'false';
  }
  return jobs;
}

/**
 * First admin from env, only when NO admin exists (same rule as
 * seed-admin): ADMIN_SEED_EMAIL + ADMIN_SEED_PASSWORD (+ optional
 * ADMIN_SEED_NAME). The password is never logged; remove the env
 * vars after first boot if you like — they are ignored thereafter.
 */
async function seedAdminFromEnv(sql: unknown): Promise<void> {
  const email = process.env.ADMIN_SEED_EMAIL;
  const password = process.env.ADMIN_SEED_PASSWORD;
  if (!email && !password) return;
  if (!email || !password) {
    log('warn', 'admin seed skipped: set BOTH ADMIN_SEED_EMAIL and ADMIN_SEED_PASSWORD');
    return;
  }
  try {
    // Atomic: INSERT ... WHERE NOT EXISTS, so two instances booting
    // together cannot both create an owner (audit 2026-12-25).
    const { randomUUID } = await import('node:crypto');
    const passwordHash = await hashPassword(password);
    const rows = (await (sql as never as (
      s: TemplateStringsArray, ...v: unknown[]
    ) => Promise<Array<{ id: string }>>)`
      INSERT INTO admin_users (id, email, name, password_hash, role)
      SELECT ${randomUUID()}::uuid, lower(${email}), ${process.env.ADMIN_SEED_NAME ?? 'Owner'},
             ${passwordHash}, 'owner'::admin_role
      WHERE NOT EXISTS (SELECT 1 FROM admin_users)
      RETURNING id`) as Array<{ id: string }>;
    if (rows.length === 0) {
      log('info', 'admin seed skipped: an admin already exists');
      return;
    }
    log('info', 'owner admin created from ADMIN_SEED_EMAIL (password not logged)');
  } catch (err) {
    log('error', 'admin seed failed', { error: String(err) });
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref()),
  ]);
}

export async function main(): Promise<void> {
  // Last-resort guard: a stray rejection must log, not kill the
  // one service that holds API + ingress + worker.
  process.on('unhandledRejection', (err) => {
    log('error', 'unhandled rejection (service stays up)', { error: String(err) });
  });
  loadEnv();

  if (!process.env.DATABASE_URL) {
    console.error('[PM-SERVICE] DATABASE_URL is not set — the one required env var. Set it on this service and redeploy.');
    process.exit(1);
  }

  const port = Number(process.env.PORT || 3000);
  const baseUrl = publicBaseUrl(port);
  const tokens = callbackTokensFromEnv();
  const workerOn = process.env.WORKER_ENABLED !== 'false' && process.env.WORKER_IN_API !== 'false';
  const jobs = workerJobsFromEnv();

  // Redis queue: ingress writes, callback consumer reads. Optional
  // at boot (poller still settles), loud when missing.
  let queue: RedisQueue | null = null;
  try {
    queue = RedisQueue.fromEnv();
    const latency = await withTimeout(queue.ping(), 5_000);
    log('info', 'redis connected', { latencyMs: latency });
  } catch (err) {
    log('error', 'redis NOT connected — webhook callbacks cannot be queued (providers will retry); status polling still settles payments', {
      error: String(err).split('\n')[0],
    });
    queue = null;
  }

  if (Object.keys(tokens).length === 0) {
    log('error', 'no callback tokens configured (PAYSTACK_CALLBACK_TOKEN, YEBECK_CALLBACK_TOKEN, …) — webhook ingress will 404 every callback until at least one is set');
  }
  if (!process.env.CREDENTIAL_VAULT_KEY) {
    log('warn', 'CREDENTIAL_VAULT_KEY not set — gateway keys/documents/webhook signing that need the vault stay disabled');
  }
  if (process.env.PRIMEMARKETPAY_MODE === undefined) {
    log('warn', "PRIMEMARKETPAY_MODE not set — booting in 'test' mode; set PRIMEMARKETPAY_MODE=live for real money");
  }

  // API + embedded worker (auto-migrates on boot, no manual SQL).
  const runtime = await createApiRuntime({
    port,
    callbackBaseUrl: baseUrl,
    worker: workerOn,
    workerJobs: jobs,
  });

  await seedAdminFromEnv(runtime.sql);

  // Stored callback-token adoption (audit 2026-12-25): Admin Settings
  // mints/stores the Paystack/Yebeck callback token and displays a
  // webhook URL carrying it, but ingress only knew env tokens — save
  // keys before setting env and the displayed URL 404'd. One process
  // holds DB+vault+ingress, so merge stored tokens into the live map
  // at boot and refresh every minute (a fresh admin save starts
  // working without a restart or env copy). Stored wins over env:
  // the stored token is the one in the URL admin displays.
  const adoptStoredTokens = async (): Promise<void> => {
    let vault: Vault | null = null;
    try { vault = Vault.fromEnv(); } catch { return; }
    for (const [key, load] of [
      ['paystack', () => getPaystackSettings(runtime.sql, vault)],
      ['yebeck', () => getYebeckSettings(runtime.sql, vault)],
    ] as const) {
      try {
        const creds = await load();
        if (creds?.callbackToken && tokens[key] !== creds.callbackToken) {
          if (tokens[key]) log('warn', `stored ${key} callback token differs from env — using the stored one (it is the URL Admin Settings displays)`);
          tokens[key] = creds.callbackToken;
          log('info', `ingress: adopted stored ${key} callback token from Admin Settings`);
        }
      } catch { /* DB not ready / pre-migration: env tokens still apply */ }
    }
  };
  await adoptStoredTokens();
  const tokenRefresh = setInterval(() => { void adoptStoredTokens(); }, 60_000);
  tokenRefresh.unref();

  const queueForIngress = queue ?? ({
    enqueue: async () => { throw new Error('redis_not_configured'); },
  } as unknown as RedisQueue);
  const ingress = createIngressHandler({
    port,
    queue: queueForIngress,
    callbackTokens: tokens,
    log: (level, msg, fields) => log(level, `ingress: ${msg}`, fields),
  });

  const readiness = async (): Promise<ReadinessReport> => {
    let db: ReadinessReport['db'] = 'unknown';
    try {
      await withTimeout(runtime.sql`SELECT 1`, 2_000);
      db = 'ok';
    } catch {
      db = 'error';
    }
    let redis: ReadinessReport['redis'] = queue ? 'error' : 'not_configured';
    if (queue) {
      try {
        await withTimeout(queue.ping(), 2_000);
        redis = 'ok';
      } catch {
        redis = 'error';
      }
    }
    return {
      db,
      redis,
      worker: !workerOn ? 'off' : runtime.workerStarted ? 'on' : 'failed',
      migration: runtime.migrationStatus,
      ingressProviders: Object.keys(tokens),
    };
  };

  const server = createGatewayServer({
    apiHandler: runtime.handler,
    ingressHandler: ingress.handler,
    ingressStats: () => ingress.stats,
    readiness,
    allowedOrigins: frontendOrigins(),
    log,
  });

  server.listen(port, () => {
    log('info', 'PrimeMarket Pay ONE service listening', {
      port,
      publicBaseUrl: baseUrl,
      mode: runtime.mode,
      api: 'on (/v1/*)',
      ingress: `on (/provider/*/callback/*, providers: ${Object.keys(tokens).join(', ') || 'NONE'})`,
      worker: workerOn
        ? Object.entries(jobs).map(([k, v]) => `${k}=${v ? 'on' : 'OFF'}`).join(' ')
        : 'OFF',
      health: '/health',
      readiness: '/health/ready',
    });
    log('info', `webhook URLs look like: ${baseUrl}/provider/paystack/callback/<PAYSTACK_CALLBACK_TOKEN> (exact URL is shown in Admin Settings)`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    log('info', `${signal} — draining (finishing in-flight requests, stopping worker)`);
    clearInterval(tokenRefresh);
    // Drain BOTH: HTTP connections and the worker loop (a payout
    // dispatch mid-flight must finish, not die at provider-send).
    void Promise.allSettled([
      runtime.stopWorker(),
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections();
      }),
    ]).then(() => {
      log('info', 'stopped cleanly', { ingress: ingress.stats });
      process.exit(0);
    });
    setTimeout(() => {
      log('error', 'drain timed out — forcing exit');
      process.exit(1);
    }, 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error(`[PM-SERVICE] failed to start: ${(err as Error).message}`);
    process.exit(1);
  });
}
