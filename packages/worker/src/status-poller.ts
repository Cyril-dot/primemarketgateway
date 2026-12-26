/**
 * Status poller.
 *
 * Chases charges that never resolved: `unknown` after a timeout, `processing`
 * where the callback never arrived, `requires_action` where the customer walked
 * away.
 *
 * This is the counterpart to never re-issuing an ambiguous charge. Refusing to
 * retry is only safe if something eventually finds out what happened — otherwise
 * "we don't double-charge" just means "we lose payments silently instead".
 *
 * THE BACKOFF (restored 2026-11-27 — see below)
 *
 * Normal schedule: 10s, 30s, 1m, 5m, 15m, 1h, 3h, 6h, 12h, then hourly.
 * Front-loaded because most ambiguity resolves in seconds: the MNO switch
 * was slow, the callback was late. Stretched afterwards because a charge
 * unresolved at the one-hour mark is usually stuck for a human reason, and
 * hammering the gateway's status endpoint every ten seconds for a day will
 * get you rate-limited or shouted at.
 *
 * The front-loaded schedule matters: a slow first step is the
 * single biggest delay between a customer approving a prompt and
 * the merchant being credited when the webhook path is down. Do
 * not stretch the early steps to ride out a gateway throttle —
 * fix the throttle instead.
 *
 * ESCALATION
 *
 * Past ~24 hours an unresolved charge stops being an engineering problem. It
 * goes to manual_review with a row someone owns. Leaving it polling forever is
 * how a customer's debited GHS 500 quietly becomes nobody's job.
 *
 * ASK BEFORE WRITING OFF (2026-10-08)
 *
 * Expiry and escalation are decided AFTER asking the gateway, never from the
 * clock alone. A prompt approved at minute 61 is a paid charge, not an
 * expired one: if the gateway reports succeeded, the charge settles like any
 * other, however old it is. Only a gateway that still says requires_action
 * past the hour lets us expire the charge, and only a gateway that still
 * says unknown past the day lets us hand it to a human.
 */

import type { PaymentsRepo, LedgerRepo, WebhookRepo, ChargeRow, Mode, PayoutRepo } from '@primemarketpay/db';
import { calculateFees, resolveSettlementFeeConfig, pinnedSettlementFees, reportedAmountReconciles, DEFAULT_COLLECTION_FEE_BPS } from '@primemarketpay/db';
import { collectionSucceeded } from '@primemarketpay/ledger';
import { paymentIntentEvent, webhookAmountMinor } from './webhook-sender.js';
import type { PaymentProvider, ProviderContext } from '@primemarketpay/providers-contract';
import { queueAutoWithdrawalOnSuccess, type AutoWithdrawConfig } from './auto-withdrawal.js';

/** Seconds until the next poll, indexed by attempt number. Front-loaded (see header): a charge approved seconds ago is re-queried in 10s, not 60s. */
const BACKOFF_SECONDS = [10, 30, 60, 300, 900, 3_600, 10_800, 21_600, 43_200];
const TERMINAL_BACKOFF_SECONDS = 3_600;

/** Beyond this an unresolved charge becomes a human's problem. */
const ESCALATE_AFTER_MS = 24 * 60 * 60 * 1000;

/** An unpaid charge this old will never be paid; the prompt expired long ago. */
const EXPIRE_REQUIRES_ACTION_AFTER_MS = 60 * 60 * 1000;

/** OTP entry + PIN prompt window: verify 'abandoned' inside this age is still in flight. */
const ACTION_GRACE_MS = 15 * 60 * 1000;

export function nextBackoffSeconds(attempt: number): number {
  return BACKOFF_SECONDS[attempt] ?? TERMINAL_BACKOFF_SECONDS;
}

export interface PollableCharge extends ChargeRow {
  /**
   * Null when the charge has no provider attempt row yet (deferred
   * MoMo initiation, or a /momo whose attempt-row append was lost).
   * The sweeps return such charges with nulls — see the LEFT JOIN in
   * findChargesToPoll / findChargesForSweep — so pollOne must handle
   * them explicitly (missing_provider_ref review item) instead of
   * crashing on a null provider key.
   */
  providerKey: string | null;
  providerRef: string | null;
  pollAttempts: number;
  createdAt: Date;
  /** When the latest provider attempt (prompt/OTP) started. The
   * abandoned-grace window runs from HERE, not charge creation —
   * a payer may sit on a payment link long before confirming. */
  actionStartedAt?: Date | null;
}

