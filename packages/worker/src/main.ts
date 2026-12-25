/**
 * The worker process.
 *
 *   npm run worker
 *
 * Polls the callbacks queue, processes each job, and periodically reclaims
 * anything stranded by a crashed worker.
 *
 * POLLING, NOT BLOCKING
 *
 * Upstash's REST transport has no BRPOP, so this polls. The interval is the
 * latency a merchant sees between the customer approving on their handset and
 * the webhook arriving — 1s is a reasonable default. Backing off when the queue
 * is empty keeps the Upstash command count down, which matters on the free tier.
 *
 * SAFE TO RUN SEVERAL
 *
 * Claims are atomic (LMOVE), so two workers never take the same job. Running
 * more of them is the scaling story, and no coordination is needed. It is also
 * safe to run this alongside the copy embedded in the API process — see
 * ./embedded.ts.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE LOOP ITSELF LIVES IN ./embedded.ts
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * It used to be inlined here. It was moved so the API process could start the
 * same loop, and it stays there so there is exactly ONE implementation. Two
 * copies of a payment-settlement loop is two places to fix a bug and one place
 * to forget.
 *
 * This file is now just the standalone wrapper: env loading, the health server,
 * provider registry, signal handling.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THE HEALTH SERVER EXISTS — AND WHAT IT DOES NOT FIX
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * On 2026-08-11 this process was idled by the host and never came back. Four
 * real payments were collected by Flutterwave and never credited:
 *
 *   22:33  worker    SIGTERM — finishing current job, 0 processed
 *   22:33  worker    stopped — 0 job(s) processed
 *   22:45  ingress   callback accepted  providerKey=flutterwave
 *   23:16  ingress   callback accepted  providerKey=flutterwave
 *
 * Ingress kept accepting callbacks and queueing them. Nothing consumed them.
 * The API and ingress both came back on their own, because inbound HTTP wakes
 * them; a worker has no inbound HTTP, so nothing ever woke this.
 *
 * The health server below binds a port so the host's port scanner is satisfied
 * and the process is not killed at startup. IT DOES NOT PREVENT IDLE SPIN-DOWN.
 * A free-tier web service still sleeps after ~15 minutes without a request, and
 * this process will still never receive one on its own.
 *
 * UPDATE (2026-10-08): when any callback token is configured, the port no
 * longer serves health alone — the real ingress server mounts on it (see
 * main() below), so provider callbacks ARE inbound requests to this process
 * and can wake it on hosts that wake on traffic. The spin-down warning above
 * still applies in full when no tokens are configured.
 *
 * So pick one, in order of preference:
 *
 *   1. Run this on an always-on instance (paid). Correct architecture.
 *   2. Point an external pinger (UptimeRobot, cron-job.org) at the health URL
 *      every ~10 minutes. Free, and fragile — if the pinger lapses, payments
 *      stop settling silently.
 *   3. Rely on the copy embedded in the API (WORKER_IN_API is not 'false').
 *      Any customer starting a payment wakes the API, which wakes the loop.
 *
 * Option 3 is the current default and is why this being down is no longer
 * catastrophic. It is still worth running this process too: the embedded copy
 * only runs while the API is awake.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { neon } from '@neondatabase/serverless';
import { RedisQueue } from '@primemarketpay/queue';
import { createIngressServer, callbackTokensFromEnv } from '@primemarketpay/ingress';
import { buildProviders, describeProviders, ensureYebeckProvider, ensurePaystackProvider, makeChargeResolutionHandler } from '@primemarketpay/api';
import { Vault } from '@primemarketpay/db';
import { startEmbeddedWorker } from './embedded-worker.js';
import { makeCollectionSettledHandler, type SweepAdapter } from './sweep.js';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* the specific errors below are clearer */
  }
}

/** The trivial port-satisfier this process has always run when it has no ingress to mount. */
function listenHealthOnly(port: number): void {
  createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  }).listen(port, () => {
    console.log(`health server listening on port ${port}`);
  });
}

