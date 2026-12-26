/**
 * API entry point, plus a seed command.
 *
 *   npm run api        start the server
 *   npm run seed       create a test merchant and print its keys
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { neon } from '@neondatabase/serverless';
import { IdentityRepo, PaymentsRepo, WebhookRepo, AdminRepo, SessionRepo, LedgerRepo, PayoutRepo, Vault, DocumentStore, purgeExpiredDocuments, DEFAULT_COLLECTION_FEE_BPS, migrate, directUrl, normalizeCallbackBaseUrl, getPaystackSettings } from '@primemarketpay/db';
import { mintApiKey, mintMerchantPublicId } from '@primemarketpay/identity';
import { SmileIdVendor } from './smile-id.js';
import { makeCheckoutRechecker, type RecheckOutcome } from './checkout-recheck.js';
import { buildProviders, describeProviders, ensurePaystackProvider } from './providers.js';
import { PaystackClient } from '@primemarketpay/provider-paystack';
import { createServer, type Server } from 'node:http';
import { createApiHandler, type AccountHolderCheck, type ApiHandler } from './server.js';
import { makeChargeResolutionHandler, type ChargeResolutionStatus } from './phone-guard.js';
import { makePaystackRefundSender, type RefundSender } from './refunds.js';

function loadEnv(): void {
  const path = resolve(process.cwd(), '.env');
  if (!existsSync(path)) return;
  try {
    (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(path);
  } catch {
    /* the specific errors below are clearer */
  }
}

function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set. Add the pooled Neon string to .env.');
    process.exit(1);
  }
  return url;
}

/* ------------------------------------------------------------------ *
 * Seed
 * ------------------------------------------------------------------ */

export async function seed(): Promise<void> {
  loadEnv();
  const sql = neon(requireDatabaseUrl());
  const identity = new IdentityRepo(sql);

  const publicId = mintMerchantPublicId();
  const merchantId = await identity.createMerchant({
    publicId,
    legalName: 'Test Merchant Ltd',
    status: 'active',
  });

  const secret = mintApiKey('test', 'secret');
  const publishable = mintApiKey('test', 'publishable');

  for (const k of [secret, publishable]) {
    await identity.insertApiKey({
      merchantId,
      mode: 'test',
      keyType: k.keyType,
      lookupPrefix: k.lookupPrefix,
      keyHash: k.keyHash,
      lastFour: k.lastFour,
      label: 'Seeded',
    });
  }

  console.log('\nTest merchant created.\n');
  console.log(`  Merchant ID      ${publicId}`);
  console.log(`  Publishable key  ${publishable.plaintext}`);
  console.log(`  Secret key       ${secret.plaintext}`);
  console.log('\nThe secret key is shown once — only a hash is stored. Copy it now.\n');
}

/* ------------------------------------------------------------------ *
 * Server
 * ------------------------------------------------------------------ */

export function resolveMode(): 'test' | 'live' {
  return process.env.PRIMEMARKETPAY_MODE === 'live' ? 'live' : 'test';
}

/**
 * Apply pending migrations on server boot (owner order 2026-11-08).
 *
 * Deploys must update the database themselves — nobody should have to
 * run `npm run migrate` by hand after a push. (The Messages tab's
 * migration 029 went live on the site while the database still lacked
 * the table, so sends failed with a "run the migration" error.)
 *
 * Runs once per process, before the server starts listening. The direct
 * URL is derived from DATABASE_URL by @primemarketpay/db (strips "-pooler",
 * or uses DIRECT_DATABASE_URL when set) — no new env var to set on
 * Render. NEVER fatal: if the migration fails the error is logged
 * loudly and the server keeps booting — the admin UI already shows
 * its friendly "migration needed" error in that case.
 * AUTO_MIGRATE=false skips it (escape hatch for a manual run).
 */
export type MigrationStatus = 'ok' | 'skipped' | 'failed';

async function autoMigrate(): Promise<MigrationStatus> {
  if (process.env.AUTO_MIGRATE === 'false') {
    console.log('auto-migrate: skipped (AUTO_MIGRATE=false)');
    return 'skipped';
  }
  console.log('auto-migrate: checking for pending migrations…');
  try {
    await migrate({ directUrl: directUrl() });
    console.log('auto-migrate: up to date.');
    return 'ok';
  } catch (err) {
    const detail = (err as Error).message || (err as Error).name || String(err);
    console.error(
      'auto-migrate: AUTOMATIC MIGRATION FAILED — the server is still booting, but pending migrations were NOT applied. ' +
        'Run `npm run migrate` by hand and check the error. ' +
        `Error: ${detail}`,
    );
    return 'failed';
  }
}