export interface PollerDeps {
  readonly payments: PaymentsRepo;
  readonly ledger: LedgerRepo;
  readonly providers: Map<string, PaymentProvider>;
  /**
   * 'all' sweeps both modes (2026-11-27): the embedded worker runs
   * with 'all' because the host process boots in 'test' unless
   * PRIMEMARKETPAY_MODE=live is set, while real merchants create 'live'
   * charges — a single-mode sweep silently never sees the other
   * mode's charges. pollOne itself is mode-agnostic: it settles
   * through charge.mode (ledger, webhook, review items), so 'all'
   * only widens which rows the sweep looks at, never how a charge
   * is priced or recorded.
   */
  readonly mode: Mode | 'all';
  readonly feeConfig: { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null };
  /**
   * Optional, but a poller that resolves a charge without notifying the
   * merchant leaves them permanently unaware their customer paid — the
   * callback never arrived, which is why the poller had to resolve it.
   */
  readonly webhooks?: WebhookRepo;
  readonly payouts?: PayoutRepo;
  readonly autoWithdraw?: AutoWithdrawConfig;
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /**
   * Optional. Feeds terminal resolutions into the phone blockade
   * (owner decision, 2026-10-17): a charge this poller resolves
   * failed/expired strikes its number's prefix; a succeeded one
   * resets the streak. Wired by the process entry points via
   * startEmbeddedWorker; absent in tests.
   */
  readonly onChargeResolved?: (charge: PollableCharge, status: 'succeeded' | 'failed' | 'expired') => Promise<void>;
}

export type PollOutcome =
  | { kind: 'resolved'; status: 'succeeded' | 'failed'; ledgerWritten: boolean }
  | { kind: 'still_pending'; nextPollInSeconds: number }
  | { kind: 'escalated'; reason: string }
  | { kind: 'expired' }
  | { kind: 'error'; reason: string };

export class StatusPoller {
  private readonly log: NonNullable<PollerDeps['log']>;