export async function main(): Promise<void> {
  loadEnv();

  // Bind an HTTP server on the worker's port so the host's port scanner
  // doesn't kill the process, and as a ping target for whatever keeps this
  // awake. See the header: this does NOT prevent idle spin-down.
  //
  // WHAT BINDS depends on configuration:
  //
  //   - Callback tokens configured (any *_CALLBACK_TOKEN in env): the REAL
  //     ingress server mounts here. Its /health and /stats satisfy the host
  //     exactly as the trivial handler did, and provider callbacks posted
  //     to this process are token-checked, deduped and enqueued onto
  //     QUEUES.CALLBACKS — the same queue, built from the same env config,
  //     that this process's own callback worker drains. One less service to
  //     deploy: the standalone ingress (npm run ingress) still exists for
  //     topologies that want it separate, and both enqueue identically.
  //
  //   - No tokens: the trivial health-only handler, byte for byte the
  //     behaviour this process has always had.
  //
  // If the queue cannot be built (Redis env missing) while tokens ARE
  // configured, we log loudly and fall back to health-only rather than
  // refuse to boot: the settlement loop below reports its own Redis
  // problem separately, and a worker that exits here takes the poller
  // and dispatcher down with it.
  const port = Number(process.env.PORT ?? 10_000);
  const callbackTokens = callbackTokensFromEnv();
  if (Object.keys(callbackTokens).length > 0) {
    try {
      const queue = RedisQueue.fromEnv();
      const { server } = createIngressServer({ port, queue, callbackTokens });
      server.listen(port, () => {
        console.log(
          `worker http: ingress mounted on port ${port} — callback providers: ${Object.keys(callbackTokens).join(', ')}`,
        );
      });
    } catch (err) {
      console.error(
        `worker http: callback tokens are configured but the ingress could not be mounted ` +
          `(${(err as Error).message}) — falling back to health-only; callbacks to this process will NOT be accepted`,
      );
      listenHealthOnly(port);
    }
  } else {
    console.log('worker http: no callback tokens configured — health-only');
    listenHealthOnly(port);
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set. Add the pooled Neon string to .env.');
    process.exit(1);
  }

  const sql = neon(databaseUrl);

  // The same registry the API uses. The worker must be able to verify and
  // re-query every gateway that could send us a callback, so a provider
  // registered in one process and missing in the other would mean callbacks
  // arriving that nothing can resolve.
  const built = buildProviders();
  for (const line of describeProviders(built)) console.log(line);

  // Yebeck (migration 033): the standalone worker needs the adapter
  // too — it settles Yebeck callbacks and polls Yebeck charges.
  // Same fail-closed registration as the API boot path; admin-stored
  // credentials decrypt with the Vault when CREDENTIAL_VAULT_KEY is
  // set, env vars otherwise. The API process's embedded worker shares
  // the API's map and does not need this.
  let yebeckVault: Vault | null = null;
  try {
    yebeckVault = Vault.fromEnv();
  } catch { /* env fallback only */ }
  const yebeckRegistration = await ensureYebeckProvider(built, {
    sql: sql as never,
    vault: yebeckVault,
  });
  console.log(yebeckRegistration.registered
    ? `yebeck: registered (${yebeckRegistration.source})`
    : `yebeck: not registered — ${yebeckRegistration.error ?? 'not configured'}`);

  // Paystack (migration 043): the standalone worker settles its
  // callbacks and polls its charges/transfers too.
  const paystackRegistration = await ensurePaystackProvider(built, {
    sql: sql as never,
    vault: yebeckVault,
  });
  console.log(paystackRegistration.registered
    ? `[PM-PAYSTACK] registered (${paystackRegistration.source}, mode=${paystackRegistration.mode})`
    : `[PM-PAYSTACK] not registered — ${paystackRegistration.error ?? 'not configured'}`);

  console.log('worker starting — polling for callbacks (ctrl-c to stop)');

  // This mode feeds the callback worker and webhook sender. The
  // sweeps (status poller, reconciliation, payout dispatcher) run
  // mode 'all' since 2026-11-27 — the host boots in 'test' unless
  // PRIMEMARKETPAY_MODE=live, while real charges/payouts are 'live', and
  // a single-mode sweep silently never saw the other mode's rows.
  const mode: 'test' | 'live' = process.env.PRIMEMARKETPAY_MODE === 'live' ? 'live' : 'test';
  console.log(`worker mode: ${mode}`);

  // Auto-sweep (owner order, 2026-11-27): after a collection
  // settles, the worker checks the Yebeck float and sweeps it to
  // an admin wallet when it reaches the threshold. The adapter is
  // resolved lazily — it may not be registered yet (no key saved)
  // and a reload can swap it in later. The settled handler ignores
  // its charge argument, so the same function serves both the
  // settlement trigger and the 5-minute retry tick — a failed
  // sweep must not wait for the next settlement to retry.
  const getYebeckSweepAdapter = (): SweepAdapter | null => {
    const provider = built.providers.get('yebeck') as unknown as SweepAdapter | undefined;
    if (!provider || typeof provider.getAvailableBalance !== 'function' || typeof provider.initiatePayout !== 'function') return null;
    return provider;
  };
  const onCollectionSettledHandler = makeCollectionSettledHandler(sql, getYebeckSweepAdapter, (level, msg, fields) =>
    console.log(JSON.stringify({ level, msg, ...fields })),
  );

  const stop = startEmbeddedWorker({
    sql: sql as never,
    providers: built.providers,
    mode,
    // Phone blockade feed (2026-10-17): charges this worker resolves
    // strike/reset their number's prefix — same handler the API
    // process wires for its embedded worker.
    onChargeResolved: makeChargeResolutionHandler(sql, (level, msg, fields) =>
      console.log(JSON.stringify({ level, msg, ...fields })),
    ),
    onCollectionSettled: onCollectionSettledHandler,
    onSweepTick: () => onCollectionSettledHandler({ id: 'periodic', merchantId: 'periodic' }),
  });

  // Finish the job in hand rather than dying mid-tick. Anything still claimed
  // when the process goes is reclaimed by recoverStale() on the next start, so
  // no callback is lost either way — a redundant re-run is the worst case.
  //
  // Give the loop a moment to notice the flag, then exit. Waiting forever on a
  // graceful stop is how a container ends up SIGKILLed mid-write instead.
  const shutdown = (signal: string) => {
    console.log(`\n${signal} — finishing current job`);
    stop();
    setTimeout(() => {
      console.log('worker stopped');
      process.exit(0);
    }, 2_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error(`worker failed to start: ${err.message}`);
    process.exit(1);
  });
}