export interface ApiRuntimeOptions {
  /** Port the host will listen on (combined service passes its one PORT). */
  readonly port?: number;
  /**
   * Public base URL provider callbacks are sent to. The combined
   * service passes its own public origin, so webhook URLs displayed
   * in admin and sent to gateways point at the one host.
   */
  readonly callbackBaseUrl?: string;
  /** Run the embedded worker in this process (default: WORKER_IN_API). */
  readonly worker?: boolean;
  /** Per-job worker toggles, forwarded to startEmbeddedWorker. */
  readonly workerJobs?: Readonly<Record<string, boolean>>;
}

export interface ApiRuntime {
  readonly server: Server;
  readonly handler: ApiHandler;
  readonly port: number;
  readonly callbackBaseUrl: string;
  readonly mode: 'test' | 'live';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  readonly providers: Map<string, unknown>;
  /** Stops the worker loop; resolves when it has drained. */
  readonly stopWorker: () => Promise<void>;
  /** True only when the embedded worker actually started. */
  readonly workerStarted: boolean;
  readonly migrationStatus: MigrationStatus;
}

/**
 * Build the whole API (providers, embedded worker, routes) WITHOUT
 * listening. main() below is the standalone entry; the combined
 * service (packages/service) mounts `handler` behind its ingress
 * layer on the same port. Wiring is identical either way.
 */
