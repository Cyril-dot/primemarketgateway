/**
 * Reconciliation sweep — the strict net under the poller (owner
 * order, 2026-10-21: "always make sure payments that are paid are
 * marked as success and merchants credited... automatic and strict
 * polling that covers all today's transactions, and no double
 * crediting").
 *
 * The status poller only chases charges that are DUE on its backoff
 * clock, 25 at a time. That leaves holes a paid charge can sit in for
 * hours: deep in backoff (up to 12h between polls), a next_poll_at
 * cleared by a crashed run, or a charge stuck at 'created', which
 * findChargesToPoll never selects at all. This sweep ignores the
 * clock. Every few minutes it walks EVERY charge created inside its
 * window (Africa/Accra is UTC, so UTC days are local days) in three
 * passes:
 *
 *   A. STRICT RESOLVE — every non-terminal charge (created,
 *      requires_action, processing, unknown) is re-queried at the
 *      provider and fed through StatusPoller.pollOne, the one
 *      settlement pipeline: amount guard, legal transitions, the
 *      ledger's idempotency key (collection_succeeded:<charge>),
 *      merchant webhook — so a sweep settlement is
 *      indistinguishable from a callback settlement, and whichever
 *      path arrives second writes nothing. 'created' charges get a
 *      pre-step: created → succeeded is not a legal transition, so a
 *      paid one is first stepped to 'processing' and pollOne settles
 *      it from there.
 *
 *   B. TERMINAL VERIFY — every charge already marked failed/expired
 *      today is re-queried too. Terminal states are never flipped
 *      (owner rule, 2026-10-20: a failed charge must never become
 *      successful on a late signal — that is how one attempt's
 *      payment resurrects a dead sibling). If the provider says a
 *      terminal charge was actually PAID, the sweep parks it as a
 *      'paid_after_terminal' review item and logs it loudly: real
 *      money a human must release, never silent, never auto-credited.
 *
 *   C. SETTLEMENT REPAIR — every charge marked succeeded today is
 *      checked for its settlement ledger entry. A crash between the
 *      status write and the ledger write in any settlement path
 *      leaves a charge "succeeded" with the merchant never credited;
 *      the entry's idempotency key makes the repair safe to attempt
 *      blindly — writeEntry writes only when the entry is missing,
 *      priced with the same fee computation the poller uses.
 *
 * Exactly-once rests on the same anchors as the rest of the platform:
 * status transitions are guarded in the repo (the loser of a race is
 * refused), the ledger dedupes on its idempotency key, review items
 * dedupe on (charge, reason), and a settlement entry is credited
 * exactly once. The sweep adds coverage and
 * strictness, never a second way to move money.
 *
 * THE WINDOW (widened 2026-10-21, owner order: "catch up the last
 * 7 days" — the dead MojoPay doorbell had left deposits uncredited
 * since that rail went live). The resolve and repair passes cover
 * the last `windowDays` days on every run: their populations are
 * small (the poller escalates or expires non-terminal charges within
 * a day) and the repair pass is DB-only. The terminal-verify pass is
 * the expensive one — a provider query per dead charge — so it
 * covers the full window on the FIRST run after boot (the catch-up)
 * and today only after that; review items dedupe on (charge,
 * reason), so a restart's repeated catch-up cannot flood the queue.
 * Charges older than the window stay with the ordinary poller and
 * its 24h escalation — this sweep is a net, not a second poller.
 */

import type { PaymentsRepo, LedgerRepo, Mode, PaymentStatus } from '@primemarketpay/db';
import { calculateFees, resolveSettlementFeeConfig, pinnedSettlementFees, reportedAmountReconciles, DEFAULT_COLLECTION_FEE_BPS } from '@primemarketpay/db';
import { collectionSucceeded } from '@primemarketpay/ledger';
import type { PaymentProvider, ProviderContext } from '@primemarketpay/providers-contract';
import { nextBackoffSeconds, type PollableCharge, type PollerDeps, type PollOutcome, type StatusPoller } from './status-poller.js';

