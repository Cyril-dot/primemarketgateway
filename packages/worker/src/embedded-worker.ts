import { LedgerRepo, PaymentsRepo, WebhookRepo, Vault, PayoutRepo, DEFAULT_COLLECTION_FEE_BPS, getActiveGateway, payoutsPaused, getPaystackToggles } from '@primemarketpay/db';
import { RedisQueue, QUEUES } from '@primemarketpay/queue';
import { CallbackWorker } from './callback-worker.js';
import { StatusPoller } from './status-poller.js';
import { ReconciliationSweep } from './reconciliation-sweep.js';
import { WebhookSender } from './webhook-sender.js';
import { PayoutDispatcher } from './payout-dispatcher.js';
import { autoWithdrawConfigFromEnv } from './auto-withdrawal.js';

/**
 * The worker loop, startable from inside another process.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * On 2026-08-11 four real payments were collected by Flutterwave and never
 * credited to anyone. Every part of the pipeline was working:
 *
 *   22:33  worker    SIGTERM — finishing current job, 0 processed
 *   22:33  worker    stopped — 0 job(s) processed
 *   22:45  ingress   callback accepted  providerKey=flutterwave
 *   23:16  ingress   callback accepted  providerKey=flutterwave
 *
 * Ingress accepted both callbacks and queued them. Nothing consumed them,
 * because the worker had been idled and — unlike `api` and `ingress` — nothing
 * ever wakes it. A worker has no inbound HTTP by design, so on a plan that
 * spins services down when idle it sleeps once and never comes back.
 *
 * The failure mode is silent and total: intents sit at `requires_action`
 * forever, merchants are never notified, customers are debited and never
 * credited. It looks like a broken integration from every angle except the one
 * place that shows the truth — the worker's own log, which says nothing at all,
 * because the process isn't running to write to it.
 *
 * Started from the API process, the loop's lifecycle is tied to the API's. Any
 * customer creating a payment wakes the API, which wakes this. The queue can no
 * longer outlive its only consumer.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THIS IS A MITIGATION, NOT A CURE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * A dedicated always-on worker is still the correct architecture:
 *   - Callbacks arriving while the API sleeps wait for the next request to
 *     wake it. Ingress accepts and queues them so nothing is lost, but
 *     settlement is delayed until someone touches the API.
 *   - One process now does two jobs. Under real load the poll loop competes
 *     with request handling for the event loop.
 *
 * `npm run worker` still exists and still works. Running BOTH is safe — claims
 * are atomic (LMOVE), so two consumers never take the same job. When there is
 * budget for an always-on instance, run the standalone worker and set
 * WORKER_IN_API=false. Do not delete this: it is the safety net for every
 * future occasion when the dedicated worker dies at 3am.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ONLY THE DOORBELL CONSUMER NEEDS REDIS (2026-10-08)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The status poller, the webhook sender and the payout dispatcher work
 * straight off Postgres and the provider adapters. Redis carries exactly
 * one thing: callback jobs queued by ingress. An earlier version of this
 * loop returned entirely when the queue could not be built, so a missing
 * or broken Redis config silently disabled AUTOMATIC POLLING as well —
 * leaving the webhook as the only path that could ever confirm a payment,
 * which is precisely the single point of failure polling exists to remove.
 * The queue is therefore optional here: without it, doorbells queue at
 * ingress and wait, but every unresolved charge keeps being polled to a
 * confirmed end state regardless.
 */

const IDLE_POLL_MS = 1_000;
const BUSY_POLL_MS = 50;
const RECOVER_EVERY_MS = 60_000;
/**
 * TEMPORARY (2026-11-09, BluPay 403 storm): the status-poller sweep ran
 * every 15s and, with the day's backlog of unresolved charges, was asking
 * BluPay a few times a second — which only feeds any throttling and burns
 * the Cloudflare quota. 2 minutes for the evening; REVERT to 15_000 once
 * BluPay confirms the block is lifted. Overridable via
 * POLL_SWEEP_INTERVAL_MS.
 */
function intervalMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 250) {
    console.error(`[worker] ${name}=${raw} is not a valid interval — using ${fallback}ms`);
    return fallback;
  }
  return n;
}
const POLL_SWEEP_EVERY_MS = intervalMs('POLL_SWEEP_INTERVAL_MS', 15_000);
const WEBHOOK_SWEEP_EVERY_MS = 3_000;
/** A job held longer than this is presumed abandoned by a dead consumer. */
const STALE_AFTER_MS = 300_000;
/** How often to check for approved payouts (manual or auto-withdrawal) ready to send. Overridable — see .env.example. */
const PAYOUT_SWEEP_EVERY_MS = intervalMs('AUTO_WITHDRAWAL_SWEEP_INTERVAL_MS', 60_000);
/** How often the reconciliation sweep re-verifies ALL of today's charges (owner order 2026-10-21). Overridable — see .env.example.
 * Was 30m (2026-11-09 BluPay 403 storm, temporary — it re-asks the
 * gateway about every charge created today, pure load while BluPay
 * rejected everything). Restored to 5m on 2026-11-27: Yebeck is the
 * live rail and the sweep is the backstop that catches anything the
 * poller missed, so a 30-minute backstop was a 30-minute credit delay. */
const RECONCILE_EVERY_MS = intervalMs('RECONCILE_SWEEP_INTERVAL_MS', 300_000);
/** How often the auto-sweep is re-evaluated on a timer (owner order,
 * 2026-11-27 — a failed sweep must not wait for the next settlement
 * to retry; see onSweepTick above). Overridable — see .env.example. */
const SWEEP_RETRY_EVERY_MS = intervalMs('SWEEP_RETRY_INTERVAL_MS', 300_000);
/**
 * Stuck-charge alarm (owner order, 2026-11-27 — never again): how many
 * consecutive poll sweeps may examine charges and resolve none before
 * the loop raises an ERROR. Three stalled sweeps is ~45s of polling
 * with zero progress — long enough to skip a transient gateway blip,
 * short enough that a real stall alarms within a minute of starting.
 * The alarm itself is throttled to once per 15 minutes while the
 * stall persists, so the log gets a loud line, not a flood.
 */
const STALLED_SWEEPS_BEFORE_ALARM = 3;
const STUCK_ALARM_EVERY_MS = 15 * 60_000;

export interface EmbeddedWorkerDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly sql: any;
  // Already-built registry, passed in by the caller. Taking it as a parameter
  // rather than calling buildProviders() here is what keeps this file free of
  // any dependency on @primemarketpay/api — which matters, because the API is what
  // imports it.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly providers: any;
  readonly mode: 'test' | 'live';
  /**
   * Optional phone-blockade feed (owner decision, 2026-10-17): the
   * entry points build it with makeChargeResolutionHandler from
   * @primemarketpay/api — this file stays free of that import by design —
   * and it is forwarded to the callback worker and the status
   * poller, which call it for every terminal resolution they make.
   */
  readonly onChargeResolved?: (charge: { id: string; merchantId: string }, status: 'succeeded' | 'failed' | 'expired') => Promise<void>;
  /**
   * Auto-sweep (owner order, 2026-11-27): fired after a collection
   * actually settles — forwarded to the callback worker and the
   * status poller, which call it only when THEY settled the charge.
   */
  readonly onCollectionSettled?: (charge: { id: string; merchantId: string }) => Promise<void>;
  /**
   * Auto-sweep RETRY (owner order, 2026-11-27 — the sweep must
   * never strand money): the same sweep, fired on a timer by the
   * loop below. A failed sweep used to retry ONLY on the next
   * settlement event — so if settlements stopped, or the failure
   * was transient, the Yebeck float sat unswept indefinitely
   * with nothing in the log after the first failure. The timer
   * re-evaluates the balance every few minutes, so a fixed cause
   * (or a balance that has since changed) self-heals without
   * waiting for a customer to pay. Same handler as
   * onCollectionSettled; the charge argument is ignored there.
   */
  readonly onSweepTick?: () => Promise<void>;
  /**
   * Per-job toggles (combined service): a job set to false never runs.
   * Absent/true = on, exactly as before. Keys: callbacks,
   * statusPoller, webhookSender, payoutDispatcher, reconciliation,
   * autoWithdrawal, sweepRetry.
   */
  readonly jobs?: Readonly<Record<string, boolean>>;
}

/**
 * Starts the loop and returns a stop function.
 *
 * Never throws. If Redis or the vault is unavailable we log loudly and let the
 * host process carry on: an API that refuses to boot because the queue is down
 * is worse than one that boots and tells you the queue is down.
 *
 * Called from BOTH ./main.ts (standalone worker) and the API's main.ts, so the
 * messages below say "worker", never "embedded in API" — half the time it is
 * not.
 */
