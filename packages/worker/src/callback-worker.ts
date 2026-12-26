/**
 * Callback worker.
 *
 * Drains the callbacks queue and turns each raw body into a status change and,
 * where money moved, a ledger entry.
 *
 * THE ORDER OF OPERATIONS MATTERS, and it is not the obvious one:
 *
 *   1. persist the raw body            ← evidence, before anything can go wrong
 *   2. verify the source
 *   3. parse into canonical form
 *   4. find the charge
 *   5. RE-QUERY THE GATEWAY            ← the callback is a doorbell, not a statement
 *   6. move the charge status          ← the database enforces legality
 *   7. write the ledger entry          ← idempotent on the business event
 *   8. ack the job
 *
 * Step 5 is the one people skip. None of the three real gateways signs its
 * callback body in a way that proves it was not tampered with, and expressPay's
 * carries no status at all. Crediting a merchant on the strength of an inbound
 * POST is how a forged callback becomes a withdrawal.
 *
 * Step 8 last: a crash before the ack leaves the job in the processing list,
 * where recoverStale finds it and re-runs it. That re-run is safe because every
 * step from 5 onward is idempotent.
 */

import type { RedisQueue, QueueJob } from '@primemarketpay/queue';
import { QUEUES } from '@primemarketpay/queue';
import type { PaymentsRepo, LedgerRepo, PaymentStatus, Mode, PayoutRepo, ChargeRow } from '@primemarketpay/db';
import { calculateFees, resolveSettlementFeeConfig, pinnedSettlementFees, reportedAmountReconciles, DEFAULT_COLLECTION_FEE_BPS } from '@primemarketpay/db';
import { collectionSucceeded } from '@primemarketpay/ledger';
import type { PaymentProvider, ProviderContext, RawCallback } from '@primemarketpay/providers-contract';
import type { WebhookRepo } from '@primemarketpay/db';
import { paymentIntentEvent, webhookAmountMinor } from './webhook-sender.js';
import { queueAutoWithdrawalOnSuccess, type AutoWithdrawConfig } from './auto-withdrawal.js';

export interface CallbackPayload {
  providerKey: string;
  body: string;
  headers: Record<string, string>;
  sourceIp?: string;
  receivedAt: string;
  pathParams?: Record<string, string>;
}

export interface WorkerDeps {
  readonly queue: RedisQueue;
  readonly payments: PaymentsRepo;
  readonly ledger: LedgerRepo;
  /** providerKey → adapter. Callbacks are routed by the version on the attempt row. */
  readonly providers: Map<string, PaymentProvider>;
  readonly mode: Mode;
  readonly feeConfig: { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null };
  /**
   * Optional. When absent no merchant notifications are sent, which is fine for
   * tests but means a live merchant would never learn their customer paid.
   */
  readonly webhooks?: WebhookRepo;
  /**
   * Optional. When both are present, a succeeded collection immediately
   * queues an auto-withdrawal for merchants who have opted in — see
   * ./auto-withdrawal.ts. Absent in tests and anywhere the feature is off.
   */
  readonly payouts?: PayoutRepo;
  readonly autoWithdraw?: AutoWithdrawConfig;
  /**
   * Optional. Feeds terminal resolutions into the phone blockade
   * (owner decision, 2026-10-17): a charge this worker resolves
   * failed/expired strikes its number's prefix; a succeeded one
   * resets the streak. Wired by the process entry points via
   * startEmbeddedWorker; absent in tests.
   */
  readonly onChargeResolved?: (charge: ChargeRow, status: 'succeeded' | 'failed' | 'expired') => Promise<void>;
  /**
   * Auto-sweep (owner order, 2026-11-27): fired after a collection
   * actually settles, so the worker can check the Yebeck float.
   * Only when THIS callback moved the charge.
   */
  readonly onCollectionSettled?: (charge: ChargeRow) => Promise<void>;
  // 'debug' included because ProviderContext's logger accepts it, and the
  // worker passes this straight through to the adapters.
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export type ProcessOutcome =
  | { kind: 'processed'; chargeId: string; status: PaymentStatus; ledgerWritten: boolean }
  | { kind: 'ignored'; reason: string }
  | { kind: 'failed'; reason: string; retryable: boolean };

export class CallbackWorker {
  private readonly log: NonNullable<WorkerDeps['log']>;