  constructor(private readonly deps: PollerDeps) {
    this.log = deps.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));
  }

  /**
   * Move a charge to manual_review through the legal transitions.
   *
   * The transition table forbids processing → manual_review and
   * created → manual_review outright — so the direct update the
   * escalation branches used to do THREW IllegalStatusTransitionError
   * on every poll of the affected charge, the charge stalled in
   * 'processing' forever, and no review item was ever opened (the
   * 2026-11-27 stall: reconciliation "charge check failed" on every
   * sweep, poll "poll failed", 0 resolved). The legal bridge is
   * 'unknown': processing → unknown → manual_review, and created →
   * processing → unknown → manual_review; 'unknown' and
   * 'requires_action' go to manual_review directly. The intermediate
   * 'unknown' is honest here — the gateway's answer cannot be trusted
   * (wrong amount, or no answer for a day) — and the review item
   * opened by the caller says why.
   */
  private async moveToManualReview(charge: PollableCharge): Promise<void> {
    let current = charge.status;
    if (current === 'manual_review') return;
    if (current === 'created') {
      // A step that reports changed: false lost its claim to another
      // settler (see updateChargeStatus) — the charge is already
      // resolved elsewhere, so there is nothing left to escalate.
      const stepped = await this.deps.payments.updateChargeStatus(charge.id, 'processing');
      if (!stepped.changed) return;
      current = 'processing';
    }
    if (current === 'processing') {
      const stepped = await this.deps.payments.updateChargeStatus(charge.id, 'unknown');
      if (!stepped.changed) return;
      current = 'unknown';
    }
    // 'unknown' and 'requires_action' both allow manual_review directly.
    await this.deps.payments.updateChargeStatus(charge.id, 'manual_review');
  }

  async pollOne(charge: PollableCharge): Promise<PollOutcome> {
    const age = Date.now() - charge.createdAt.getTime();

    // No provider reference, no gateway question to ask: a charge
    // with no attempt row cannot be resolved by status query.
    // Give it to a human (once — openReviewItem dedupes
    // on (charge_id, reason)) instead of asking the gateway for a
    // reference it never issued, and instead of letting the caller
    // crash on a null provider key. A charge only reaches pollOne
    // once it is past 'created' (a prompt was sent or the charge was
    // moved), so a null ref here is always an anomaly, never the
    // normal deferred state.
    if (!charge.providerRef) {
      await this.deps.payments.openReviewItem({
        chargeId: charge.id,
        merchantId: charge.merchantId,
        mode: charge.mode,
        reason: 'missing_provider_ref',
        detail: `Charge is ${charge.status} but no provider attempt row (and no gateway reference) was ever recorded. The customer may have been debited — check the gateway statement by phone + amount before deciding.`,
        amountMinor: charge.amountMinor,
        providerKey: charge.providerKey ?? undefined,
        providerRef: undefined,
      });
      this.log('error', `poll failed for ${charge.publicId}: missing provider ref — no gateway query possible, review item opened`, { chargeId: charge.publicId });
      return { kind: 'error', reason: 'missing_provider_ref' };
    }

    const provider = this.deps.providers.get(charge.providerKey as string);
    if (!provider) {
      // Cannot resolve without the adapter. Escalate rather than poll forever
      // against a gateway we can no longer talk to.
      await this.deps.payments.openReviewItem({
        chargeId: charge.id,
        merchantId: charge.merchantId,
        mode: charge.mode,
        reason: 'no_adapter',
        detail: `No adapter registered for provider "${charge.providerKey}".`,
        amountMinor: charge.amountMinor,
        providerKey: charge.providerKey ?? undefined,
        providerRef: charge.providerRef ?? undefined,
      });
      return { kind: 'error', reason: `no adapter for ${charge.providerKey}` };
    }

    const ctx: ProviderContext = {
      correlationId: charge.publicId,
      log: this.log,
      recordAttempt: () => {},
      // Our own charge reference, for adapters that can query by it.
      meta: { externalref: charge.publicId },
    };
    const result = await provider.queryCollectionStatus(charge.providerRef, ctx);

    if (!result.ok) {
      // The gateway is unreachable or erroring. Back off; the charge keeps its
      // current status. Never infer failure from an unanswered question.
      const wait = nextBackoffSeconds(charge.pollAttempts);
      await this.deps.payments.schedulePoll(charge.id, wait, charge.pollAttempts + 1);
      // The charge id AND the error ride in the message itself, not
      // only in structured fields: the 2026-11-27 stall was diagnosed
      // from a pasted log where the fields were stripped, so a failure
      // with no cause in the visible line is a bug in itself.
      this.log('warn', `status query failed for ${charge.publicId}: ${result.error.code} — backing off ${wait}s`, { chargeId: charge.publicId, error: result.error.code, nextPollInSeconds: wait });
      return { kind: 'still_pending', nextPollInSeconds: wait };
    }

    const reported = result.value.status;
    const actionAge = Date.now() - (charge.actionStartedAt?.getTime() ?? charge.createdAt.getTime());
    this.log('info', `[PM-CONFIRM] verify charge=${charge.publicId} stored=${charge.status} reported=${reported} ref=${charge.providerRef} actionAgeS=${Math.round(actionAge / 1000)} attempts=${charge.pollAttempts}`, { chargeId: charge.publicId, stored: charge.status, reported });

    // Paystack verify reports 'abandoned' (canonical 'expired') for a
    // charge still waiting on the customer — send_otp code not yet
    // entered, or MoMo prompt not yet approved. Treating that as
    // final killed live OTP charges within one sweep (26 Dec 2026:
    // SMS code arrived, page flipped to failed, no PIN prompt).
    // Inside the action window it is still pending; only an old
    // abandoned charge is written off.
    if (reported === 'expired' && actionAge < ACTION_GRACE_MS) {
      // Cap the wait inside the action window: checkout re-checks
      // inflate pollAttempts every ~3s, and an uncapped backoff
      // would push the worker sweep hours out if the page closes.
      const wait = Math.min(nextBackoffSeconds(charge.pollAttempts), 15);
      await this.deps.payments.schedulePoll(charge.id, wait, charge.pollAttempts + 1);
      this.log('info', `[PM-CONFIRM] charge ${charge.publicId} verify=abandoned inside action window — still pending, not failed`, { chargeId: charge.publicId, actionAgeSeconds: Math.round(actionAge/1000) });
      return { kind: 'still_pending', nextPollInSeconds: wait };
    }

    if (reported === 'unknown' || reported === 'processing' || reported === 'requires_action') {
      // The gateway has been ASKED and the charge is still not resolved.
      // Only now may the clock write it off — a charge the gateway reports
      // succeeded never reaches this branch, however old it is.

      // A charge the customer never acted on. The gateway itself still says
      // requires_action past the hour, so the prompt is dead: expiring it
      // frees the reference and tells the merchant something definite, which
      // is better than a payment that is neither alive nor dead.
      if (reported === 'requires_action' && charge.status === 'requires_action' && age > EXPIRE_REQUIRES_ACTION_AFTER_MS) {
        await this.deps.payments.updateChargeStatus(charge.id, 'expired');
        // An unpaid prompt expiring is a failed payment — it strikes
        // the number's prefix like any other failure (2026-10-17).
        await this.deps.onChargeResolved?.(charge, 'expired').catch(() => {});
        await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
        this.log('info', 'charge expired unpaid', { chargeId: charge.publicId, ageMinutes: Math.round(age / 60_000) });
        return { kind: 'expired' };
      }

      // Ambiguous for a day, and the gateway STILL cannot say what happened.
      // Stop guessing and give it to a person. A charge already in
      // manual_review is already with a human — do not open a second
      // item for it (the re-drive calls pollOne on manual_review
      // charges; escalating them again would loop forever).
      if (reported === 'unknown' && age > ESCALATE_AFTER_MS && charge.status !== 'manual_review') {
        await this.moveToManualReview(charge);
        await this.deps.payments.openReviewItem({
          chargeId: charge.id,
          merchantId: charge.merchantId,
          mode: charge.mode,
          reason: 'ambiguous_timeout',
          detail: `Unresolved after ${Math.round(age / 3_600_000)} hours and ${charge.pollAttempts} polls. The customer may have been debited — check the gateway statement before deciding.`,
          amountMinor: charge.amountMinor,
          providerKey: charge.providerKey ?? undefined,
          providerRef: charge.providerRef ?? undefined,
        });
        await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
        this.log('error', 'AMBIGUOUS CHARGE ESCALATED — needs a human', {
          chargeId: charge.publicId,
          amountMinor: charge.amountMinor.toString(),
          providerRef: charge.providerRef,
        });
        return { kind: 'escalated', reason: 'ambiguous_timeout' };
      }

      const wait = actionAge < ACTION_GRACE_MS
        ? Math.min(nextBackoffSeconds(charge.pollAttempts), 15)
        : nextBackoffSeconds(charge.pollAttempts);
      await this.deps.payments.schedulePoll(charge.id, wait, charge.pollAttempts + 1);

      // Record the ambiguity the first time we see it, so `unknown_since` is
      // accurate for the escalation clock. A manual_review charge stays
      // manual_review — manual_review → unknown is an illegal
      // transition, and the re-drive must never throw on it.
      if (reported === 'unknown' && (charge.status === 'processing' || charge.status === 'requires_action')) {
        await this.deps.payments.updateChargeStatus(charge.id, 'unknown');
      }
      return { kind: 'still_pending', nextPollInSeconds: wait };
    }

    // Resolved. Amount check: the gateway-reported figure must
    // reconcile with the charge gross under one of the accepted
    // readings (reportedAmountReconciles). Anything else is a
    // genuine shortfall — never credit that on trust. The figures
    // ride in the log line + the review item so the next mismatch
    // is diagnosable from one line.
    const reportedAmount = result.value.amount?.amount;
    const reportedBasis = reportedAmount == null
      ? 'gross'
      : reportedAmountReconciles(reportedAmount, charge.amountMinor, charge.primemarketpayFeeMinorPinned, result.value.providerFeeMinor ?? null);
    if (reportedAmount != null && reportedBasis == null) {
      await this.moveToManualReview(charge);
      await this.deps.payments.openReviewItem({
        chargeId: charge.id,
        merchantId: charge.merchantId,
        mode: charge.mode,
        reason: 'amount_mismatch',
        detail: `Expected ${charge.amountMinor} pesewas (requested ${charge.primemarketpayFeeMinorPinned != null ? charge.amountMinor - charge.primemarketpayFeeMinorPinned : charge.amountMinor}, pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}), gateway reported ${reportedAmount} (fee ${result.value.providerFeeMinor ?? 'none'}).`,
        amountMinor: charge.amountMinor,
        providerKey: charge.providerKey ?? undefined,
        providerRef: charge.providerRef ?? undefined,
      });
      await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
      this.log('error', `AMOUNT MISMATCH on poll — escalated for ${charge.publicId}: expected ${charge.amountMinor}, gateway reported ${reportedAmount} (pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}, fee ${result.value.providerFeeMinor ?? 'none'})`, { chargeId: charge.publicId });
      return { kind: 'escalated', reason: 'amount_mismatch' };
    }
    if (reported === 'succeeded' && reportedAmount == null && charge.providerKey === 'paystack') {
      // Paystack said PAID but would not state the amount — never
      // settle that on trust at the full pinned gross. Paystack
      // always states the amount on a status read, so a missing
      // one is anomalous: park the charge for a human to confirm
      // the figure before any credit.
      await this.moveToManualReview(charge);
      await this.deps.payments.openReviewItem({
        chargeId: charge.id,
        merchantId: charge.merchantId,
        mode: charge.mode,
        reason: 'missing_reported_amount',
        detail: `Gateway reported this charge PAID but stated no amount. Expected ${charge.amountMinor} pesewas gross — a human must confirm the figure before crediting.`,
        amountMinor: charge.amountMinor,
        providerKey: charge.providerKey ?? undefined,
        providerRef: charge.providerRef ?? undefined,
      });
      await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
      this.log('error', `MISSING REPORTED AMOUNT on poll — escalated for ${charge.publicId}: gateway said succeeded but stated no amount`, { chargeId: charge.publicId });
      return { kind: 'escalated', reason: 'missing_reported_amount' };
    }
    if (reportedAmount != null && reportedBasis !== 'gross') {
      // Reconciled via the owner's rule, not strict equality — say so
      // in the log so the confirm path is visible, not silent.
      this.log('info', `amount reconciled for ${charge.publicId} via ${reportedBasis}: gateway reported ${reportedAmount}, gross ${charge.amountMinor}, pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}`, { chargeId: charge.publicId });
    }

    // Settlement fees — priced EXACTLY like the callback worker, since
    // the two settlement paths must never price a charge differently:
    // a charge carrying a pinned customer fee (every charge since the
    // 2026-10-14 customer-fee model) settles through
    // pinnedSettlementFees — the pin (the customer's 3%) plus the 1%
    // settlement deduction on the requested amount (owner's stack,
    // 2026-10-15 — settlement was 3% then, 1% now); unpinned
    // legacy charges go through
    // resolveSettlementFeeConfig (platform commission zero at
    // settlement — charged on withdrawals since 2026-10-07 — gateway
    // portion the collection rate stamped on the charge at creation,
    // admin-set since migration 044, 1% default for older charges).
    const fees = charge.primemarketpayFeeMinorPinned != null
      ? pinnedSettlementFees(charge.amountMinor, charge.primemarketpayFeeMinorPinned, charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS)
      : calculateFees(
          charge.amountMinor,
          resolveSettlementFeeConfig(this.deps.feeConfig, await this.deps.payments.getFeeOverride(charge.merchantId), charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS),
        );

    let resolutionChanged = false;
    try {
      // A charge left 'created' (prompt sent, status move lost)
      // can never settle directly — created → succeeded is
      // illegal, so confirmation spun forever on a paid charge.
      // Bridge through processing, the legal middle state.
      if (charge.status === 'created' && reported === 'succeeded') {
        await this.deps.payments.updateChargeStatus(charge.id, 'processing');
        this.log('warn', `[PM-CONFIRM] charge ${charge.publicId} was still created at settlement — bridged via processing`, { chargeId: charge.publicId });
      }
      const resolution = await this.deps.payments.updateChargeStatus(charge.id, reported === 'succeeded' ? 'succeeded' : 'failed', {
        settledProviderKey: charge.providerKey ?? undefined,
        fees: reported === 'succeeded' ? fees : undefined,
      });
      resolutionChanged = resolution.changed;
    } catch (err) {
      // The callback worker got there first. Stop polling; nothing is wrong.
      this.log('info', 'charge already resolved elsewhere', { chargeId: charge.publicId, error: String(err) });
      await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
      return { kind: 'error', reason: 'already resolved' };
    }

    // Phone blockade bookkeeping (2026-10-17): only when THIS poll
    // actually moved the charge — the loser of a race with the
    // callback worker must not strike the same failure twice.
    if (resolutionChanged) {
      await this.deps.onChargeResolved?.(charge, reported === 'succeeded' ? 'succeeded' : 'failed').catch(() => {});
    }

    let ledgerWritten = false;
    if (reported === 'succeeded') {
      // Same idempotency key the callback worker would use, so whichever
      // arrives second writes nothing.
      const entry = collectionSucceeded({
        merchantId: charge.merchantId,
        currency: 'GHS',
        mode: charge.mode,
        occurredAt: new Date(),
        chargeId: charge.publicId,
        grossMinor: charge.amountMinor,
        primemarketpayFeeMinor: fees.primemarketpayMinor,
        gatewayFeeMinor: fees.gatewayMinor,
        reserveMinor: fees.reserveMinor,
        // Non-null here: the missing-ref guard at the top of pollOne
        // returns before any settlement path is reached.
        providerKey: charge.providerKey as string,
      });
      const written = await this.deps.ledger.writeEntry(entry);
      ledgerWritten = written.written;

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

    }

    // Notify the merchant. Same idempotency key the callback worker uses, so
    // if the callback later turns up it emits nothing.
    if (this.deps.webhooks) {
      const eventType = reported === 'succeeded' ? 'payment_intent.succeeded' : 'payment_intent.failed';
      try {
        await this.deps.webhooks.emit({
          merchantId: charge.merchantId,
          mode: charge.mode,
          eventType,
          idempotencyKey: `payment_intent.${reported === 'succeeded' ? 'succeeded' : 'failed'}:${charge.publicId}`,
          payload: paymentIntentEvent({
            eventType,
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
        // Never fail the resolution over a notification. The money is recorded.
        this.log('error', 'failed to emit merchant event from poller', { chargeId: charge.publicId, error: String(err) });
      }
    }

    await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);

    this.log('info', `[PM-CONFIRM] resolved charge=${charge.publicId} status=${reported} ledgerWritten=${ledgerWritten} changed=${resolutionChanged}`, {
      chargeId: charge.publicId,
      status: reported,
      afterAttempts: charge.pollAttempts + 1,
      ledgerWritten,
    });

    return { kind: 'resolved', status: reported === 'succeeded' ? 'succeeded' : 'failed', ledgerWritten };
  }

  /** One sweep. Returns how many charges were examined. */
  async sweep(limit = 25): Promise<{ examined: number; resolved: number; escalated: number }> {
    const due = await this.deps.payments.findChargesToPoll(this.deps.mode, limit);
    let resolved = 0;
    let escalated = 0;

    for (const charge of due) {
      try {
        const outcome = await this.pollOne(charge);
        if (outcome.kind === 'resolved') resolved++;
        if (outcome.kind === 'escalated') escalated++;
      } catch (err) {
        // One bad charge must not stop the sweep. Back it off and move on.
        // The charge id AND the error ride in the message itself — see
        // the note on the status-query warn above.
        this.log('error', `poll failed for ${charge.publicId}: ${String(err)}`, { chargeId: charge.publicId, error: String(err) });
        await this.deps.payments
          .schedulePoll(charge.id, nextBackoffSeconds(charge.pollAttempts), charge.pollAttempts + 1)
          .catch(() => {});
      }
    }

    return { examined: due.length, resolved, escalated };
  }
}