/**
 * Dispatch ONE payout immediately, in the caller's process — the
 * instant path for merchant-initiated disbursements (2026-10-15).
 *
 * The sweep loop above is a safety net, not a trigger: it runs every
 * PAYOUT_SWEEP_EVERY_MS (60s default) and only while the host process
 * is awake, so a disbursement created between sweeps used to sit at
 * 'approved' while the merchant stared at it — even though the
 * gateway itself sends in seconds (proven with a direct BluPay
 * cashout). The dispatcher is stateless, so constructing a one-shot
 * instance here is safe; the dispatch lease (migration 038)
 * serialises this call against the sweep so the same payout is never
 * sent twice, every ledger write it makes is idempotent (the ledger
 * key is derived from the payout id), and the sweep still retries
 * anything this attempt could not finish. NOTE: the provider
 * idempotency key is NOT a double-send block on the Yebeck rail —
 * Yebeck's disbursement call takes no reference or idempotency key
 * from us, so the lease, not the key, is what stops two sends.
 */
export async function dispatchPayoutNow(
  deps: { sql: unknown; providers: EmbeddedWorkerDeps['providers']; mode: EmbeddedWorkerDeps['mode'] },
  payout: import('@primemarketpay/db').DispatchablePayout,
): Promise<void> {
  const payouts = new PayoutRepo(deps.sql as never);
  const ledger = new LedgerRepo(deps.sql as never);
  const dispatcher = new PayoutDispatcher({
    payouts,
    ledger,
    providers: deps.providers,
    // 'all' (2026-11-27): the instant path resolves any processing
    // payout, whatever mode it was created in — same reasoning as
    // the sweep below. dispatchOne itself is per-payout.
    mode: 'all',
    defaultProviderKey: process.env.AUTO_WITHDRAWAL_PROVIDER_KEY ?? 'blupay',
    // Active-gateway toggle (migration 027): unpinned payouts route
    // to the live rail; the payout's recorded provider always wins.
    getActiveGatewayKey: async () => getActiveGateway(deps.sql as never),
    // Payouts pause (migration 028; owner order 2026-10-27):
    // the instant dispatch holds while payouts are paused, same
    // as the sweep — independently of the withdrawals switch.
    payoutsPaused: async () => payoutsPaused(deps.sql as never),
    paystackPayoutsEnabled: async () => (await getPaystackToggles(deps.sql as never)).payoutsEnabled,
    log: (level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })),
  });
  await dispatcher.dispatchOne(payout);
  // BluPay finalises most cashouts within seconds — one resolution
  // pass now means the common case lands at 'paid' without waiting
  // for the next sweep.
  await dispatcher.pollProcessing().catch(() => {});
}