  constructor(private readonly deps: WorkerDeps) {
    this.log = deps.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));
  }

  /**
   * Move a charge to manual_review through the legal transitions —
   * the same bridge as StatusPoller.moveToManualReview: the direct
   * move is illegal from 'processing' and 'created', so step via
   * 'unknown'. A step that reports changed: false lost its claim to
   * another settler; there is nothing left to escalate.
   */
  private async moveToManualReview(charge: ChargeRow): Promise<void> {
    let current = charge.status;
    if (current === 'manual_review') return;
    if (current === 'created') {
      const stepped = await this.deps.payments.updateChargeStatus(charge.id, 'processing');
      if (!stepped.changed) return;
      current = 'processing';
    }
    if (current === 'processing') {
      const stepped = await this.deps.payments.updateChargeStatus(charge.id, 'unknown');
      if (!stepped.changed) return;
      current = 'unknown';
    }
    await this.deps.payments.updateChargeStatus(charge.id, 'manual_review');
  }

  /** Process one job. Returns without throwing; the caller decides ack vs fail. */
  async processOne(job: QueueJob<CallbackPayload>): Promise<ProcessOutcome> {
    const p = job.payload;
    const provider = this.deps.providers.get(p.providerKey);

    if (!provider) {
      // Not retryable: a callback for an adapter we do not have will never
      // succeed, and retrying it eight times just delays the dead-letter.
      return { kind: 'failed', reason: `no adapter for provider ${p.providerKey}`, retryable: false };
    }

    // 1. Evidence first.
    const rawCallbackId = await this.deps.payments.recordRawCallback({
      providerKey: p.providerKey,
      mode: this.deps.mode,
      body: p.body,
      headers: p.headers,
      sourceIp: p.sourceIp,
      receivedAt: p.receivedAt,
    });

    const raw: RawCallback = {
      body: p.body,
      headers: p.headers,
      pathParams: p.pathParams,
      sourceIp: p.sourceIp,
      receivedAt: p.receivedAt,
    };

    // 2. Verify.
    const verification = provider.verifyCallback(raw);
    if (!verification.ok) {
      // Ingress already checked the path token, so a failure here means either
      // a header signature mismatch or something genuinely odd. Record and stop
      // — do not retry a callback we cannot trust.
      this.log('error', 'callback verification FAILED', { providerKey: p.providerKey, reason: verification.reason, sourceIp: p.sourceIp });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, null, `verification failed: ${verification.reason}`);
      return { kind: 'failed', reason: verification.reason, retryable: false };
    }

    // 3. Parse.
    const parsed = provider.parseCallback(raw);
    if (!parsed.ok) {
      await this.deps.payments.markCallbackProcessed(rawCallbackId, null, parsed.error.message);
      return { kind: 'failed', reason: parsed.error.message, retryable: false };
    }
    const event = parsed.value;

    // Non-collection events (Paystack transfer.*/refund.* and any
    // unrecognised event): recorded above, never treated as a
    // collection. Payout truth comes from the dispatcher's
    // pollProcessing re-query (GET /transfer/verify); refund truth
    // from the refund row. Crediting a collection ledger entry off
    // a transfer event would pay the merchant twice.
    if (event.kind !== 'collection') {
      this.log('info', '[PM-PAYSTACK] non-collection callback recorded', {
        providerKey: p.providerKey, kind: event.kind,
        providerRef: event.providerRef, status: event.status,
      });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, null, `${event.kind} event`);
      return { kind: 'ignored', reason: `${event.kind} event recorded` };
    }

    // 4. Find the charge.
    const charge = await this.deps.payments.findChargeByProviderRef(p.providerKey, event.providerRef);
    if (!charge) {
      // Money may have moved for a charge we cannot identify. This is a
      // reconciliation exception, not a dropped message — leave it recorded and
      // let the daily run surface it. Guessing the merchant is how you pay the
      // wrong person.
      this.log('warn', 'callback for unknown provider_ref — reconciliation exception', {
        providerKey: p.providerKey,
        providerRef: event.providerRef,
      });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, null, 'no matching charge');
      return { kind: 'ignored', reason: 'no matching charge' };
    }

    const ctx = this.context(charge.id, charge.publicId);

    // 5. Re-query. The callback told us something happened; the gateway tells
    //    us what.
    let finalStatus: PaymentStatus = event.status as PaymentStatus;

    if (event.requiresStatusQuery) {
      const status = await provider.queryCollectionStatus(event.providerRef, ctx);
      if (!status.ok) {
        // We could not confirm. Retry later rather than acting on the
        // unverified callback body.
        this.log('warn', 'status query failed; will retry', { chargeId: charge.id, error: status.error.code });
        await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, `status query failed: ${status.error.code}`);
        return { kind: 'failed', reason: status.error.message, retryable: true };
      }

      if (status.value.status !== event.status) {
        // Worth logging loudly. A persistent disagreement means either a forged
        // callback or a gateway bug, and both need a human.
        this.log('warn', 'callback and status query DISAGREE — trusting the query', {
          chargeId: charge.id,
          callbackSaid: event.status,
          querySaid: status.value.status,
        });
      }
      finalStatus = status.value.status as PaymentStatus;

      // Amount check — owner's rule (2026-11-27): WHEN CONFIRMING,
      // ADD THE 3%. Yebeck reports the gross plus its own 0.3% fee,
      // not the gross alone (the pin is now 3%). Strict equality
      // against the gross mismatched EVERY paid charge and parked it
      // in manual_review instead of settling it (2026-11-27: 61
      // consecutive sweeps, 0 resolved). reportedAmountReconciles
      // accepts any reading of Yebeck's figures that adds up to the
      // gross; anything else is a genuine mismatch and must never be
      // credited on trust.
      const reportedAmount = status.value.amount?.amount;
      const reportedBasis = reportedAmount == null
        ? 'gross'
        : reportedAmountReconciles(reportedAmount, charge.amountMinor, charge.primemarketpayFeeMinorPinned, status.value.providerFeeMinor ?? null);
      if (reportedAmount != null && reportedBasis == null) {
        const reported = reportedAmount;
        const stored   = charge.amountMinor;
        const diff     = reported - stored;

        this.log('error', `AMOUNT MISMATCH — holding for review for ${charge.id}: expected ${stored} (requested ${charge.primemarketpayFeeMinorPinned != null ? stored - charge.primemarketpayFeeMinorPinned : stored}, pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}), gateway reported ${reported} (fee ${status.value.providerFeeMinor ?? 'none'})`, {
          chargeId: charge.id,
          expected: stored.toString(),
          reported: reported.toString(),
          diff: diff.toString(),
        });
        await this.deps.payments.updateChargeStatus(charge.id, 'manual_review');
        await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, 'amount mismatch');
        return { kind: 'processed', chargeId: charge.id, status: 'manual_review', ledgerWritten: false };
      }
      if (status.value.status === 'succeeded' && reportedAmount == null && p.providerKey === 'yebeck') {
        // The gateway said PAID but would not state the amount — never
        // settle that on trust at the full pinned gross (see
        // status-poller.ts: Yebeck always states the amount, so a
        // missing one is anomalous). Park it for a human to confirm
        // the figure before any credit.
        await this.moveToManualReview(charge);
        await this.deps.payments.openReviewItem({
          chargeId: charge.id,
          merchantId: charge.merchantId,
          mode: charge.mode,
          reason: 'missing_reported_amount',
          detail: `Gateway reported this charge PAID but stated no amount. Expected ${charge.amountMinor} pesewas gross — a human must confirm the figure before crediting.`,
          amountMinor: charge.amountMinor,
          providerKey: p.providerKey,
          providerRef: event.providerRef,
        });
        await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, 'missing reported amount');
        return { kind: 'processed', chargeId: charge.id, status: 'manual_review', ledgerWritten: false };
      }
    }

    // Captcha completion: Flutterwave sends a 'processing' callback with a
    // flw_ref after the customer solves the captcha. This is not a terminal
    // status — it means OTP is now required. Update next_action and stop.
    const flwRef = typeof event.metadata?.flw_ref === 'string' ? event.metadata.flw_ref : null;
    if (finalStatus === 'processing' && flwRef) {
      const nextAction = { type: 'otp_required', flw_ref: flwRef, expires_at: new Date(Date.now() + 10 * 60_000).toISOString() };
      await this.deps.payments.updateIntentNextAction(charge.intentId, nextAction).catch((err) => {
        this.log('warn', 'failed to update next_action to otp_required', { chargeId: charge.id, error: String(err) });
      });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, 'otp_required');
      this.log('info', 'captcha completed — otp now required', { chargeId: charge.id, flwRef });
      return { kind: 'processed', chargeId: charge.id, status: 'requires_action', ledgerWritten: false };
    }

    // An unresolved ambiguous charge stays ambiguous. The poller owns it.
    if (finalStatus === 'unknown') {
      if (charge.status !== 'unknown') await this.deps.payments.updateChargeStatus(charge.id, 'unknown');
      await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, 'still ambiguous');
      return { kind: 'processed', chargeId: charge.id, status: 'unknown', ledgerWritten: false };
    }

    // Settlement isolation (owner requirement, 2026-10-20). The success
    // path below settles ONLY the charge this event's own provider ref
    // resolved to in step 4 — the re-query in step 5 asked about that
    // same ref, so the money being confirmed belongs to this charge and
    // no other. But it may only settle while this charge is still
    // settleable. When the charge has already reached a terminal state
    // (failed / expired / reversed), a success arriving now must NOT
    // be applied to it: the customer's approval landed on a sibling
    // attempt from their retry stack, or the gateway is reporting a
    // ghost. Crediting here would resurrect a dead charge on the
    // strength of another attempt's payment — exactly what the owner
    // forbade. Park it as a reconciliation exception instead, in the
    // same style as the unknown-ref case in step 4: recorded against
    // the charge, no status change, no ledger credit, not retried.
    // (updateChargeStatus also refuses the move in code — this guard
    // exists so the event surfaces as a reconciliation exception
    // rather than a mere refused transition.)
    if (
      finalStatus === 'succeeded' &&
      (charge.status === 'failed' || charge.status === 'expired' || charge.status === 'reversed')
    ) {
      this.log('error', 'SUCCESS EVENT FOR TERMINAL CHARGE — reconciliation exception, not credited', {
        chargeId: charge.publicId,
        chargeStatus: charge.status,
        providerKey: p.providerKey,
        providerRef: event.providerRef,
      });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, `success event for ${charge.status} charge`);
      return { kind: 'ignored', reason: 'success event for terminal charge' };
    }

    // Customer-pays-fee charges already have their primemarketpay fee pinned at
    // creation time (see createIntentWithCharge / payments-repo.ts), computed
    // from the merchant's true net request before the charge amount was
    // grossed up. Re-deriving it here from charge.amountMinor (now the
    // grossed-up, customer-charged figure) would floor twice and can
    // undershoot the merchant's requested net by a pesewa on some amounts —
    // so when a pin exists, use it verbatim instead of recomputing.
    //
    // NOTE: gatewayMinor/reserveMinor are 0n on the pinned path BY
    // DESIGN of the owner's fee stack (2026-10-14 + 2026-10-15): the
    // pinned 3% is charged to the CUSTOMER on top, and a further 1%
    // is charged to the MERCHANT when the money comes in — deducted
    // in this settlement entry, on the requested amount. A ₵100
    // deposit therefore prompts ₵103.00 and credits ₵99.00. Pinned
    // charges price through pinnedSettlementFees (shared with the
    // status poller so the two paths can never drift).
    //
    // Unpinned charges settle through resolveSettlementFeeConfig: since
    // the 2026-10-07 fee-model change the platform takes NO commission
    // at settlement (it is charged on withdrawals instead), so the
    // primemarketpay portion is hard-coded to zero and the gateway portion to
    // the collection rate stamped on the charge at creation (the
    // admin-set rate, migration 044; 1% default for older charges) —
    // this.deps.feeConfig can no longer put a
    // platform fee into a settlement. Only the reserve withholding and
    // the fee cap still flow from config/override.
    const fees = charge.primemarketpayFeeMinorPinned != null
      ? pinnedSettlementFees(charge.amountMinor, charge.primemarketpayFeeMinorPinned, charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS)
      : calculateFees(
          charge.amountMinor,
          resolveSettlementFeeConfig(this.deps.feeConfig, await this.deps.payments.getFeeOverride(charge.merchantId), charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS),
        );

    // 6. Move the status. The database refuses illegal transitions.
    let changed = false;
    try {
      const result = await this.deps.payments.updateChargeStatus(charge.id, finalStatus, {
        settledProviderKey: p.providerKey,
        fees: finalStatus === 'succeeded' ? fees : undefined,
      });
      changed = result.changed;
    } catch (err) {
      // Almost always a re-delivered callback arriving after the charge reached
      // a terminal state. Not an error worth retrying.
      this.log('info', 'status transition refused (likely a replay)', { chargeId: charge.id, target: finalStatus, error: String(err) });
      await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id, 'transition refused');
      return { kind: 'ignored', reason: 'illegal or duplicate transition' };
    }

    // Phone blockade bookkeeping (2026-10-17): only a transition THIS
    // callback actually performed counts — replays and races lost to
    // the poller must not strike the same failure twice.
    if (changed && (finalStatus === 'succeeded' || finalStatus === 'failed' || finalStatus === 'expired')) {
      await this.deps.onChargeResolved?.(charge, finalStatus).catch(() => {});
    }

    // 7. Ledger. Only on success, and only money that actually moved.
    let ledgerWritten = false;
    if (finalStatus === 'succeeded') {
      const entry = collectionSucceeded({
        merchantId: charge.merchantId,
        currency: 'GHS',
        mode: charge.mode,
        occurredAt: new Date(p.receivedAt),
        chargeId: charge.publicId,
        grossMinor: charge.amountMinor,
        primemarketpayFeeMinor: fees.primemarketpayMinor,
        gatewayFeeMinor: fees.gatewayMinor,
        reserveMinor: fees.reserveMinor,
        providerKey: p.providerKey,
      });

      // Idempotent on `collection_succeeded:<chargeId>`, so a re-run writes
      // nothing rather than crediting twice.
      const written = await this.deps.ledger.writeEntry(entry);
      ledgerWritten = written.written;

      this.log('info', 'collection settled', {
        chargeId: charge.publicId,
        merchantId: charge.merchantId,
        grossMinor: charge.amountMinor.toString(),
        ledgerWritten,
        statusChanged: changed,
      });

      // Automated withdrawal (migration 014): queue it the instant the
      // ledger says this merchant is owed the money, never before. Only
      // fires for merchants who opted in; a no-op call otherwise. See
      // ./auto-withdrawal.ts for why this never throws out of this method.
      if (this.deps.payouts && this.deps.autoWithdraw) {
        const creditedMinor = charge.amountMinor - fees.primemarketpayMinor - fees.gatewayMinor - fees.reserveMinor;
        await queueAutoWithdrawalOnSuccess(
          this.deps.payouts,
          this.deps.autoWithdraw,
          {
            merchantId: charge.merchantId,
            chargeId: charge.id,
            chargePublicId: charge.publicId,
            mode: charge.mode,
            creditedMinor,
            currency: charge.currency,
          },
          this.log,
        );
      }

      // Auto-sweep (owner order, 2026-11-27): after the ledger
      // write, check the Yebeck float — when it reaches the
      // threshold the worker sweeps it to an admin wallet.
      // Only when THIS callback actually settled the charge.
      if (changed) {
        await this.deps.onCollectionSettled?.(charge).catch(() => {});
      }
    }

    // Tell the merchant. Emitted AFTER the ledger write, so an event never
    // announces money that is not yet recorded. Idempotent on the business
    // event, so the poller resolving the same charge emits nothing.
    if (this.deps.webhooks && (finalStatus === 'succeeded' || finalStatus === 'failed')) {
      try {
        await this.deps.webhooks.emit({
          merchantId: charge.merchantId,
          mode: charge.mode,
          eventType: finalStatus === 'succeeded' ? 'payment_intent.succeeded' : 'payment_intent.failed',
          idempotencyKey: `payment_intent.${finalStatus}:${charge.publicId}`,
          payload: paymentIntentEvent({
            eventType: finalStatus === 'succeeded' ? 'payment_intent.succeeded' : 'payment_intent.failed',
            // The real intent id and the merchant's own reference. Both come
            // from the charge row now; deriving the intent id by string
            // substitution was a guess that happened to work.
            intentPublicId: charge.intentPublicId,
            chargePublicId: charge.publicId,
            // Requested amount, not the grossed prompt total
            // (see webhookAmountMinor) — this is the figure
            // merchants credit.
            amountMinor: webhookAmountMinor(charge.amountMinor, charge.primemarketpayFeeMinorPinned),
            chargedMinor: charge.amountMinor,
            customerFeeMinor: charge.primemarketpayFeeMinorPinned ?? 0n,
            currency: charge.currency,
            reference: charge.reference,
            sequence: 1,
          }),
        });
      } catch (err) {
        // A failed emit must not fail the payment. The money is recorded; the
        // notification can be replayed from the charge record.
        this.log('error', 'failed to emit merchant webhook event', { chargeId: charge.publicId, error: String(err) });
      }
    }

    await this.deps.payments.markCallbackProcessed(rawCallbackId, charge.id);
    return { kind: 'processed', chargeId: charge.id, status: finalStatus, ledgerWritten };
  }

  /**
   * Claim, process, ack. Returns false when the queue was empty.
   *
   * A thrown error is caught and reported as a retryable failure — a worker
   * that dies on an unexpected exception stops draining the queue, and
   * callbacks pile up behind it.
   */
  async tick(): Promise<boolean> {
    const job = await this.deps.queue.claim<CallbackPayload>(QUEUES.CALLBACKS);
    if (!job) return false;

    let outcome: ProcessOutcome;
    try {
      outcome = await this.processOne(job);
    } catch (err) {
      outcome = { kind: 'failed', reason: String(err), retryable: true };
    }

    if (outcome.kind === 'failed' && outcome.retryable) {
      const result = await this.deps.queue.fail(QUEUES.CALLBACKS, job, outcome.reason);
      this.log(result === 'dead_lettered' ? 'error' : 'warn', `job ${result}`, { jobId: job.id, reason: outcome.reason });
    } else {
      // Non-retryable failures are acked too — retrying them changes nothing
      // and only delays the dead-letter. The raw_callbacks row holds the
      // evidence either way.
      await this.deps.queue.ack(QUEUES.CALLBACKS, job);
      if (outcome.kind === 'failed') {
        this.log('error', 'job failed permanently', { jobId: job.id, reason: outcome.reason });
      }
    }

    return true;
  }

  /** Drain until empty. Returns how many jobs were handled. */
  async drain(maxJobs = 100): Promise<number> {
    let n = 0;
    while (n < maxJobs && (await this.tick())) n++;
    return n;
  }

  private context(chargeId: string, externalRef?: string): ProviderContext {
    return {
      correlationId: chargeId,
      log: this.log,
      // Lets Moolre's status query use idtype:1 (our own externalref)
      // instead of idtype:2 (their returned reference) — see the comment
      // on queryStatus() in the Moolre adapter for why that matters: their
      // returned reference has been observed inconsistent/wrong on this
      // account, but our own externalref is always exactly what we sent
      // them at creation, so querying by it can never be stale or mismatched.
      ...(externalRef ? { meta: { externalref: externalRef } } : {}),
      recordAttempt: (rec) => {
        // Fire and forget: a failure to record an attempt must not fail the
        // payment. The row is diagnostic, the payment is the point.
        void this.deps.payments
          .recordAttempt({
            chargeId,
            merchantId: '',
            mode: this.deps.mode,
            providerKey: rec.providerKey,
            adapterVersion: rec.adapterVersion,
            attemptNumber: rec.attemptNumber,
            operation: rec.operation,
            providerRef: rec.providerRef,
            httpStatus: rec.httpStatus,
            latencyMs: rec.latencyMs,
            outcome: rec.outcome,
            requestBody: rec.requestBody,
            responseBody: rec.responseBody,
          })
          .catch(() => {});
      },
    };
  }
}