const PAGE_SIZE = 100;
const NON_TERMINAL: readonly PaymentStatus[] = ['created', 'requires_action', 'processing', 'unknown'];
const TERMINAL_TO_VERIFY: readonly PaymentStatus[] = ['failed', 'expired'];

export interface ReconciliationReport {
  /** Start of the covered day (UTC == Africa/Accra). */
  since: string;
  resolve: { examined: number; resolved: number; escalated: number; expired: number; stillPending: number; errors: number; manualReviewRedriven: number };
  terminalVerify: { examined: number; paidButTerminal: number; amountMismatch: number; stillTerminal: number; errors: number };
  settlementRepair: { examined: number; alreadyCredited: number; repaired: number; errors: number };
  examined: number;
}

export interface ReconciliationDeps {
  readonly payments: Pick<PaymentsRepo, 'findChargesForSweep' | 'findManualReviewMismatchCharges' | 'openReviewItem' | 'getFeeOverride' | 'updateChargeStatus' | 'schedulePoll'>;
  readonly ledger: Pick<LedgerRepo, 'entryExists' | 'writeEntry'>;
  readonly providers: Map<string, PaymentProvider>;
  readonly poller: Pick<StatusPoller, 'pollOne'>;
  readonly feeConfig: PollerDeps['feeConfig'];
  /**
   * 'all' sweeps both modes — same reason as StatusPoller.mode
   * (2026-11-27): a single-mode sweep silently never sees the other
   * mode's charges. Settlement still goes through charge.mode.
   */
  readonly mode: Mode | 'all';
  /** How many calendar days (including today) the resolve and repair
   *  passes cover, and how far the first-run terminal catch-up
   *  reaches. Default 1 (today only); production runs 7. */
  readonly windowDays?: number;
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Test seam: the sweep's clock. */
  readonly now?: () => Date;
}

type Log = NonNullable<ReconciliationDeps['log']>;

export class ReconciliationSweep {
  private readonly log: Log;
  private readonly now: () => Date;
  private terminalCatchUpDone = false;