export function startEmbeddedWorker(deps: EmbeddedWorkerDeps): () => Promise<void> {
  let running = true;
  let loopDone: Promise<void> = Promise.resolve();
  const jobOn = (name: string): boolean => deps.jobs?.[name] !== false;
  console.log(
    '[worker] jobs: ' +
    ['callbacks', 'statusPoller', 'webhookSender', 'payoutDispatcher', 'reconciliation', 'autoWithdrawal', 'sweepRetry']
      .map((name) => `${name}=${jobOn(name) ? 'on' : 'OFF'}`)
      .join(' '),
  );

  // Setup-crash isolation (audit 2026-12-25): a throw during setup
  // (bad env, constructor) used to be an unhandled rejection that
  // killed API+ingress+worker after "listening". Now the loop
  // restarts with backoff and the HTTP service stays up.
  const runLoop = async (): Promise<void> => {
    // The queue is OPTIONAL. Only the callback consumer needs it; the
    // poller, webhook sender and payout dispatcher below run without it.
    // See the header: gating the whole loop on Redis once silently turned
    // off automatic polling wherever the queue config was missing.
    let queue: RedisQueue | null = null;
    try {
      queue = RedisQueue.fromEnv();
    } catch (err) {
      console.error(
        `[worker] callback consumer DISABLED — Redis is not configured: ${(err as Error).message}. ` +
        `Callbacks will queue at ingress and settle only once a consumer runs. ` +
        `Status polling, webhook delivery and payout dispatch continue unaffected.`,
      );
    }

    const webhooks = new WebhookRepo(deps.sql);
    const payments = new PaymentsRepo(deps.sql);
    const ledger = new LedgerRepo(deps.sql);
    const payouts = new PayoutRepo(deps.sql);

    // Settlement fee config (2026-10-07 fee model). The platform takes
    // NO commission at settlement — commission is charged on withdrawals
    // — so primemarketpayBps is 0. The gateway portion here is only the
    // 1% DEFAULT: since migration 044 the collection rate is admin-set
    // and stamped on each charge at creation, and the settlement paths
    // price from that stamp via resolveSettlementFeeConfig /
    // pinnedSettlementFees, overriding this object. FEE_AKWAPAY_BPS and
    // FEE_GATEWAY_BPS are no longer read anywhere: a settlement rate
    // must not be changeable from a service's environment. The reserve
    // withholding was REMOVED by the owner (2026-10-07): reserveBps is 0
    // and FEE_RESERVE_BPS is no longer read.
    const feeConfig = {
      primemarketpayBps: 0,
      gatewayBps: DEFAULT_COLLECTION_FEE_BPS,
      reserveBps: 0,
    };

    // Auto-withdrawal (migration 014). autoWithdraw is always built — it is
    // cheap config, not a connection — but only ever DOES anything for a
    // merchant with merchants.auto_withdraw_enabled = true. See
    // ./auto-withdrawal.ts.
    const autoWithdraw = { ...autoWithdrawConfigFromEnv(), enabled: jobOn('autoWithdrawal') && autoWithdrawConfigFromEnv().enabled !== false };

    // Without a vault key the sender cannot sign, so deliveries would pile up
    // undeliverable. Say so at startup rather than letting a merchant discover
    // it when they ask why they were never notified.
    let sender: WebhookSender | null = null;
    if (!jobOn('webhookSender')) {
      console.log('[worker] webhook sending OFF (job toggle)');
    } else {
      try {
        sender = new WebhookSender({ webhooks, vault: Vault.fromEnv(), mode: deps.mode });
      } catch (err) {
        console.warn(`[worker] webhook sending DISABLED: ${(err as Error).message}`);
      }
    }

    const worker = queue && jobOn('callbacks')
      ? new CallbackWorker({
          queue, webhooks, payments, ledger,
          providers: deps.providers,
          mode: deps.mode,
          feeConfig,
          payouts,
          autoWithdraw,
          onChargeResolved: deps.onChargeResolved,
          onCollectionSettled: deps.onCollectionSettled,
        })
      : null;

    const poller = new StatusPoller({
      webhooks, payments, ledger,
      providers: deps.providers,
      // 'all' (2026-11-27): the host process boots in 'test' unless
      // PRIMEMARKETPAY_MODE=live is set, but real merchants create 'live'
      // charges — a poller scoped to the boot mode silently never
      // sees a live charge, so an approved payment sits at
      // 'processing' forever once the payer closes the page. The
      // callback worker, webhook sender and per-charge settlement
      // keep using deps.mode / charge.mode; only the sweeps go wide.
      mode: 'all',
      feeConfig,
      payouts,
      autoWithdraw,
      onChargeResolved: deps.onChargeResolved,
      onCollectionSettled: deps.onCollectionSettled,
    });

    // Reconciliation sweep (2026-10-21): the strict net under the
    // poller — re-verifies every charge created today regardless of
    // the poll backoff clock, repairs missing settlement credits, and
    // parks paid-but-terminal charges as review items. Shares the
    // poller instance so settlements go through the one pipeline.
    const reconciliation = new ReconciliationSweep({
      payments, ledger,
      providers: deps.providers,
      poller,
      feeConfig,
      // 'all' — same reason as the poller above: the sweep is the
      // backstop that catches stuck live charges, so it must look
      // at both modes.
      mode: 'all',
      // 7-day catch-up window (owner order 2026-10-21, after the dead
      // MojoPay doorbell left deposits uncredited): resolve + repair
      // cover a week; terminal verify reaches a week on the first run
      // after boot, then today only.
      windowDays: Number(process.env.RECONCILE_WINDOW_DAYS ?? 7),
      log: (level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })),
    });

    // Sends approved payouts (manual, dual-control-approved, OR
    // auto-withdrawal) to a gateway once their scheduled_for time has
    // passed. AUTO_WITHDRAWAL_PROVIDER_KEY is the fallback for any payout
    // that doesn't carry its own provider_key — see packages/worker/src/
    // payout-dispatcher.ts.
    const dispatcher = new PayoutDispatcher({
      payouts,
      ledger,
      providers: deps.providers,
      // 'all' (2026-11-27): same stall as the charge poller — the
      // host boots in 'test' unless PRIMEMARKETPAY_MODE=live, while real
      // payouts are 'live'. Only the sweep scope goes wide; dispatch
      // itself stays per-payout.
      mode: 'all',
      // Fallback provider for payouts carrying no provider_key of their
      // own. Since 2026-10-14 this is blupay (the owner's direction:
      // BluPay via the chain is the platform's payout rail when
      // configured — it replaced libertepay360, which held this role
      // from 2026-10-07); AUTO_WITHDRAWAL_PROVIDER_KEY still overrides
      // it per deployment. If blupay is not registered (no chain seal
      // in env), dispatch records "no adapter registered" and the
      // payout stays approved — visible, never silently sent elsewhere.
      defaultProviderKey: process.env.AUTO_WITHDRAWAL_PROVIDER_KEY ?? 'blupay',
      // Active-gateway toggle (migration 027): the sweep routes
      // unpinned payouts to the gateway the console has live; a
      // payout's recorded provider_key always wins over the toggle.
      getActiveGatewayKey: async () => getActiveGateway(deps.sql as never),
      // Payouts pause (migration 028; owner order 2026-10-27):
      // the sweep sends nothing while payouts are paused —
      // approved payouts wait, unfailed, until the pause lifts.
      // Independent of the withdrawals switch (requests only).
      payoutsPaused: async () => payoutsPaused(deps.sql as never),
      paystackPayoutsEnabled: async () => (await getPaystackToggles(deps.sql as never)).payoutsEnabled,
      log: (level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })),
    });

    if (queue) {
      try {
        const latency = await queue.ping();
        console.log(`[worker] loop started — redis round trip ${latency}ms`);
      } catch (err) {
        console.error(`[worker] redis unreachable at startup: ${String(err)} — will keep trying`);
      }
    } else {
      console.log('[worker] loop started — WITHOUT redis: polling, webhook delivery and payouts active; callback consumption idle');
    }

    let lastRecovery = 0;
    let lastSweep = 0;
    let lastWebhookSweep = 0;
    let lastPayoutSweep = 0;
    let lastReconcile = 0;
    let lastSweepRetry = 0;
    let reconcileRunning = false;
    // Stuck-charge alarm state (2026-11-27): consecutive poll sweeps
    // that examined charges but resolved none, and when the alarm
    // last fired. Reset by any sweep that resolves something (or
    // finds nothing unresolved).
    let stalledSweeps = 0;
    let lastStuckAlarmAt = 0;

    while (running) {
      // Reclaim anything a previous consumer died holding. This is what
      // rescues jobs stranded by the exact failure this file exists for.
      if (queue && jobOn('callbacks') && Date.now() - lastRecovery > RECOVER_EVERY_MS) {
        lastRecovery = Date.now();
        try {
          const recovered = await queue.recoverStale(QUEUES.CALLBACKS, STALE_AFTER_MS);
          if (recovered > 0) console.log(`[worker] recovered ${recovered} stranded job(s)`);
        } catch (err) {
          // Never fatal. A failed recovery sweep must not stop the queue draining.
          console.error(`[worker] recovery sweep failed: ${String(err)}`);
        }
      }

      if (jobOn('statusPoller') && Date.now() - lastSweep > POLL_SWEEP_EVERY_MS) {
        lastSweep = Date.now();
        try {
          const swept = await poller.sweep();
          if (swept.examined > 0) {
            console.log(
              `[worker] polled ${swept.examined} unresolved charge(s): ` +
              `${swept.resolved} resolved, ${swept.escalated} escalated`,
            );
          }
          // Stuck-charge alarm (2026-11-27): sweeps that keep
          // examining charges and resolving none are the exact
          // signature of the 40-minute silent stall — 7 charges, 0
          // resolved, nothing louder than the per-sweep summary. After
          // three stalled sweeps, ask the DB who is stuck and say so
          // at ERROR level (throttled), so the failure cannot sit
          // unnoticed again. The admin Overview banner reads the same
          // numbers — the log line is the tripwire, the dashboard is
          // where the owner sees it.
          if (swept.examined > 0 && swept.resolved === 0) {
            stalledSweeps += 1;
          } else {
            stalledSweeps = 0;
          }
          if (stalledSweeps >= STALLED_SWEEPS_BEFORE_ALARM && Date.now() - lastStuckAlarmAt > STUCK_ALARM_EVERY_MS) {
            lastStuckAlarmAt = Date.now();
            try {
              const stuck = await payments.countStuckCharges('live');
              if (stuck.count > 0) {
                console.error(
                  `!!! STUCK CHARGES — ${stuck.count} live payment(s) unresolved for over 15 minutes ` +
                  `(oldest ${stuck.oldestPublicId ?? 'unknown'}${stuck.oldestAgeMinutes != null ? `, ${stuck.oldestAgeMinutes} min old` : ''}); ` +
                  `${stalledSweeps} consecutive poll sweeps resolved 0. ` +
                  `Check the admin Overview / review items — customers may have been debited without credit.`,
                );
              }
            } catch {
              // The alarm must never break the loop; the next sweep retries it.
            }
          }
        } catch (err) {
          console.error(`[worker] poll sweep failed: ${String(err)}`);
        }
      }

      // Reconciliation runs OFF the loop's critical path (it can walk
      // a whole day of charges) and never overlaps itself. First run
      // happens on the loop's first pass, so a restarted worker
      // re-verifies today immediately.
      if (jobOn('reconciliation') && !reconcileRunning && Date.now() - lastReconcile > RECONCILE_EVERY_MS) {
        lastReconcile = Date.now();
        reconcileRunning = true;
        void reconciliation.run()
          .then((r) => {
            if (r.examined > 0) {
              console.log(
                `[worker] reconciliation: ${r.examined} of today's charge(s) checked — ` +
                `${r.resolve.resolved} settled, ${r.settlementRepair.repaired} credit(s) repaired, ` +
                `${r.terminalVerify.paidButTerminal} paid-but-terminal parked`,
              );
            }
          })
          .catch((err) => console.error(`[worker] reconciliation sweep failed: ${String(err)}`))
          .finally(() => { reconcileRunning = false; });
      }

      if (sender && Date.now() - lastWebhookSweep > WEBHOOK_SWEEP_EVERY_MS) {
        lastWebhookSweep = Date.now();
        try {
          const sent = await sender.sweep();
          if (sent.attempted > 0) {
            console.log(
              `[worker] webhooks: ${sent.delivered}/${sent.attempted} delivered, ` +
              `${sent.dead} dead-lettered`,
            );
          }
        } catch (err) {
          console.error(`[worker] webhook sweep failed: ${String(err)}`);
        }
      }

      if (jobOn('payoutDispatcher') && Date.now() - lastPayoutSweep > PAYOUT_SWEEP_EVERY_MS) {
        lastPayoutSweep = Date.now();
        try {
          const swept = await dispatcher.sweep();
          if (swept.examined > 0) {
            console.log(
              `[worker] payouts: ${swept.sent} sent, ${swept.failed} failed, ${swept.skipped} skipped ` +
              `(of ${swept.examined} due)`,
            );
          }
          const resolved = await dispatcher.pollProcessing();
          if (resolved.resolved > 0) {
            console.log(`[worker] payouts: ${resolved.resolved} resolved (of ${resolved.examined} processing)`);
          }
        } catch (err) {
          console.error(`[worker] payout sweep failed: ${String(err)}`);
        }
      }

      // Auto-sweep retry (owner order, 2026-11-27): re-evaluate the
      // Yebeck float on a timer, not only when a collection settles.
      // A sweep that failed at dispatch (provider refusal, logged
      // on the sweep log row) used to sit un-retried until the next
      // settlement event — if no customer paid for hours, the money
      // sat in the float for hours. The tick is cheap (one balance
      // read when below threshold) and never throws: maybeSweep
      // already swallows its own errors, and this catch is the belt
      // to those braces.
      if (jobOn('sweepRetry') && deps.onSweepTick && Date.now() - lastSweepRetry > SWEEP_RETRY_EVERY_MS) {
        lastSweepRetry = Date.now();
        try {
          await deps.onSweepTick();
        } catch (err) {
          console.error(`[worker] auto-sweep retry tick failed: ${String(err)}`);
        }
      }

      let didWork = false;
      try {
        didWork = worker ? await worker.tick() : false;
      } catch (err) {
        // A poisoned job must not kill the loop — that is how one bad payload
        // stops every subsequent payment from settling.
        console.error(`[worker] tick failed: ${String(err)}`);
      }

      // Back off when idle to keep the Upstash command count down; go fast
      // while there is a backlog so a burst drains quickly.
      await new Promise(r => setTimeout(r, didWork ? BUSY_POLL_MS : IDLE_POLL_MS));
    }

    console.log('[worker] embedded loop stopped');
  };
  loopDone = (async () => {
    let backoffMs = 1_000;
    while (running) {
      try {
        await runLoop();
        return;
      } catch (err) {
        console.error(`[worker] loop crashed — restarting in ${backoffMs}ms: ${String(err)}`);
        await new Promise((r) => setTimeout(r, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  })();

  return async () => {
    running = false;
    await loopDone;
  };
}