export async function createApiRuntime(opts: ApiRuntimeOptions = {}): Promise<ApiRuntime> {
  loadEnv();
  const sql = neon(requireDatabaseUrl());

  const migrationStatus = await autoMigrate();

  const port = opts.port ?? Number(process.env.API_PORT || process.env.PORT || 3000);
  const callbackBaseUrl = normalizeCallbackBaseUrl(
    opts.callbackBaseUrl
      ?? process.env.CALLBACK_BASE_URL
      ?? process.env.PUBLIC_CALLBACK_BASE_URL
      ?? 'https://primemarketgateway.onrender.com',
  );

  // Paystack is the only gateway (owner order, 2026-12-26). The
  // provider map starts empty; ensurePaystackProvider below
  // registers Paystack from admin-stored keys or PAYSTACK_* env
  // before the server and its embedded worker start. A saved
  // legacy gateway selection heals to Paystack on read — it is
  // never consulted for routing.
  const built = buildProviders(process.env);
  for (const line of describeProviders(built)) console.log(line);

  // Account-name lookup via the registered Paystack adapter,
  // resolved LAZILY from the live map at call time — registration
  // happens below, and the admin reload can replace the adapter
  // afterwards. Outcomes stay distinct: a name, null (Paystack
  // definitively could not resolve the account), '' (answered
  // but named nobody), or a throw (transport/5xx). Every caller
  // treats the lookup as ADVISORY-ONLY: a missing name never
  // refuses a payment or payout — the prompt/disbursement itself
  // is the final check.
  type RawAccountLookup = (i: { type: 'momo' | 'bank'; network?: 'mtn' | 'telecel' | 'at'; bankCode?: string; accountNumber: string }) => Promise<string | null>;
  const paystackLookup = (): RawAccountLookup | null => {
    const provider = built.providers.get('paystack') as unknown as { lookupAccountName?: unknown } | undefined;
    return provider && typeof provider.lookupAccountName === 'function'
      ? (provider.lookupAccountName as RawAccountLookup).bind(provider)
      : null;
  };

  // Pre-prompt account gate: OFF (owner order, 2026-10-30,
  // permanent). Prompts go out without any check; the checkout
  // page's advisory verify step and the explicit verify-number
  // endpoint below are the only lookups.
  const accountHolderCheck = undefined;
  console.log('account holder check: disabled (advisory checkout verify only)');

  // Explicit number-verification endpoint: POST /v1/verify-number
  // lets a merchant verify a customer's number BEFORE sending a
  // prompt, backed by Paystack account resolve. Standalone only —
  // it does not re-wire the pre-prompt gate above. Paystack not
  // registered → 'unavailable', plainly.
  const numberVerification: AccountHolderCheck = async (input) => {
    const fn = paystackLookup();
    if (!fn) return { ok: false, reason: 'unavailable', error: 'Paystack is not configured.' };
    try {
      const name = await fn({
        type: 'momo',
        network: input.network === 'MTN' ? 'mtn' : input.network === 'TELECEL' ? 'telecel' : 'at',
        accountNumber: input.phone,
      });
      if (name === null) return { ok: false, reason: 'no_account' };
      if (name.trim()) return { ok: true, name: name.trim() };
      return { ok: false, reason: 'unavailable' };
    } catch (err) {
      return { ok: false, reason: 'unavailable', error: String(err) };
    }
  };
  console.log('number verification endpoint: ENABLED (Paystack account resolve)');

  // Refunds: Paystack native refunds only (see below).
  let vault: Vault | undefined;
  try {
    vault = Vault.fromEnv();
  } catch {
    console.warn('CREDENTIAL_VAULT_KEY not set — webhook endpoint registration will return 501.');
  }

  // Paystack native refunds (POST /refund on the original
  // transaction). Always wired: the client resolves per send from
  // admin-stored keys (migration 043) or PAYSTACK_SECRET_KEY, and
  // reports plainly when neither exists. A historical charge from
  // a removed gateway parks for manual handling — never silently
  // refunded through Paystack.
  const refundSender: RefundSender = makePaystackRefundSender(async () => {
    const stored = await getPaystackSettings(sql as never, vault ?? null).catch(() => null);
    const secretKey = stored?.secretKey ?? process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) return null;
    return new PaystackClient({ secretKey, baseUrl: process.env.PAYSTACK_BASE_URL || undefined });
  });
  console.log('customer refunds: ENABLED (Paystack native refunds; historical non-Paystack charges park for manual handling)');

  // Document bytes live in Postgres (migration 042) — local disk
  // does not survive a redeploy here. Still ciphertext under
  // CREDENTIAL_VAULT_KEY; without that key uploads stay refused.
  const documents = DocumentStore.fromEnv(process.env, sql as never);
  if (!documents) {
    console.warn('CREDENTIAL_VAULT_KEY not set - identity document upload is disabled.');
  } else {
    console.log(`identity documents: ENABLED (backend: ${documents.backendName})`);
    // Retention purge: documents past delete_after lose their
    // bytes, keep their row. Hourly, fail-soft, idempotent.
    const purgeDocuments = () => {
      purgeExpiredDocuments(sql as never, documents)
        .then((n) => { if (n > 0) console.log(`document retention purge: ${n} document(s) deleted`); })
        .catch((err) => console.error('document retention purge failed:', String(err)));
    };
    purgeDocuments();
    setInterval(purgeDocuments, 60 * 60 * 1000).unref();
  }

  // Paystack (migration 043): fail-closed registration from
  // admin-stored keys or PAYSTACK_* env, BEFORE the server and
  // its embedded worker start, so both see it in the shared
  // provider map. No keys / no callback token → Paystack simply
  // is not registered, every money path refuses plainly, and the
  // admin reload endpoint retries later without a restart.
  const paystackRegistration = await ensurePaystackProvider(built, {
    sql: sql as never,
    vault: vault ?? null,
  });
  console.log(paystackRegistration.registered
    ? `[PM-PAYSTACK] registered (${paystackRegistration.source}, mode=${paystackRegistration.mode})`
    : `[PM-PAYSTACK] not registered — ${paystackRegistration.error ?? 'not configured'}`);

  // Account-name lookup for disbursements, adapting the adapter
  // shape to the API's AccountLookupInput. Resolved lazily per
  // call (see paystackLookup above), so it works after an admin
  // save/reload too. ADVISORY-ONLY on every payout path: callers
  // log the outcome and proceed with the supplied name.
  const lookupAccountName = async (input: { channel: 'mobile_money' | 'bank_transfer'; msisdn?: string; network?: 'MTN' | 'TELECEL' | 'AIRTELTIGO'; bankCode?: string; accountNumber?: string }): Promise<{ ok: true; accountName: string } | { ok: false; message: string; reason?: 'no_account' | 'no_name' | 'unavailable' }> => {
    const fn = paystackLookup();
    if (!fn) {
      return { ok: false, message: 'Paystack is not configured, so the account could not be verified.', reason: 'unavailable' as const };
    }
    let name: string | null = null;
    try {
      name = await fn(
        input.channel === 'mobile_money'
          ? {
              type: 'momo' as const,
              network: input.network === 'MTN' ? 'mtn' as const : input.network === 'TELECEL' ? 'telecel' as const : 'at' as const,
              accountNumber: input.msisdn ?? '',
            }
          : {
              type: 'bank' as const,
              bankCode: input.bankCode,
              accountNumber: input.accountNumber ?? '',
            },
      );
    } catch (err) {
      return { ok: false, message: `The account could not be verified right now (${String(err)}).`, reason: 'unavailable' as const };
    }
    if (name === null) {
      return { ok: false, message: 'The recipient account could not be verified. Check the details and try again.', reason: 'no_account' as const };
    }
    return name && name.trim()
      ? { ok: true, accountName: name.trim() }
      : { ok: false, message: 'Paystack answered but returned no account name for this destination.', reason: 'no_name' as const };
  };

  let stopWorker: () => Promise<void> = async () => {};
  let workerStarted = false;
  const workerEnabled = opts.worker ?? (process.env.WORKER_IN_API !== 'false' && process.env.WORKER_ENABLED !== 'false');
  if (workerEnabled) {
    try {
      const workerEntry = '@primemarketpay/worker/embedded-worker';
      const { startEmbeddedWorker } = (await import(workerEntry)) as {
        startEmbeddedWorker: (deps: {
          sql: unknown;
          providers: unknown;
          mode: 'test' | 'live';
          jobs?: Readonly<Record<string, boolean>>;
          onChargeResolved?: (charge: { id: string; merchantId: string }, status: ChargeResolutionStatus) => Promise<void>;
        }) => () => Promise<void>;
      };
      stopWorker = startEmbeddedWorker({
        sql: sql as never,
        providers: built.providers,
        mode: resolveMode(),
        jobs: opts.workerJobs,
        // Phone blockade feed (2026-10-17): charges the embedded
        // worker resolves strike/reset their number's prefix.
        onChargeResolved: makeChargeResolutionHandler(sql, (level, msg, fields) =>
          console.log(JSON.stringify({ level, msg, ...fields })),
        ),
      });
      workerStarted = true;
    } catch (err) {
      console.error(
        `[worker] failed to start in-process: ${(err as Error).message} — ` +
        `run \`npm run worker\` separately or callbacks will not settle.`,
      );
    }
  } else {
    console.log('[worker] disabled in this process (WORKER_IN_API/WORKER_ENABLED=false) — expecting a standalone worker process');
  }

  // Shared ledger repo — used by authDeps for mark-paid ledger writes
  const ledger = new LedgerRepo(sql as never);

  // Instant credit (owner order, 2026-11-27): the checkout status
  // read re-queries the gateway at once for a charge that is still
  // settleable — see packages/api/src/checkout-recheck.ts. Built on
  // its own StatusPoller instance (stateless over the same repos, so
  // it settles through the exact same pipeline as the embedded
  // worker above, which keeps running its sweeps unchanged).
  // Best-effort: if the worker modules cannot be loaded, the hook
  // stays unset and GET /v1/checkout/:id behaves as before (stored
  // status only). The dynamic imports go through variables, like
  // the embedded-worker import above — a literal import makes
  // TypeScript resolve the worker package at compile time and the
  // Railway build fails with TS2307.
  let recheckCharge: ((chargePublicId: string) => Promise<RecheckOutcome>) | undefined;
  // Never-again guardrail (2026-11-27): whether the re-check loaded.
  // Surfaced on GET /version — a failed import must be visible
  // without reading the boot log.
  let recheckEnabled = false;
  try {
    const pollerEntry = '@primemarketpay/worker/status-poller';
    const { StatusPoller } = (await import(pollerEntry)) as {
      StatusPoller: new (deps: {
        payments: unknown; ledger: unknown; webhooks: unknown; providers: unknown; mode: 'test' | 'live';
        feeConfig: { primemarketpayBps: number; gatewayBps: number; reserveBps: number };
        payouts: unknown; autoWithdraw: unknown;
        onChargeResolved?: (charge: { id: string; merchantId: string }, status: 'succeeded' | 'failed' | 'expired') => Promise<void>;
        log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
      }) => { pollOne(charge: unknown): Promise<unknown> };
    };
    const autoWithdrawEntry = '@primemarketpay/worker/auto-withdrawal';
    const { autoWithdrawConfigFromEnv } = (await import(autoWithdrawEntry)) as {
      autoWithdrawConfigFromEnv: (env?: NodeJS.ProcessEnv) => { cutoffHourUtc: number; commission: { capMinor?: bigint | null } };
    };
    const recheckPayments = new PaymentsRepo(sql as never);
    const recheckPoller = new StatusPoller({
      payments: recheckPayments,
      ledger: new LedgerRepo(sql as never),
      webhooks: new WebhookRepo(sql as never),
      providers: built.providers,
      mode: resolveMode(),
      feeConfig: { primemarketpayBps: 0, gatewayBps: DEFAULT_COLLECTION_FEE_BPS, reserveBps: 0 },
      payouts: new PayoutRepo(sql as never),
      autoWithdraw: autoWithdrawConfigFromEnv(),
      onChargeResolved: makeChargeResolutionHandler(sql, (level, msg, fields) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
      ),
      log: (level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })),
    });
    recheckCharge = makeCheckoutRechecker({
      findCharge: (chargePublicId) => recheckPayments.findPollableChargeByPublicId(chargePublicId),
      hasProvider: (key) => built.providers.has(key),
      pollOne: (charge) => recheckPoller.pollOne(charge),
      log: (level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })),
    });
    recheckEnabled = true;
    console.log('checkout re-check: ENABLED (GET /v1/checkout/:id re-queries the gateway for open charges)');
  } catch (err) {
    // LOUD, not silent (2026-11-27): this exact failure shipped once
    // (the worker package's exports map lacked ./status-poller) and
    // sat undetected for 40 minutes while payments stalled, because
    // the single [err] line drowned in the boot log and nothing
    // surfaced the degraded state. The message names the fix, and
    // GET /version reports checkoutRecheck: 'disabled' + degraded:
    // true until the import loads.
    console.error(
      '!!! CHECKOUT RE-CHECK DISABLED — instant credit is OFF: ' +
      `${(err as Error).message} — checkout reads return stored status only; ` +
      'payments still settle on the worker sweeps, but slower. ' +
      'FIX: make sure the worker package exports the subpath the api imports ' +
      '(@primemarketpay/worker/status-poller and @primemarketpay/worker/auto-withdrawal in ' +
      'packages/worker/package.json) and rebuild. ' +
      'GET /version shows checkoutRecheck: disabled until then.',
    );
  }

  const handler = createApiHandler({
    port,
    mode: resolveMode(),
    sql: sql as never,
    identity: new IdentityRepo(sql),
    payments: new PaymentsRepo(sql),
    webhooks: new WebhookRepo(sql),
    accountHolderCheck,
    numberVerification,
    vault,
    authDeps: {
      admin: new AdminRepo(sql),
      sessions: new SessionRepo(sql),
      identity: new IdentityRepo(sql),
      sql: sql as never,
      secure: process.env.NODE_ENV === "production",
      documents,
      ledger,
      providers: built.providers,
      defaultProviderKey: built.defaultProviderKey,
      vault,
      callbackBaseUrl,
      reloadPaystackProvider: async () => ensurePaystackProvider(built, {
        sql: sql as never,
        vault: vault ?? null,
        force: true,
      }),
      // Paystack native refund sender — wired here so admin
      // refund approvals actually send (they previously parked).
      refundSender,
      // Same Paystack account-name lookup the disbursement
      // endpoint uses (advisory-only).
      lookupAccountName,
      // Instant dispatch for admin direct withdrawals (owner order,
      // 2026-11-28): the same one-shot dispatcher the merchant
      // disburse endpoint uses, lazily imported like meDeps'.
      dispatchPayoutNow: async (payout: unknown) => {
        const workerEntry = '@primemarketpay/worker/embedded-worker';
        const mod = (await import(workerEntry)) as {
          dispatchPayoutNow: (
            deps: { sql: unknown; providers: unknown; mode: 'test' | 'live' },
            payout: unknown,
          ) => Promise<void>;
        };
        await mod.dispatchPayoutNow(
          { sql: sql as never, providers: built.providers, mode: resolveMode() },
          payout,
        );
      },
      log: (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
    },
    refundDeps: {
      sql: sql as never,
      log: (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
    },
    applyDeps: {
      sessions: new SessionRepo(sql),
      sql: sql as never,
      identityVendor: SmileIdVendor.fromEnv(),
      documents,
      log: (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
    },
    opsDeps: {
      sql: sql as never,
      // The owner-confirmed payout loop's token. Unset → the ops
      // routes answer 503 and the loop is disabled.
      opsToken: process.env.PAYOUT_OPS_TOKEN || null,
      log: (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
    },
    meDeps: {
      sessions: new SessionRepo(sql),
      identity: new IdentityRepo(sql),
      sql: sql as never,
      vault,
      // Per-request payout-capability lookup over the LIVE
      // provider map: Paystack registered after boot (admin save)
      // is reflected on the next request. Absent/not registered →
      // disbursements refuse plainly.
      providerCanSendPayouts: (key: string) =>
        key === 'paystack' && built.providers.get(key)?.capabilities.payouts === true,
      // Advisory Paystack account-name lookup for disbursements:
      // a verified name replaces the typed one; a missing name
      // never refuses the payout.
      lookupAccountName,
      // Instant dispatch: a payout-account disbursement fires the
      // one-shot dispatcher in its creating request (2026-10-15
      // late evening — sends run through the gateway API with no
      // owner code); the worker sweep remains the safety net.
      dispatchPayoutNow: async (payout: unknown) => {
        const workerEntry = '@primemarketpay/worker/embedded-worker';
        const mod = (await import(workerEntry)) as {
          dispatchPayoutNow: (
            deps: { sql: unknown; providers: unknown; mode: 'test' | 'live' },
            payout: unknown,
          ) => Promise<void>;
        };
        await mod.dispatchPayoutNow(
          { sql: sql as never, providers: built.providers, mode: resolveMode() },
          payout,
        );
      },
      log: (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(JSON.stringify({ level, msg, ...fields })),
    },
    providers: built.providers,
    defaultProviderKey: built.defaultProviderKey,
    callbackBaseUrl,
    recheckCharge,
    // Never-again guardrail: surfaced on GET /version.
    checkoutRecheckEnabled: recheckEnabled,
  });

  const server = createServer(handler);
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  return {
    server,
    handler,
    port,
    callbackBaseUrl,
    mode: resolveMode(),
    sql,
    providers: built.providers as Map<string, unknown>,
    stopWorker,
    workerStarted,
    migrationStatus,
  };
}

export async function main(): Promise<void> {
  const runtime = await createApiRuntime();
  const { server, port, callbackBaseUrl, stopWorker } = runtime;

  server.listen(port, () => {
    console.log(`api listening on http://localhost:${port}`);
    console.log(`callbacks will be sent to ${callbackBaseUrl}`);
    console.log('');
    console.log('  POST /v1/payment_intents      create a payment');
    console.log('  GET  /v1/payment_intents/:id  read one');
    console.log('  POST /v1/webhook_endpoints    register a webhook URL');
    console.log('  GET  /v1/me/webhooks          list endpoints (dashboard)');
    console.log('  POST /v1/me/webhooks          register one (dashboard)');
    console.log('  GET  /v1/account              who am I');
    console.log('');
    console.log(process.env.WORKER_IN_API === 'false'
      ? '  worker: standalone (WORKER_IN_API=false)'
      : '  worker: running in this process');
    console.log(`  mode:   ${resolveMode()}  (charges and the status poller both use this)`);
    if (process.env.PRIMEMARKETPAY_MODE === undefined) {
      console.error(
        '  WARNING: PRIMEMARKETPAY_MODE is NOT SET — this process booted in \'test\' mode. ' +
        'Real merchants on sk_live_ keys create \'live\' charges; the worker sweeps both modes, ' +
        'but set PRIMEMARKETPAY_MODE=live on this host and restart so the boot mode matches the live traffic.',
      );
    }
    console.log('');
    console.log('No test merchant yet? Run:  npm run seed');
  });

  const shutdown = () => {
    void stopWorker();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain = process.argv[1] !== undefined && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const command = process.argv.includes('--seed') ? seed : main;
  command().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