  constructor(private readonly deps: ReconciliationDeps) {
    this.log = deps.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));
    this.now = deps.now ?? (() => new Date());
  }

  async run(): Promise<ReconciliationReport> {
    const today = this.now();
    today.setUTCHours(0, 0, 0, 0);
    const windowDays = Math.max(1, Math.floor(this.deps.windowDays ?? 1));
    const since = new Date(today);
    since.setUTCDate(since.getUTCDate() - (windowDays - 1));

    const report: ReconciliationReport = {
      since: since.toISOString(),
      resolve: { examined: 0, resolved: 0, escalated: 0, expired: 0, stillPending: 0, errors: 0, manualReviewRedriven: 0 },
      terminalVerify: { examined: 0, paidButTerminal: 0, amountMismatch: 0, stillTerminal: 0, errors: 0 },
      settlementRepair: { examined: 0, alreadyCredited: 0, repaired: 0, errors: 0 },
      examined: 0,
    };

    await this.passResolve(since, report);
    // Terminal verify: the full window once after boot (the
    // catch-up), today only on later runs — see the header.
    await this.passTerminalVerify(this.terminalCatchUpDone ? today : since, report);
    this.terminalCatchUpDone = true;
    await this.passSettlementRepair(since, report);

    report.examined = report.resolve.examined + report.terminalVerify.examined + report.settlementRepair.examined;

    if (report.terminalVerify.paidButTerminal > 0) {
      this.log('error', 'RECONCILIATION: provider reports PAID charges that are terminal locally — parked as paid_after_terminal review items, NOT auto-credited', {
        count: report.terminalVerify.paidButTerminal,
      });
    }
    if (report.settlementRepair.repaired > 0) {
      this.log('error', 'RECONCILIATION: succeeded charges were missing their settlement entry — repaired and credited', {
        count: report.settlementRepair.repaired,
      });
    }
    this.log('info', 'reconciliation sweep complete', { ...report });
    return report;
  }

  /* ---------------------------------------------------------------- *
   * Pass A — strict resolve of every non-terminal charge from today.
   * ---------------------------------------------------------------- */
  private async passResolve(since: Date, report: ReconciliationReport): Promise<void> {
    const tally = report.resolve;
    // Re-drive FIRST (2026-11-27): charges parked in manual_review by
    // an amount_mismatch escalation are NOT in NON_TERMINAL, so without
    // this they would sit parked forever after the comparison was
    // fixed — the 2 escalated in the 14:34:41 log are exactly these.
    // It runs BEFORE the non-terminal loop on purpose: a charge
    // escalated by THIS run's resolve must not be re-driven in the
    // same run (it would be counted twice and re-queried within
    // seconds); it is re-driven on the next run instead. pollOne
    // re-queries Yebeck, the corrected comparison settles the ones
    // that were paid (manual_review → succeeded is legal), and a
    // charge still genuinely mismatching re-escalates (its review
    // item dedupes, so no queue flood). Counted in the same tally,
    // with manualReviewRedriven saying how many were re-driven.
    await this.pageManualReviewMismatches(since, async (charge) => {
      tally.examined++;
      tally.manualReviewRedriven++;
      this.log('info', `reconciliation: re-driving manual_review amount_mismatch charge ${charge.publicId}`, { chargeId: charge.publicId });
      try {
        const outcome = await this.deps.poller.pollOne(charge);
        switch (outcome.kind) {
          case 'resolved': tally.resolved++; break;
          case 'escalated': tally.escalated++; break;
          case 'expired': tally.expired++; break;
          case 'still_pending': tally.stillPending++; break;
          case 'error': tally.errors++; break;
        }
      } catch (err) {
        tally.errors++;
        this.log('error', `reconciliation: charge check failed for ${charge.publicId}: ${String(err)}`, { chargeId: charge.publicId, error: String(err) });
      }
    });
    for (const status of NON_TERMINAL) {
      await this.page(since, status, async (charge) => {
        tally.examined++;
        try {
          const outcome = charge.status === 'created'
            ? await this.resolveCreated(charge)
            : await this.deps.poller.pollOne(charge);
          switch (outcome.kind) {
            case 'resolved': tally.resolved++; break;
            case 'escalated': tally.escalated++; break;
            case 'expired': tally.expired++; break;
            case 'still_pending': tally.stillPending++; break;
            case 'error': tally.errors++; break;
          }
        } catch (err) {
          // One bad charge must never stop the sweep.
          // The charge id AND the error ride in the message itself — a
          // failure with no cause in the visible log line is a bug in
          // itself (2026-11-27: 3–4 "charge check failed" per sweep
          // with no cause attached, so the break stayed unidentified
          // for 40 minutes).
          tally.errors++;
          this.log('error', `reconciliation: charge check failed for ${charge.publicId}: ${String(err)}`, { chargeId: charge.publicId, error: String(err) });
        }
      });
    }
  }

  /** Keyset-page through manual_review charges with an open amount_mismatch item, oldest first. */
  private async pageManualReviewMismatches(since: Date, fn: (charge: PollableCharge) => Promise<void>): Promise<void> {
    let after: { createdAt: Date; id: string } | null = null;
    for (;;) {
      const rows = await this.deps.payments.findManualReviewMismatchCharges(this.deps.mode, since, after, PAGE_SIZE);
      if (rows.length === 0) return;
      for (const row of rows) {
        after = { createdAt: row.createdAt, id: row.id };
        await fn(row);
      }
      if (rows.length < PAGE_SIZE) return;
    }
  }

  /**
   * A charge still at 'created' that HAS a provider attempt never
   * made it to requires_action — and created → succeeded is not a
   * legal transition, so pollOne cannot settle it directly. Ask the
   * provider once here: paid steps the charge to 'processing' and
   * pollOne settles it through the normal pipeline; failed goes to
   * pollOne too (created → failed is legal); anything still pending
   * just backs off — pollOne's own writes for a 'created' charge
   * (unknown-marking, manual_review) would be illegal transitions,
   * so pending states are handled locally.
   *
   * A 'created' charge with NO provider attempt is the normal
   * deferred state (Yebeck initiation is deferred to checkout — no
   * prompt sent yet, no debit possible): there is nothing to ask the
   * gateway, and opening a review item for it would spam one per
   * abandoned checkout. It is counted still-pending and left alone.
   */
  private async resolveCreated(charge: PollableCharge): Promise<PollOutcome> {
    const providerRef = charge.providerRef;
    if (!providerRef) {
      return { kind: 'still_pending', nextPollInSeconds: nextBackoffSeconds(charge.pollAttempts) };
    }
    const provider = this.deps.providers.get(charge.providerKey as string);
    if (!provider) {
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

    const result = await provider.queryCollectionStatus(providerRef, this.contextFor(charge));
    if (!result.ok) {
      const wait = nextBackoffSeconds(charge.pollAttempts);
      await this.deps.payments.schedulePoll(charge.id, wait, charge.pollAttempts + 1);
      return { kind: 'still_pending', nextPollInSeconds: wait };
    }

    const reported = result.value.status;
    if (reported === 'succeeded') {
      // Owner's rule (2026-11-27): when confirming, ADD the 3% —
      // Yebeck reports the gross plus its 0.3% fee, not the gross alone. See
      // reportedAmountReconciles: a figure that adds up to the gross
      // settles; anything else is parked for a human.
      const reportedAmount = result.value.amount?.amount;
      const reportedBasis = reportedAmount == null
        ? 'gross'
        : reportedAmountReconciles(reportedAmount, charge.amountMinor, charge.primemarketpayFeeMinorPinned, result.value.providerFeeMinor ?? null);
      if (reportedAmount != null && reportedBasis == null) {
        // Never step a mismatched charge toward settlement. Park it
        // for a human with the same reason the settlement paths use.
        await this.deps.payments.openReviewItem({
          chargeId: charge.id,
          merchantId: charge.merchantId,
          mode: charge.mode,
          reason: 'amount_mismatch',
          detail: `Expected ${charge.amountMinor} pesewas (requested ${charge.primemarketpayFeeMinorPinned != null ? charge.amountMinor - charge.primemarketpayFeeMinorPinned : charge.amountMinor}, pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}), gateway reported ${reportedAmount} (fee ${result.value.providerFeeMinor ?? 'none'}). Charge stuck at 'created'.`,
          amountMinor: charge.amountMinor,
          providerKey: charge.providerKey ?? undefined,
          providerRef: charge.providerRef ?? undefined,
        });
        await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
        return { kind: 'escalated', reason: 'amount_mismatch' };
      }
      if (reportedAmount == null && charge.providerKey === 'yebeck') {
        // The gateway said PAID but would not state the amount —
        // never step that toward settlement on trust at the full
        // pinned gross. Bridge to manual_review the legal way
        // (created → processing → unknown → manual_review) and let
        // a human confirm the figure first.
        const toProcessing = await this.deps.payments.updateChargeStatus(charge.id, 'processing');
        if (!toProcessing.changed) return { kind: 'error', reason: 'already resolved' };
        const toUnknown = await this.deps.payments.updateChargeStatus(charge.id, 'unknown');
        if (!toUnknown.changed) return { kind: 'error', reason: 'already resolved' };
        await this.deps.payments.updateChargeStatus(charge.id, 'manual_review');
        await this.deps.payments.openReviewItem({
          chargeId: charge.id,
          merchantId: charge.merchantId,
          mode: charge.mode,
          reason: 'missing_reported_amount',
          detail: `Gateway reported this charge PAID but stated no amount. Expected ${charge.amountMinor} pesewas gross — a human must confirm the figure before crediting. Charge stuck at 'created'.`,
          amountMinor: charge.amountMinor,
          providerKey: charge.providerKey ?? undefined,
          providerRef: charge.providerRef ?? undefined,
        });
        await this.deps.payments.schedulePoll(charge.id, null, charge.pollAttempts + 1);
        return { kind: 'escalated', reason: 'missing_reported_amount' };
      }
      await this.deps.payments.updateChargeStatus(charge.id, 'processing');
      return this.deps.poller.pollOne({ ...charge, status: 'processing' });
    }
    if (reported === 'failed') {
      return this.deps.poller.pollOne(charge);
    }
    const wait = nextBackoffSeconds(charge.pollAttempts);
    await this.deps.payments.schedulePoll(charge.id, wait, charge.pollAttempts + 1);
    return { kind: 'still_pending', nextPollInSeconds: wait };
  }

  /* ---------------------------------------------------------------- *
   * Pass B — re-verify terminal charges (full window on the first
   * run after boot, today after that). Never flips one; a paid one
   * becomes a loud review item instead.
   * ---------------------------------------------------------------- */
  private async passTerminalVerify(since: Date, report: ReconciliationReport): Promise<void> {
    const tally = report.terminalVerify;
    for (const status of TERMINAL_TO_VERIFY) {
      await this.page(since, status, async (charge) => {
        tally.examined++;
        try {
          // A terminal charge with no provider reference cannot be
          // re-verified against the gateway at all — park it for a
          // human instead of silently counting it as an error.
          if (!charge.providerRef) {
            tally.errors++;
            await this.deps.payments.openReviewItem({
              chargeId: charge.id,
              merchantId: charge.merchantId,
              mode: charge.mode,
              reason: 'missing_provider_ref',
              detail: `Charge is ${charge.status} locally but no provider reference was ever recorded, so the terminal state cannot be re-verified against the gateway.`,
              amountMinor: charge.amountMinor,
              providerKey: charge.providerKey ?? undefined,
              providerRef: undefined,
            });
            return;
          }
          const provider = this.deps.providers.get(charge.providerKey as string);
          if (!provider) { tally.errors++; return; }
          const result = await provider.queryCollectionStatus(charge.providerRef, this.contextFor(charge));
          if (!result.ok) { tally.errors++; return; }
          if (result.value.status !== 'succeeded') { tally.stillTerminal++; return; }
          // Owner's rule (2026-11-27): when confirming, ADD the 3%.
          // A terminal charge whose reported amount reconciles to the
          // gross is paid-but-terminal (parked, never flipped); a
          // figure that reconciles to nothing is a genuine mismatch.
          const reportedAmount = result.value.amount?.amount;
          const reportedBasis = reportedAmount == null
            ? 'gross'
            : reportedAmountReconciles(reportedAmount, charge.amountMinor, charge.primemarketpayFeeMinorPinned, result.value.providerFeeMinor ?? null);
          if (reportedAmount != null && reportedBasis == null) {
            tally.amountMismatch++;
            await this.deps.payments.openReviewItem({
              chargeId: charge.id,
              merchantId: charge.merchantId,
              mode: charge.mode,
              reason: 'amount_mismatch',
              detail: `Charge is ${charge.status} locally; gateway reports it PAID at ${reportedAmount} pesewas (fee ${result.value.providerFeeMinor ?? 'none'}), expected ${charge.amountMinor} (requested ${charge.primemarketpayFeeMinorPinned != null ? charge.amountMinor - charge.primemarketpayFeeMinorPinned : charge.amountMinor}, pin ${charge.primemarketpayFeeMinorPinned ?? 'none'}).`,
              amountMinor: charge.amountMinor,
              providerKey: charge.providerKey ?? undefined,
              providerRef: charge.providerRef ?? undefined,
            });
            return;
          }
          tally.paidButTerminal++;
          await this.deps.payments.openReviewItem({
            chargeId: charge.id,
            merchantId: charge.merchantId,
            mode: charge.mode,
            reason: 'paid_after_terminal',
            detail: `Gateway reports this charge PAID (${charge.amountMinor} pesewas) but it is ${charge.status} locally. Parked by the never-flip-terminal rule — a human must confirm the money is this charge's before crediting.`,
            amountMinor: charge.amountMinor,
            providerKey: charge.providerKey ?? undefined,
            providerRef: charge.providerRef ?? undefined,
          });
          this.log('error', 'RECONCILIATION: paid charge is terminal locally — parked for a human, not credited', {
            chargeId: charge.publicId,
            localStatus: charge.status,
            amountMinor: charge.amountMinor.toString(),
            providerRef: charge.providerRef,
          });
        } catch (err) {
          tally.errors++;
          this.log('error', 'reconciliation: terminal verify failed', { chargeId: charge.publicId, error: String(err) });
        }
      });
    }
  }

  /* ---------------------------------------------------------------- *
   * Pass C — a succeeded charge in the window must have its
   * settlement entry. The ledger's idempotency key makes the repair
   * attempt safe.
   * ---------------------------------------------------------------- */
  private async passSettlementRepair(since: Date, report: ReconciliationReport): Promise<void> {
    const tally = report.settlementRepair;
    await this.page(since, 'succeeded', async (charge) => {
      tally.examined++;
      try {
        const key = `collection_succeeded:${charge.publicId}`;
        if (await this.deps.ledger.entryExists(key)) { tally.alreadyCredited++; return; }

        // Priced EXACTLY like the poller prices a settlement (see
        // status-poller.ts): the pinned customer fee when the charge
        // carries one, the standard settlement config otherwise.
        const fees = charge.primemarketpayFeeMinorPinned != null
          ? pinnedSettlementFees(charge.amountMinor, charge.primemarketpayFeeMinorPinned, charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS)
          : calculateFees(
              charge.amountMinor,
              resolveSettlementFeeConfig(this.deps.feeConfig, await this.deps.payments.getFeeOverride(charge.merchantId), charge.collectionFeeBpsPinned ?? DEFAULT_COLLECTION_FEE_BPS),
            );
        const entry = collectionSucceeded({
          merchantId: charge.merchantId,
          currency: 'GHS',
          mode: charge.mode,
          occurredAt: this.now(),
          chargeId: charge.publicId,
          grossMinor: charge.amountMinor,
          primemarketpayFeeMinor: fees.primemarketpayMinor,
          gatewayFeeMinor: fees.gatewayMinor,
          reserveMinor: fees.reserveMinor,
          // The float scope is the gateway that settled it. A charge
          // that reached 'succeeded' with neither a settled key nor an
          // attempt row has no known gateway — the unscoped float ('')
          // is the ledger's own default for that, and it only affects
          // which float account the entry debits, never the merchant's
          // credit.
          providerKey: charge.settledProviderKey ?? charge.providerKey ?? '',
        });
        const written = await this.deps.ledger.writeEntry(entry);
        if (written.written) {
          tally.repaired++;
          this.log('error', 'RECONCILIATION: repaired a missing settlement — merchant credited now', {
            chargeId: charge.publicId,
            amountMinor: charge.amountMinor.toString(),
          });
        } else {
          // Someone wrote it between the check and the write. Credited
          // exactly once, just not by us.
          tally.alreadyCredited++;
        }
      } catch (err) {
        tally.errors++;
        this.log('error', 'reconciliation: settlement repair failed', { chargeId: charge.publicId, error: String(err) });
      }
    });
  }

  /* ---------------------------------------------------------------- */

  private contextFor(charge: PollableCharge): ProviderContext {
    return {
      correlationId: charge.publicId,
      log: this.log,
      recordAttempt: () => {},
      // Same as the poller's context: lets Moolre query by OUR
      // externalref instead of their returned reference.
      meta: { externalref: charge.publicId },
    };
  }

  /** Keyset-page through one status, oldest first, until exhausted. */
  private async page(since: Date, status: PaymentStatus, fn: (charge: PollableCharge) => Promise<void>): Promise<void> {
    let after: { createdAt: Date; id: string } | null = null;
    for (;;) {
      const rows = await this.deps.payments.findChargesForSweep(this.deps.mode, since, status, after, PAGE_SIZE);
      if (rows.length === 0) return;
      for (const row of rows) {
        after = { createdAt: row.createdAt, id: row.id };
        await fn(row);
      }
      if (rows.length < PAGE_SIZE) return;
    }
  }
}
