/**
 * Payout dispatcher.
 *
 * Takes payouts sitting at `approved` — whether an admin approved them by
 * hand (migration 008) or auto-withdrawal queued them straight there
 * (migration 014) — and actually sends them to a gateway.
 *
 * AUTOMATIC RE-DRIVE (owner order, 2026-11-27 — the ≥ GH₵1,000
 * approval lock is REMOVED): the sweep ALSO takes payouts parked as
 * `requested` / `pending_approval` by the old lock — including the
 * GH₵1,400 one from 20:57:49 — and sends them on the very next sweep
 * with NO owner action and NO separate manual re-drive step. The
 * worker loop runs this sweep every 60 seconds, so a pending payout
 * goes out within a minute of the deploy, not when someone clicks
 * anything. The only rows the sweep never touches are legacy
 * 'manual' ones (see below) and rows held by the pause / daily-cap
 * gates, which drain on their own once the hold lifts.
 *
 * `scheduled_for` is the only thing that decides WHEN a given approved
 * payout is eligible:
 *
 *   NULL           dispatch on the very next sweep — the existing
 *                  behaviour for gateway payouts (see
 *                  payouts_due_for_dispatch in migration 014
 *                  for the gap this closes).
 *   future instant held until then — how auto-withdrawal batches at the
 *                  nightly cutoff. Money is credited to the merchant's
 *                  payable balance and a payout row exists the moment a
 *                  charge succeeds; nothing calls a gateway until this
 *                  timestamp passes.
 *
 * Legacy 'manual' rows are the exception to all of the above: a row
 * stamped provider_key 'manual' (the Payteller era, when there was
 * no payout endpoint and the admin paid outside PrimeMarket Pay) is NEVER
 * dispatched. dispatchOne skips such a row at the top, recording
 * nothing, and findDueForDispatch excludes them from the sweep
 * outright. No new manual row can be created — the manual path was
 * removed with Payteller (owner order, 2026-11-27) and Yebeck
 * disbursements go through the normal approved → dispatch path.
 *
 * Same posture as every other money-moving call in this codebase: NEVER
 * retry a dispatch blind. A timeout means we don't know whether the
 * disbursement went out, so the payout is moved to `unknown` — never
 * silently re-sent, never marked failed — if the send itself failed to
 * complete, and moved to `unknown` — never silently re-sent — if the
 * provider accepted it but a later status check can't confirm the
 * outcome.
 *
 * TERMINAL FAILURE — TWO STRIKES (owner order, 2026-11-27, refined
 * the same evening: "when the sweep runs and a payout fails, check
 * it AGAIN on the next sweep. If the error is still there on that
 * second check, THEN reject it and mark the payout as failed").
 * A single failed sweep NEVER marks a payout failed. The first
 * terminal refusal (dead number, validation, insufficient float, a
 * 2xx that reports the disbursement itself failed) is recorded as
 * strike 1 and the payout stays `approved`, so the very next sweep
 * (~60s later) checks it again. Only the SAME error twice running
 * flips it to `failed` with the reason (failBeforeDispatch) — the
 * merchant is told on their Settlements page (failed row + reason)
 * and by the payout_failed notice, and the admin sees it on the
 * admin payouts page + the Overview needs-attention count, and
 * re-drives it by hand (a new disburse). A failed payout is
 * terminal: findDueForDispatch never picks it up again. No ledger
 * entry is written on this path — nothing was debited, so there is
 * nothing to reverse (failPayout's reversal belongs to the
 * post-acceptance path only; routing a pre-dispatch failure through
 * it would credit money that never left).
 *
 * TIMEOUT / UNKNOWN is not an error for this rule: a timed-out send
 * or an unmapped provider error never accrues a strike and is never
 * marked failed — it moves to `unknown`, where it is re-queried
 * (pollProcessing keeps asking the gateway about every unknown row
 * that carries a reference) and otherwise waits for the admin to
 * resolve it after checking the gateway. Never blind-retried: the
 * adapter transmits no idempotency key or merchant reference on the
 * disbursement call, so re-issuing a timed-out send could pay
 * twice.
 *
 * TRANSIENT failure (429 / 5xx / unreachable — PROVIDER_UNAVAILABLE):
 * the provider refused before processing, so the payout stays
 * `approved` and retries after an exponential backoff. This is the
 * one failure that does NOT mark failed: it will succeed on its own
 * once the throttle / outage passes.
 *
 * The one exception (2026-10-26, the 429 fix): a rate-limit rejection
 * means the provider refused the request before processing it, so
 * nothing left and a retry is safe — but only after an exponential
 * backoff (scheduled_for is pushed out, capped at 15 minutes) and only
 * paced, never burst: the sweep waits between dispatches and stops at
 * once on a 429 instead of feeding every due payout into the throttle.
 *
 * DAILY DISPATCH CAP (2026-10-30, BluPay's 1000/day merchant limit):
 * dispatchOne holds — skipped, nothing recorded — once the count of
 * distinct payouts attempted today (Ghana day = UTC date) reaches
 * dailyDispatchCap (default 800, leaving headroom for collections,
 * which share the quota). The sweep breaks on the first cap skip, so
 * held payouts stay approved and due for the next day. The count is
 * distinct payouts, not raw provider requests (see
 * countDispatchedSince), so this is a soft guard; the BluPay limit
 * raise is still the real fix for volume above the quota.
 *
 * PAYOUTS PAUSE (migration 028; owner order, 2026-10-27 — the
 * dispatcher gate moved here from the withdrawals switch, so the
 * two can be opened and closed independently): when
 * platform_settings.payouts_enabled is false, the dispatcher sends
 * NOTHING to merchants — the sweep holds merchant rows and the
 * in-request instant dispatch holds. Approved payouts wait out the
 * pause (no failure recorded, no schedule touched) and go out on
 * the first sweep after the pause lifts. "Open payout but not
 * withdrawals" is payouts=true with withdrawals=false: the approved
 * queue drains while no new requests come in. What the pause still
 * does NOT touch: approving, rejecting or marking a payout paid
 * (human decisions), and resolving payouts already processing at a
 * gateway (that money is already in flight).
 *
 * ADMIN BYPASS (owner order, 2026-11-28): rows with source
 * 'admin_withdrawal' — the admin taking their own money from the
 * float through the Withdraw tab — send straight through the pause,
 * on the instant path and on the sweep. The pause gates platform
 * payouts to merchants only, never the admin's own withdrawal.
 *
 * DISPATCH CLAIM (migrations 038 + 040; owner order, 2026-11-27 —
 * blocks against double-sending, like ShinobiPay). A payout is
 * dispatched only after ONE atomic claim: a single UPDATE flips
 * the row from a dispatchable status to `processing`, stamps the
 * lease (5-minute expiry covers a crash) and records the attempt
 * — all in the same step. Only the first caller wins; the 60s
 * sweep and the in-request instant dispatch both call dispatchOne
 * for the same approved rows and interleave at every await, but
 * the second sees 'held' and skips the row, and while it is
 * `processing` findDueForDispatch cannot return it at all.
 * Yebeck takes no reference or idempotency key on a disbursement,
 * so the claim is the only thing stopping two sends: the gateway
 * cannot dedupe for us. A caller that finds the row already
 * claimed skips it; a pre-migration database degrades to the old
 * unclaimed flow (provider call, then markProcessing) with a loud
 * log line naming the migration. When the provider refuses before
 * any money moved, the claim is released (back to `approved`, due
 * for the next sweep); when the outcome is unknown, the row goes
 * to `unknown` and is never re-sent — pollProcessing re-queries
 * it by provider_ref, and a row with no reference at all is
 * recovered by findStrandedDispatches below.
 *
 * LEDGER WRITES
 *
 * This is the ONLY place that writes ledger entries for payouts. The rule
 * is the same as for collections: money moves when the gateway confirms it,
 * not when a human clicks approve. Specifically:
 *
 *   payoutInitiated  — written immediately after markProcessing(), once the
 *                      gateway has accepted the disbursement request. Debits
 *                      merchant_payable so the balance reflects money that
 *                      has left (or is leaving). Idempotent on payout public
 *                      id, so a duplicate callback cannot double-debit.
 *
 *   payoutFailed     — written inside markFailed() if the gateway later
 *                      rejects the disbursement. Reverses the initiation
 *                      entry exactly, commission included, so the merchant
 *                      is made whole with no manual adjustment.
 *
 * Nothing else in this codebase should write payout ledger entries.
 * (The amount-approval step was removed 2026-11-27 — no payout
 * waits on an admin any more — so there is no authorisation step
 * left that could touch the ledger either.)
 */

import { randomUUID } from 'node:crypto';
import type { LedgerRepo, PayoutRepo, DispatchablePayout, Mode } from '@primemarketpay/db';
import { providerSendFeeMinor, resolveGatewayKey } from '@primemarketpay/db';
import type { PaymentProvider, ProviderContext, Network } from '@primemarketpay/providers-contract';
import { money } from '@primemarketpay/providers-contract';
import { payoutInitiated, payoutFailed, payoutAccountDisbursed, payoutAccountDisbursementFailed, adminWithdrawalDisbursed, adminWithdrawalFailed } from '@primemarketpay/ledger';

export interface PayoutDispatcherDeps {
  readonly payouts: PayoutRepo;
  readonly ledger: LedgerRepo;
  readonly providers: Map<string, PaymentProvider>;
  /**
   * 'all' sweeps both modes (2026-11-27): same silent stall as the
   * charge poller — the host boots in 'test' unless
   * PRIMEMARKETPAY_MODE=live, while real payouts are 'live'. Dispatch
   * itself is per-payout (payout.mode prices the ledger); 'all'
   * only widens which rows the sweep looks at. Side effect: the
   * daily dispatch cap then counts test + live dispatches together
   * — the cap guards the provider's daily quota, which is
   * mode-blind.
   */
  readonly mode: Mode | 'all';
  /** Used when a payout carries no provider_key of its own (manual payouts predate that column). */
  readonly defaultProviderKey: string;
  /**
   * The active-gateway toggle (migration 027), read per dispatch:
   * a payout with no recorded provider routes to the active gateway
   * when registered, else the default. A payout WITH a recorded
   * provider (a pin, or the gateway that already accepted it) always
   * keeps it — a flip never reroutes in-flight work. Absent → the
   * default always wins, exactly the pre-toggle behaviour.
   */
  readonly getActiveGatewayKey?: () => Promise<string | null>;
  /**
   * The payouts pause (migration 028), read per dispatch:
   * when true, the dispatcher sends NOTHING — the sweep and the
   * in-request instant dispatch both hold, and approved payouts
   * wait out the pause instead of going out. A pause-skip records
   * NO failure and touches NO scheduling: the payout stays
   * approved and due, so the first sweep after the pause lifts
   * sends it normally. Absent → never paused, exactly the
   * pre-change behaviour. This switch is INDEPENDENT of the
   * withdrawals switch (migration 017): withdrawals gates new
   * requests, this gates sending — payouts can be open while
   * withdrawals are paused, and vice versa. Polling
   * already-processing payouts is NOT gated (that money is already
   * in flight; resolving it is bookkeeping, not a new send), and
   * neither is an admin's approve / reject / mark-paid — those
   * stay human decisions.
   */
  readonly payoutsPaused?: () => Promise<boolean>;
  /**
   * Paystack payouts toggle (migration 043), read per dispatch:
   * when the resolved rail is Paystack and the toggle is off, the
   * payout HOLDS (skipped, nothing recorded) — never rerouted to
   * another gateway. Absent → enabled.
   */
  readonly paystackPayoutsEnabled?: () => Promise<boolean>;
  /**
   * The provider send fee for a dispatch, in minor units, DEDUCTED
   * from the sent amount (MojoPay move-fee pass-through; owner
   * correction 2026-10-20 — the provider is instructed to send
   * net − fee and the funding account is debited exactly the net).
   * Defaults to @primemarketpay/db's providerSendFeeMinor
   * (MOJOPAY_MOVE_FEE_BPS, default 150, on the MojoPay rail;
   * hard-coded 150 on BluPay; 0 on any other rail).
   */
  readonly sendFeeMinorFor?: (providerKey: string, sentMinor: bigint) => bigint;
  /**
   * Pacing between consecutive dispatches inside one sweep (2026-10-26,
   * the 429 permanent fix): a sweep used to fire every due payout
   * back-to-back, and a burst of BluPay cashouts inside seconds is
   * exactly what trips the provider's rate limit. Default 2000ms —
   * 25 payouts take ~50s a sweep instead of ~2s. Overridable for
   * tests and for tuning if a provider's limit turns out tighter.
   */
  readonly dispatchIntervalMs?: number;
  /**
   * Daily dispatch cap (2026-10-30, BluPay's 1000/day merchant limit):
   * the sweep sends at most this many distinct payouts per Ghana day,
   * then holds the rest for tomorrow instead of firing them into an
   * exhausted quota. Default 800, keeping headroom for collections,
   * which share the same BluPay quota but are customer-initiated and
   * cannot be queued here. 0 disables the cap. The count is distinct
   * payouts attempted today (see countDispatchedSince), so it is a
   * soft guard, not an exact meter of provider requests.
   */
  readonly dailyDispatchCap?: number;
  /** Injectable clock for tests; defaults to a real setTimeout sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export type DispatchOutcome =
  | { kind: 'sent'; status: 'processing' | 'succeeded' }
  | { kind: 'failed'; reason: string; rateLimited?: boolean }
  | { kind: 'unknown'; reason: string }
  | { kind: 'skipped'; reason: string };

const NETWORKS: readonly Network[] = ['MTN', 'TELECEL', 'AIRTELTIGO'];

export class PayoutDispatcher {
  private readonly log: NonNullable<PayoutDispatcherDeps['log']>;
  private readonly dispatchIntervalMs: number;
  private readonly dailyDispatchCap: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PayoutDispatcherDeps) {
    this.log = deps.log ?? ((level, msg, fields) => console.log(JSON.stringify({ level, msg, ...fields })));
    this.dispatchIntervalMs = deps.dispatchIntervalMs ?? 2000;
    this.dailyDispatchCap = deps.dailyDispatchCap ?? 800;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Start of the current Ghana day: UTC midnight — Accra has no DST. */
  private ghanaDayStart(now = new Date()): Date {
    const d = new Date(now);
    d.setUTCHours(0, 0, 0, 0);
    return d;
  }

  /**
   * True when today's distinct-payout dispatch count has hit the cap.
   * Fails open on any error (a broken count query must never block
   * all payouts), and is a no-op where the repo predates
   * countDispatchedSince (older test fakes) — the real PayoutRepo
   * always carries it.
   */
  private async dailyCapReached(): Promise<boolean> {
    if (this.dailyDispatchCap <= 0) return false;
    if (typeof this.deps.payouts.countDispatchedSince !== 'function') return false;
    try {
      const n = await this.deps.payouts.countDispatchedSince(this.deps.mode, this.ghanaDayStart());
      if (n >= this.dailyDispatchCap) {
        this.log('info', 'payout dispatch held — daily dispatch cap reached', { dispatchedToday: n, cap: this.dailyDispatchCap });
        return true;
      }
      return false;
    } catch (err) {
      this.log('warn', 'daily dispatch cap check failed — failing open', { error: String(err) });
      return false;
    }
  }

  /**
   * A provider rejection that means "try again later, nothing was sent":
   * HTTP 429, surfaced by the BluPay/MojoPay adapters inside the message
   * (`BluPay payout rejected: HTTP 429`), or the shared client's
   * PROVIDER_UNAVAILABLE (429 / 5xx / unreachable on a returned error).
   * A 429 is a pre-processing refusal — the request never ran — so a
   * backoff-scheduled retry is safe. This is deliberately NOT the
   * timeout case: a timeout throws AMBIGUOUS (outcome unknown) and is
   * never blind-retried, by the rule at the top of this file.
   */
  private isRateLimited(error: { code: string; message: string }): boolean {
    return error.code === 'PROVIDER_UNAVAILABLE' || /\b429\b/.test(error.message);
  }

  /**
   * Classify a failed initiatePayout by what it proves about the money.
   *
   *   terminal   — the provider (or our own validation) definitively
   *                refused BEFORE any money moved, and retrying the
   *                identical request cannot succeed: the input, the
   *                float, or the credentials have to change first.
   *                Mark `failed`, tell the admin, stop retrying.
   *   transient  — PROVIDER_UNAVAILABLE (429 / 5xx / unreachable):
   *                refused before processing. Stays `approved`,
   *                retries after backoff.
   *   ambiguous  — AMBIGUOUS (timeout), UNKNOWN, DUPLICATE_REFERENCE,
   *                or a PROVIDER_ERROR the mapper could not place:
   *                money MAY have moved, or the first attempt may
   *                still be live. Never failed, never blind-retried —
   *                moved to `unknown` for a human to resolve.
   *
   * The one PROVIDER_ERROR that IS terminal: a 2xx response that
   * reports the disbursement itself failed at initiation (Yebeck
   * accepted the request and answered failed — see the adapter).
   * A 2xx that returns no reference is AMBIGUOUS in the adapter, so
   * it never reaches this branch as PROVIDER_ERROR.
   */
  private classifyInitiateError(error: { code: string; message: string; httpStatus?: number }): 'terminal' | 'transient' | 'ambiguous' {
    switch (error.code) {
      case 'AMBIGUOUS':
      case 'UNKNOWN':
      case 'DUPLICATE_REFERENCE':
        return 'ambiguous';
      case 'PROVIDER_UNAVAILABLE':
        return 'transient';
      case 'PROVIDER_ERROR':
        return error.httpStatus != null && error.httpStatus >= 200 && error.httpStatus < 300 ? 'terminal' : 'ambiguous';
      default:
        // VALIDATION_REJECTED, INVALID_NUMBER, WRONG_NETWORK,
        // LIMIT_EXCEEDED, INSUFFICIENT_FUNDS, CUSTOMER_DECLINED,
        // CUSTOMER_TIMEOUT, AUTH_ERROR: refused before money moved.
        return 'terminal';
    }
  }

  /**
   * One strike of the two-strike rule (owner order, 2026-11-27,
   * refined): record a terminal refusal against the row and return
   * the strike count — 1 on a first strike, 2+ when the SAME error
   * has now refused twice running. A first strike only records:
   * the payout stays dispatchable and the next sweep checks it
   * again. A different error code resets the count to 1 (a new
   * error gets its own first strike). The CALLER marks the payout
   * failed (failBeforeDispatch) when the count reaches 2 — it has
   * to, because in the claimed flow the row is `processing` and the
   * fail must land from there, while a pre-claim refusal fails it
   * from `approved`.
   *
   * Returns 0 on any recording failure (pre-migration-037
   * database, where the strike columns do not exist yet): the
   * payout stays dispatchable for the next sweep and the miss is
   * logged as an error, never swallowed.
   */
  private async recordTerminalStrike(payout: DispatchablePayout, code: string, reason: string): Promise<number> {
    let strikes = 1;
    try {
      strikes = await this.deps.payouts.recordTerminalDispatchFailure(payout.id, reason, code);
    } catch (err) {
      this.log('error', 'terminal payout failure could not record its strike (migration 037 not run?) — leaving approved for the next sweep', {
        payoutId: payout.publicId, code, reason, error: String(err),
      });
      await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason).catch(() => {});
      return 0;
    }
    if (strikes >= 2) {
      this.log('error', 'payout terminal failure, second strike with the same error — marking failed', {
        payoutId: payout.publicId, code, reason, strikes,
      });
      return strikes;
    }
    this.log('warn', 'payout terminal failure, first strike — staying approved, the next sweep checks it again', {
      payoutId: payout.publicId, code, reason,
    });
    return strikes;
  }

  /**
   * Release a dispatch claim the way the two-strike rule needs:
   * back to `approved`, due for the next sweep. Used when the
   * provider refused before any money moved — terminal strike 1,
   * or transient 429 / 5xx — so the payout is retried, not
   * stranded. Best-effort by contract: on a pre-migration-040
   * database the release throws (processing -> approved was
   * illegal before it) and the row is marked `unknown` instead —
   * safe (never re-sent, human-resolvable), but the auto-retry
   * waits on the migration. The caller passes the reason so the
   * unknown row says why it is there.
   */
  private async releaseClaim(payout: DispatchablePayout, token: string, reason: string): Promise<void> {
    try {
      const released = await this.deps.payouts.releaseDispatch(payout.id, token);
      if (released) {
        this.log('info', 'payout dispatch claim released — back to approved for the next sweep', { payoutId: payout.publicId });
        return;
      }
      this.log('warn', 'payout dispatch claim release found no row to release — marking unknown', { payoutId: payout.publicId });
    } catch (err) {
      this.log('error', 'payout dispatch claim could not be released (migration 040 not run?) — marking unknown, never re-sent', {
        payoutId: payout.publicId, reason, error: String(err),
      });
    }
    await this.markDispatchUnknown(payout, `${reason} (dispatch claim could not be released — run migration 040)`);
  }

  /**
   * Mark a payout `failed` for a terminal pre-dispatch refusal
   * (owner order, 2026-11-27). No ledger entry — nothing was
   * debited, so there is nothing to reverse; the repo method only
   * flips the status, stamps the reason, and notifies the merchant.
   *
   * Falls back to the old behaviour (record the attempt, stay
   * `approved`) when the status flip itself throws — that is the
   * pre-migration-036 database, where the trigger still forbids
   * approved -> failed. The failure is logged as an error either
   * way, so a missing migration is visible, not silent.
   */
  private async failBeforeDispatch(payout: DispatchablePayout, reason: string): Promise<void> {
    try {
      const won = await this.deps.payouts.markFailedBeforeDispatch(payout.id, reason);
      if (won) {
        this.log('error', 'payout failed before dispatch — marked failed, needs an admin re-drive', {
          payoutId: payout.publicId, reason,
        });
      } else {
        this.log('info', 'payout already failed by another path — nothing to mark', {
          payoutId: payout.publicId, reason,
        });
      }
    } catch (err) {
      this.log('error', 'payout terminal failure could not be marked failed (migration 036 not run?) — leaving approved for the next sweep', {
        payoutId: payout.publicId, reason, error: String(err),
      });
      await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason).catch(() => {});
    }
  }

  /**
   * Move a payout to `unknown` for an ambiguous initiate outcome
   * (timeout, unmapped error, possible duplicate). Never failed,
   * never re-issued by the sweep — a human resolves it after
   * checking the gateway. Same migration-036 fallback as
   * failBeforeDispatch: without the trigger change the row stays
   * `approved` and the miss is logged, not swallowed.
   */
  private async markDispatchUnknown(payout: DispatchablePayout, reason: string): Promise<void> {
    try {
      await this.deps.payouts.markUnknown(payout.id, reason);
      this.log('error', 'payout dispatch outcome unknown — marked unknown, never blind-retried', {
        payoutId: payout.publicId, reason,
      });
    } catch (err) {
      this.log('error', 'payout ambiguous outcome could not be marked unknown (migration 036 not run?) — leaving approved for the next sweep', {
        payoutId: payout.publicId, reason, error: String(err),
      });
      await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason).catch(() => {});
    }
  }

  /**
   * Exponential backoff for a rate-limited payout, capped at 15 minutes:
   * 1, 2, 4, 8, then 15 minutes by attempt count (attempts counted after
   * the failure is recorded, so the first 429 waits 1 minute).
   */
  private rateLimitBackoffMs(attemptsAfterFailure: number): number {
    const minutes = Math.min(15, 2 ** Math.min(Math.max(attemptsAfterFailure - 1, 0), 4));
    return minutes * 60_000;
  }

  /** The routing rule (migration 027): recorded pin → active gateway → default. */
  private async resolveProviderKey(payout: DispatchablePayout): Promise<string> {
    if (payout.providerKey) return payout.providerKey;
    const active = this.deps.getActiveGatewayKey
      ? await this.deps.getActiveGatewayKey().catch(() => null)
      : null;
    // Yebeck supports payouts, so the active gateway routes here
    // normally — no exclusion. A payout whose row already pins a
    // collections-only provider (a legacy 'payteller' stamp, from
    // before the gateway was removed) is NOT re-routed — it hits
    // the capabilities check in dispatchOne and is recorded as
    // skipped, so a human sees it instead of money going out on
    // the wrong rail.
    return resolveGatewayKey({
      activeGateway: active,
      isRegistered: (key) => this.deps.providers.has(key),
      defaultKey: this.deps.defaultProviderKey,
    });
  }

  /** The send fee for this dispatch: the row's stamped fee when present, else the schedule for the resolved rail. */
  private sendFeeFor(payout: DispatchablePayout, providerKey: string): bigint {
    if (payout.providerFeeMinor != null) return payout.providerFeeMinor;
    return this.deps.sendFeeMinorFor
      ? this.deps.sendFeeMinorFor(providerKey, payout.netMinor)
      : providerSendFeeMinor(payout.netMinor, providerKey);
  }

  async dispatchOne(payout: DispatchablePayout): Promise<DispatchOutcome> {
    // Legacy manual rows (Payteller era, removed 2026-11-27): a row
    // stamped provider_key 'manual' is NEVER dispatched — no new
    // manual row can be created, but old ones still sit in the
    // table. This guard sits at the very top, before the pause
    // and cap gates and before any provider lookup: without it,
    // providers.get('manual') would be undefined and the row would
    // collect a failed dispatch attempt plus an error log. Deliberately
    // records NOTHING — no failure, no attempt count, no
    // scheduled_for change — the row sits untouched until the admin
    // marks it paid. An info log, never an error: a manual row
    // reaching dispatchOne is expected, not a fault.
    if (payout.providerKey === 'manual') {
      this.log('info', 'payout dispatch skipped — legacy manual payout, no automatic send', { payoutId: payout.publicId });
      return { kind: 'skipped', reason: 'manual_payout' };
    }

    // RE-QUERY BEFORE RE-SEND (ShinobiPay rule; owner order,
    // 2026-11-27 — a payout already sent is never re-sent without
    // verifying first). Two guards, both checked before any gate
    // that could pass and before the provider is ever called:
    //
    //   already_dispatched — the row carries a provider reference,
    //   so the gateway already accepted a disbursement for it.
    //   pollProcessing owns it from here (re-query by that
    //   reference, mark paid/failed from the truth); dispatching
    //   it again would pay the same payout twice, and Yebeck
    //   takes no reference or idempotency key we could dedupe on.
    //
    //   not_dispatchable — the row's status is not one the sweep
    //   ever sends (processing / unknown / paid / failed / ...): a
    //   retry of a timed-out dispatch (no reference on file, outcome
    //   unknown) or of an in-flight send lands here and is refused,
    //   not blindly re-sent. The claim below is the enforcement for
    //   callers that do not pass a status (the in-request instant
    //   dispatch builds its object from the fresh INSERT); the
    //   guard is the enforcement for callers that do.
    if (payout.providerRef) {
      this.log('error', 'payout dispatch refused — already dispatched, provider reference on file; pollProcessing owns it now, never re-sent', {
        payoutId: payout.publicId, providerRef: payout.providerRef,
      });
      return { kind: 'skipped', reason: 'already_dispatched' };
    }
    if (
      payout.status !== undefined &&
      payout.status !== 'approved' &&
      payout.status !== 'requested' &&
      payout.status !== 'pending_approval'
    ) {
      this.log('error', 'payout dispatch refused — row is not dispatchable, never re-sent without verifying first', {
        payoutId: payout.publicId, status: payout.status,
      });
      return { kind: 'skipped', reason: 'not_dispatchable' };
    }

    // Payouts pause gate (migration 028; owner order, 2026-10-27):
    // when payouts are paused, NO merchant send happens — not on
    // the sweep, not on the in-request instant dispatch.
    // Deliberately records NOTHING: no failure, no attempt count,
    // no scheduled_for change — the payout stays approved and due,
    // and resumes on its own once the pause lifts. A pause is a
    // hold, never a failure. (The withdrawals switch does NOT gate
    // this: it gates new requests only.)
    //
    // ADMIN BYPASS (owner order, 2026-11-28): a row with source
    // 'admin_withdrawal' is the admin taking their own money from
    // the float — it sends straight through the pause. The gate
    // applies to merchant rows only; a missing source fails closed
    // (held like a merchant row).
    if (this.deps.payoutsPaused && payout.source !== 'admin_withdrawal') {
      const paused = await this.deps.payoutsPaused().catch(() => false);
      if (paused) {
        this.log('info', 'payout dispatch held — payouts paused', { payoutId: payout.publicId });
        return { kind: 'skipped', reason: 'payouts_paused' };
      }
    }

    // Daily dispatch cap (2026-10-30): hold, don't send, once today's
    // distinct-payout count hits the cap. Records NOTHING: no failure,
    // no attempt count — the payout stays approved and due, and the
    // count resets at UTC midnight, so the next day's sweep sends it
    // normally. Same posture as the payouts pause: a hold, never a
    // failure. The sweep breaks on this skip so it doesn't walk the
    // whole due list doing a count query per payout.
    if (await this.dailyCapReached()) {
      this.log('info', 'payout dispatch held — daily dispatch cap reached', { payoutId: payout.publicId });
      return { kind: 'skipped', reason: 'daily_cap_reached' };
    }

    const providerKey = await this.resolveProviderKey(payout);
    if (providerKey === 'paystack' && this.deps.paystackPayoutsEnabled) {
      const enabled = await this.deps.paystackPayoutsEnabled().catch(() => true);
      if (!enabled) {
        this.log('info', '[PM-PAYSTACK] payout dispatch held — Paystack payouts toggle is off', { payoutId: payout.publicId });
        return { kind: 'skipped', reason: 'paystack_payouts_disabled' };
      }
    }
    const provider = this.deps.providers.get(providerKey);

    if (!provider) {
      const reason = `no adapter registered for "${providerKey}"`;
      await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason);
      this.log('error', 'payout dispatch skipped — provider not registered', { payoutId: payout.publicId, providerKey });
      return { kind: 'skipped', reason };
    }

    if (!provider.capabilities.payouts) {
      // Deterministic: this adapter will never send a payout — but
      // the two-strike rule still applies (a single failed sweep
      // never marks failed), so this is strike 1 of 2, not an
      // instant fail. The second sweep refuses identically, and
      // that is what flips it to `failed`.
      const reason = `"${providerKey}" adapter does not support payouts`;
      if ((await this.recordTerminalStrike(payout, 'NO_PAYOUT_CAPABILITY', reason)) >= 2) {
        await this.failBeforeDispatch(payout, reason);
      }
      this.log('error', 'payout dispatch skipped — provider has no payout capability', { payoutId: payout.publicId, providerKey });
      return { kind: 'failed', reason };
    }

    if (payout.destination.kind === 'mobile_money' && !isNetwork(payout.destination.network)) {
      // Deterministic: the destination on the row will never become
      // a recognised network. Two-strike rule, as above.
      const reason = `destination network "${payout.destination.network}" is not a recognised MNO`;
      if ((await this.recordTerminalStrike(payout, 'INVALID_NETWORK', reason)) >= 2) {
        await this.failBeforeDispatch(payout, reason);
      }
      return { kind: 'failed', reason };
    }

    const ctx: ProviderContext = {
      correlationId: payout.publicId,
      log: this.log,
      recordAttempt: () => {}, // ProviderAttempt persistence for payouts is out of scope here — see charge attempts for the pattern to extend this with.
      // See server.ts: internal merchant id for adapters that mirror it
      // into provider metadata.
      meta: { merchantId: payout.merchantId },
    };

    // AMOUNT GUARD (owner order, 2026-11-27 — a payout is never
    // over-paid): dispatch exactly the pinned net for this payout
    // (requested minus the commission/fee pinned at creation — the
    // same figures the Settlements page shows). Refuse loudly when
    // the figures do not add up: a non-positive net, a net above
    // the requested amount, a negative send fee, or a send amount
    // at/below zero or above the requested amount. Never send the
    // gross, never send a recomputed figure — over-pay is impossible
    // by construction, not by hoping the row is honest. All
    // deterministic (the figures are pinned at creation and no
    // retry changes the arithmetic), so this goes through the
    // two-strike rule like the other deterministic refusals: the
    // send-fee-consumes case keeps its existing code so its two
    // strikes count together.
    const sendFeeMinor = this.sendFeeFor(payout, providerKey);
    const providerSendMinor = payout.netMinor - sendFeeMinor;
    const amountBad =
      payout.netMinor <= 0n ||
      payout.netMinor > payout.amountMinor ||
      sendFeeMinor < 0n ||
      providerSendMinor <= 0n ||
      providerSendMinor > payout.amountMinor;
    if (amountBad) {
      const code = sendFeeMinor > 0n && providerSendMinor <= 0n ? 'SEND_FEE_EXCEEDS_AMOUNT' : 'AMOUNT_INVALID';
      const reason =
        code === 'SEND_FEE_EXCEEDS_AMOUNT'
          ? `provider send fee of ${sendFeeMinor} leaves nothing to send from ${payout.netMinor}`
          : `refusing to dispatch: pinned figures do not add up (requested ${payout.amountMinor}, net ${payout.netMinor}, send fee ${sendFeeMinor}, to send ${providerSendMinor})`;
      if ((await this.recordTerminalStrike(payout, code, reason)) >= 2) {
        await this.failBeforeDispatch(payout, reason);
      }
      this.log('error', 'payout dispatch refused — amount guard', { payoutId: payout.publicId, providerKey, code, reason });
      return { kind: 'failed', reason };
    }

    const req = {
      payoutId: payout.publicId,
      reference: payout.publicId,
      amount: money(providerSendMinor, payout.currency as 'GHS'),
      destination:
        payout.destination.kind === 'mobile_money'
          ? {
              kind: 'mobile_money' as const,
              msisdn: payout.destination.accountNumber,
              network: payout.destination.network as Network,
              accountName: payout.destination.accountName,
            }
          : {
              kind: 'bank' as const,
              accountNumber: payout.destination.accountNumber,
              bankCode: payout.destination.bankCode ?? '',
              accountName: payout.destination.accountName,
            },
      narration: payout.narration ?? (payout.source === 'auto_withdrawal'
        ? `PrimeMarket Pay auto-withdrawal ${payout.publicId}`
        : payout.source === 'payout_account'
          ? `PrimeMarket Pay disbursement ${payout.publicId}`
          : payout.source === 'admin_withdrawal'
            ? `PrimeMarket Pay admin withdrawal ${payout.publicId}`
            : `PrimeMarket Pay withdrawal ${payout.publicId}`),
      idempotencyKey: `payout:${payout.id}`,
    };

    // NEVER retry this call. A timeout means we do not know whether the
    // disbursement left — retrying could pay someone twice. What
    // happens on a refusal is decided by classifyInitiateError below:
    // a definitive refusal (validation, insufficient float, dead
    // number) accrues a strike under the two-strike rule — strike 1
    // stays `approved` for the next sweep to check again, strike 2
    // with the same error marks the payout `failed` (owner order,
    // 2026-11-27, refined); a timeout / unmapped error moves it to
    // `unknown`; only a rate limit / provider outage stays `approved`
    // and retries after backoff.
    // Account-name lookup (owner order, 2026-11-27 — ADVISORY-ONLY,
    // the payout-side twin of the 4b00f0a collection fix): when the
    // provider exposes lookupAccountName (Yebeck), ask it for the
    // destination's name and LOG the outcome, but NEVER hold the
    // payout on it. A null answer (Yebeck 422 — no such account),
    // a 2xx that names nobody, or a lookup that throws all proceed
    // to dispatch — the disbursement itself is the final check:
    // Yebeck validates the recipient at dispatch, so a dead
    // destination is refused there by the provider, with no money
    // moving. Providers without the method (BluPay, MoJoPay,
    // mocks) skip this entirely: their own verification already
    // ran at request time, or not at all.
    const lookupFn = (provider as unknown as {
      lookupAccountName?: (input: { type: 'momo' | 'bank'; network?: 'mtn' | 'telecel' | 'at'; bankCode?: string; accountNumber: string }) => Promise<string | null>;
    }).lookupAccountName;
    if (typeof lookupFn === 'function') {
      let lookupOutcome: 'verified' | 'no_name' | 'no_account' | 'unavailable' = 'unavailable';
      try {
        const verifiedName = await lookupFn(
          payout.destination.kind === 'mobile_money'
            ? {
                type: 'momo' as const,
                network: payout.destination.network === 'MTN' ? 'mtn' as const : payout.destination.network === 'TELECEL' ? 'telecel' as const : 'at' as const,
                accountNumber: payout.destination.accountNumber,
              }
            : {
                type: 'bank' as const,
                bankCode: payout.destination.bankCode ?? '',
                accountNumber: payout.destination.accountNumber,
              },
        );
        lookupOutcome = verifiedName && verifiedName.trim()
          ? 'verified'
          : verifiedName === ''
            ? 'no_name'
            : 'no_account';
      } catch (err) {
        this.log('warn', 'payout dispatch proceeding without a verified name — lookup threw', { payoutId: payout.publicId, providerKey, error: String(err) });
      }
      if (lookupOutcome !== 'verified') {
        this.log('warn', 'payout dispatch proceeding without a verified name — the disbursement is the final check', { payoutId: payout.publicId, providerKey, lookupOutcome });
      }
    }

    // DISPATCH CLAIM (migrations 038 + 040) — the double-send
    // block, and the reason the provider call below is safe to
    // make exactly once. One atomic UPDATE flips the row from a
    // dispatchable status to `processing`, stamps the lease
    // (5-minute expiry covers a crash) and records the attempt —
    // all in the same step. Only the first caller wins; every other
    // dispatcher for this payout sees 'held' and skips it. While
    // the row is `processing`, findDueForDispatch cannot return it,
    // so no other path can even see it as due.
    //
    // Yebeck takes no reference or idempotency key on a
    // disbursement (see the adapter header), so the claim is the
    // only thing stopping two sends: the gateway cannot dedupe for
    // us. A timed-out send is therefore never re-issued — the row
    // goes to `unknown`, where pollProcessing re-queries it by
    // provider_ref, and a row with no reference at all waits for a
    // human (findStrandedDispatches).
    //
    // `claimed` tracks which flow the rest of this call is in:
    // claimed → the status flip already happened, so the failure
    // paths release it (or fail/unknown from it) and the success
    // path stamps the reference with recordDispatchAccepted;
    // unclaimed (pre-migration database — claim unavailable, or a
    // claim query that threw) → the old flow, provider call first
    // and markProcessing after, exactly as before, with a loud log
    // naming the migration.
    const claimToken = randomUUID();
    let claimHeld = false;
    let claimed = false;
    try {
      const claim = await this.deps.payouts.claimDispatch(payout.id, claimToken);
      if (claim === 'held') {
        this.log('info', 'payout dispatch skipped — another dispatcher holds the dispatch claim', { payoutId: payout.publicId });
        return { kind: 'skipped', reason: 'dispatch_claimed' };
      }
      if (claim === 'unavailable') {
        // Pre-migration-038 database: proceed unclaimed, exactly as
        // before, and say so loudly — the block is inert until the
        // owner runs `npm run migrate`.
        this.log('error', 'dispatch claim unavailable (migration 038 not run?) — dispatching UNCLAIMED, double-send block inert', { payoutId: payout.publicId });
      } else {
        claimed = true;
        claimHeld = true;
      }
    } catch (err) {
      // A claim query that fails for any other reason must not lose
      // the payout: proceed unclaimed (the old behaviour) and say so.
      // (On a pre-040 database this is also the requested /
      // pending_approval path: the trigger still forbids those
      // statuses -> processing, so the claim throws and the old
      // flow takes over — which throws the same way at
      // markProcessing, exactly as today.)
      this.log('warn', 'dispatch claim failed — proceeding unclaimed (old behaviour)', { payoutId: payout.publicId, error: String(err) });
    }

    const result = await provider.initiatePayout(req, ctx);

    if (!result.ok) {
      // Nothing was accepted. What happens to the claim depends on
      // what the refusal proves about the money (owner order,
      // 2026-11-27, refined) — the lease token is cleared by the
      // release paths below, never here, because releaseDispatch
      // authenticates on it.
      const reason = `${result.error.code}: ${result.error.message}`;
      this.log('warn', 'payout dispatch rejected by provider', {
        payoutId: payout.publicId, providerKey, error: result.error.code, attempts: payout.dispatchAttempts + 1,
      });
      if (this.isRateLimited(result.error)) {
        // The rate-limit check runs FIRST: the old BluPay 429 arrives
        // as PROVIDER_ERROR with 'HTTP 429' in the message, and the
        // 2026-10-26 fix (defer, retry after backoff) must keep
        // winning for it — classification below would otherwise read
        // that code as ambiguous. PROVIDER_UNAVAILABLE (429 / 5xx /
        // unreachable) is transient by the error taxonomy: refused
        // before processing, safe to retry after backoff — so the
        // claim is released (back to `approved`) and the payout is
        // deferred, never stranded in `processing`.
        if (claimed) await this.releaseClaim(payout, claimToken, reason);
        else await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
        await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason);
        const backoffMs = this.rateLimitBackoffMs(payout.dispatchAttempts + 1);
        try {
          await this.deps.payouts.deferDispatch(payout.id, new Date(Date.now() + backoffMs));
          this.log('info', 'payout deferred after provider rate limit — retries after backoff, not on the next sweep', {
            payoutId: payout.publicId, providerKey, backoffMs,
          });
        } catch (err) {
          // Deferral is best-effort: the failure is already recorded and
          // the payout stays `approved`, so a missed deferral only costs
          // an immediate retry on the next sweep (the old behaviour),
          // never a lost payout.
          this.log('warn', 'failed to defer rate-limited payout — next sweep will retry immediately', {
            payoutId: payout.publicId, error: String(err),
          });
        }
        return { kind: 'failed', reason: result.error.message, rateLimited: true };
      }
      // Not a rate limit: terminal or ambiguous, by what the error
      // proves about the money (owner order, 2026-11-27, refined).
      const kind = this.classifyInitiateError(result.error);
      if (kind === 'terminal') {
        // Terminal goes through the two-strike rule — this sweep is
        // strike 1 or 2. Strike 2 marks the payout `failed`
        // (failBeforeDispatch, whose predicate covers the claimed
        // `processing` row with no reference, so there is no
        // release-then-fail window for a sweep to slip a send into).
        // Strike 1 releases the claim: the row returns to
        // `approved` and the next sweep checks it again.
        const strikes = await this.recordTerminalStrike(payout, result.error.code, reason);
        if (strikes >= 2) {
          await this.failBeforeDispatch(payout, reason);
          await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
        } else if (claimed) {
          await this.releaseClaim(payout, claimToken, reason);
        } else {
          await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
        }
        return { kind: 'failed', reason: result.error.message };
      }
      if (kind === 'ambiguous') {
        // A timeout / unmapped error: money MAY have moved, or the
        // first attempt may still be live. Never failed, never
        // blind-retried — moved to `unknown` for a human to resolve
        // after checking the gateway. The claim token is cleared;
        // the row stays out of the dispatchable set.
        await this.markDispatchUnknown(payout, reason);
        await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
        return { kind: 'unknown', reason: result.error.message };
      }
      // Transient without a 429 marker: record it and back off the
      // same way — it will succeed on its own once the outage passes.
      if (claimed) await this.releaseClaim(payout, claimToken, reason);
      else await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
      await this.deps.payouts.recordDispatchAttemptFailed(payout.id, reason);
      const backoffMs = this.rateLimitBackoffMs(payout.dispatchAttempts + 1);
      await this.deps.payouts.deferDispatch(payout.id, new Date(Date.now() + backoffMs)).catch(() => {});
      return { kind: 'failed', reason: result.error.message, rateLimited: true };
    }

    // Gateway accepted the disbursement. Stamp the gateway's
    // reference on the row, then write the ledger entry that debits
    // merchant_payable.
    //
    // Claimed flow: the row is ALREADY `processing` (the claim
    // flipped it before the provider call), so the reference is
    // stamped by recordDispatchAccepted — conditional on the row
    // still being `processing` with NO reference yet, so a second
    // acceptance can never overwrite the winner's reference.
    //
    // Unclaimed flow (pre-migration database): markProcessing flips
    // the dispatchable row to `processing` and stamps the reference
    // in one conditional UPDATE, exactly as before.
    //
    // Either way, if the stamp loses, another path already owns
    // this payout's post-acceptance — do NOT write the ledger entry
    // or mark it paid here; the winner owns the rest. If the process
    // dies between the stamp and the ledger write, the payout row is
    // already `processing` with its reference (so no retry will
    // re-send it) and the missing ledger entry will surface as a
    // trial-balance discrepancy at the next reconciliation — a
    // detectable, fixable gap rather than a double payment.
    //
    // The ledger write is idempotent on `payout_initiated:<publicId>`,
    // so replaying this path (e.g. from a status-poller
    // reconciliation) is safe.
    const accepted = claimed
      ? await this.deps.payouts.recordDispatchAccepted(payout.id, providerKey, result.value.providerRef)
      : await this.deps.payouts.markProcessing(payout.id, providerKey, result.value.providerRef);
    if (!accepted) {
      await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);
      this.log('error', 'payout acceptance stamp lost the race — leaving the post-acceptance path to the winner, no ledger entry written here', { payoutId: payout.publicId });
      return { kind: 'sent', status: 'processing' };
    }

    const commissionMinor = payout.amountMinor - payout.netMinor;
    // sendFeeMinor was computed before the provider call (the fee
    // is deducted from the amount the provider was told to send);
    // the initiation entry below splits it out of the net into
    // fee_revenue, itemised in its metadata and stamped on the
    // payout row. The field is only passed when non-zero, so a
    // BluPay entry is byte-identical to before.
    // Payout-account disbursements debit merchant_payout (the commission
    // was taken at the move); admin direct withdrawals debit the
    // platform's own equity in the float (no merchant is involved);
    // every other source debits merchant_payable with its commission
    // split here. All three rules share the
    // `payout_initiated:<id>` idempotency key — one payout, one entry.
    await this.deps.ledger.writeEntry(
      payout.source === 'payout_account'
        ? payoutAccountDisbursed({
            payoutId: payout.publicId,
            merchantId: payout.merchantId!,
            currency: payout.currency as 'GHS',
            mode: payout.mode,
            occurredAt: new Date(),
            amountMinor: payout.amountMinor,
            ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
            providerKey,
          })
        : payout.source === 'admin_withdrawal'
          ? adminWithdrawalDisbursed({
              payoutId: payout.publicId,
              currency: payout.currency as 'GHS',
              mode: payout.mode,
              occurredAt: new Date(),
              amountMinor: payout.amountMinor,
              commissionMinor,
              ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
              providerKey,
            })
          : payoutInitiated({
            payoutId: payout.publicId,
            merchantId: payout.merchantId!,
            currency: payout.currency as 'GHS',
            mode: payout.mode,
            occurredAt: new Date(),
            amountMinor: payout.amountMinor,
            commissionMinor,
            ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
            providerKey,
          }),
    );
    this.log('debug', 'payout ledger entry written', { payoutId: payout.publicId, amountMinor: payout.amountMinor.toString(), commissionMinor: commissionMinor.toString(), sendFeeMinor: sendFeeMinor.toString() });

    // The row is `processing` now, so the status predicate itself
    // blocks any later dispatch claim — the lease can go.
    await this.releaseDispatchClaim(payout.id, claimToken, claimHeld);

    // Stamp the fee actually charged onto the payout row, so the
    // failure path reverses exactly this figure and admin surfaces
    // can show it. Best-effort: the money has moved and the ledger
    // is written — a stamp failure (e.g. pre-migration 027) must not
    // lose the payout; the fee re-derives from provider + net.
    if (sendFeeMinor > 0n && payout.providerFeeMinor == null && typeof this.deps.payouts.recordProviderFee === 'function') {
      try {
        await this.deps.payouts.recordProviderFee(payout.id, sendFeeMinor);
      } catch (err) {
        this.log('warn', 'failed to stamp provider send fee on payout row', { payoutId: payout.publicId, error: String(err) });
      }
    }

    // Some adapters (mock, some Moolre flows [VERIFY]) confirm success
    // synchronously on the initiate call itself. Most report `processing`
    // and settle via callback/poll, exactly like a collection.
    if (result.value.status === 'succeeded') {
      await this.deps.payouts.markPaid(payout.id);
      // Settlement reporting: the fee the provider itself states
      // (Yebeck's disbursement response) is stamped on the row
      // now that the payout is paid — never hard-coded, never
      // re-deducted. Stamping only on the paid branch keeps the
      // failure reversal exact: a failed payout never carries a
      // fee the provider never charged.
      if (result.value.providerFeeMinor != null && typeof this.deps.payouts.recordProviderFee === 'function') {
        await this.deps.payouts.recordProviderFee(payout.id, result.value.providerFeeMinor).catch(() => {});
      }
      this.log('info', 'payout settled synchronously', { payoutId: payout.publicId, providerKey });
      return { kind: 'sent', status: 'succeeded' };
    }

    this.log('info', 'payout dispatched, awaiting confirmation', { payoutId: payout.publicId, providerKey, providerRef: result.value.providerRef });
    return { kind: 'sent', status: 'processing' };
  }

  /**
   * Release a dispatch lease we hold. Best-effort by contract: a
   * release failure must never lose a payout that was already sent
   * — the lease expires on its own in 5 minutes — and test fakes
   * that predate the claim methods simply have no such method.
   */
  private async releaseDispatchClaim(payoutId: string, token: string, held: boolean): Promise<void> {
    if (!held) return;
    try {
      await this.deps.payouts.releaseDispatchClaim(payoutId, token);
    } catch {
      // The lease expires on its own; nothing else to do.
    }
  }

  /**
   * Called when a gateway ultimately rejects a disbursement that was already
   * accepted (i.e. we wrote a payoutInitiated entry for it). Marks the payout
   * failed and writes the reversal ledger entry so merchant_payable is
   * restored to its correct value.
   *
   * Pass `attempt` as `payout.dispatchAttempts` at the time of failure so the
   * reversal idempotency key is unique per attempt and a retry that also fails
   * does not silently collide with the first reversal.
   *
   * EXACTLY-ONCE (2026-11-27): the reversal is written ONLY when this
   * call wins the markFailed claim — markFailed flips the row only
   * while it is still `processing`/`unknown` and reports whether it
   * won. Two concurrent pollProcessing runs resolving the same
   * payout both reach here, but only the winner reverses; the loser
   * writes nothing, so the merchant is credited back exactly once
   * even if the two readers ever saw different attempt numbers.
   *
   * Returns true only when this call won the claim and reversed —
   * the caller counts a resolution on true, so two concurrent polls
   * resolving the same payout report one resolution between them.
   */
  async failPayout(payout: DispatchablePayout, reason: string, attempt: number): Promise<boolean> {
    const won = await this.deps.payouts.markFailed(payout.id, reason);
    if (!won) {
      this.log('info', 'payout already failed by another resolver — no second reversal', { payoutId: payout.publicId });
      return false;
    }

    const commissionMinor = payout.amountMinor - payout.netMinor;
    const providerKey = payout.providerKey ?? this.deps.defaultProviderKey;
    // The send fee is refunded with the rest: the send never landed,
    // so its cost was never the merchant's to bear. The row's stamped
    // fee wins; otherwise re-derive from the recorded rail + net.
    const sendFeeMinor = this.sendFeeFor(payout, providerKey);

    // The reversal returns the money to whichever account funded the
    // payout: merchant_payable for withdrawals, merchant_payout for
    // payout-account disbursements, the platform's own equity for
    // admin direct withdrawals.
    await this.deps.ledger.writeEntry(
      payout.source === 'payout_account'
        ? payoutAccountDisbursementFailed({
            payoutId: payout.publicId,
            merchantId: payout.merchantId!,
            currency: payout.currency as 'GHS',
            mode: payout.mode,
            occurredAt: new Date(),
            amountMinor: payout.amountMinor,
            commissionMinor,
            ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
            providerKey,
            attempt,
          })
        : payout.source === 'admin_withdrawal'
          ? adminWithdrawalFailed({
              payoutId: payout.publicId,
              currency: payout.currency as 'GHS',
              mode: payout.mode,
              occurredAt: new Date(),
              amountMinor: payout.amountMinor,
              commissionMinor,
              ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
              providerKey,
              attempt,
            })
          : payoutFailed({
            payoutId: payout.publicId,
            merchantId: payout.merchantId!,
            currency: payout.currency as 'GHS',
            mode: payout.mode,
            occurredAt: new Date(),
            amountMinor: payout.amountMinor,
            commissionMinor,
            ...(sendFeeMinor > 0n ? { providerSendFeeMinor: sendFeeMinor } : {}),
            providerKey,
            attempt,
          }),
    );
    this.log('info', 'payout failed — ledger reversal written', { payoutId: payout.publicId, reason, attempt });
    return true;
  }

  /**
   * Resolve payouts left at `processing` — the payout equivalent of
   * StatusPoller for charges. Deliberately simple (no backoff schedule):
   * payout volume is far lower than collection volume.
   *
   * Implemented 2026-10-14 with the payout-account flow: disbursements
   * are merchant-initiated and instant, so no human watches them — the
   * machine has to finish the job. Each processing payout is re-queried
   * at its provider: succeeded → markPaid; failed → failPayout (ledger
   * reversal back to the funding account); anything else → left for
   * the next sweep. A payout whose provider cannot be queried stays
   * processing and visible on the admin payouts page.
   */
  async pollProcessing(limit = 25): Promise<{ examined: number; resolved: number }> {
    const processing = await this.deps.payouts.findProcessing(this.deps.mode, limit);
    let resolved = 0;

    for (const payout of processing) {
      try {
        const providerKey = payout.providerKey ?? this.deps.defaultProviderKey;
        const provider = this.deps.providers.get(providerKey);
        if (!provider) continue;

        const ctx: ProviderContext = {
          correlationId: payout.publicId,
          log: this.log,
          recordAttempt: () => {},
          meta: { merchantId: payout.merchantId },
        };
        const result = await provider.queryPayoutStatus(payout.providerRef, ctx);
        if (!result.ok) continue;

        if (result.value.status === 'succeeded') {
          // Only the resolver that actually moved the row counts the
          // resolution: two concurrent polls re-querying the same
          // payout must report one resolution between them, and the
          // fee is stamped only by the winner.
          const won = await this.deps.payouts.markPaid(payout.id);
          if (won) {
            if (result.value.providerFeeMinor != null && typeof this.deps.payouts.recordProviderFee === 'function') {
              await this.deps.payouts.recordProviderFee(payout.id, result.value.providerFeeMinor).catch(() => {});
            }
            resolved++;
            this.log('info', 'payout resolved paid', { payoutId: payout.publicId, providerKey });
          }
        } else if (result.value.status === 'failed') {
          // failPayout returns true only for the resolver that won
          // the markFailed claim and wrote the reversal.
          if (await this.failPayout(payout, 'The gateway reported this disbursement failed.', payout.dispatchAttempts)) {
            resolved++;
            this.log('info', 'payout resolved failed — funds returned', { payoutId: payout.publicId, providerKey });
          }
        }
        // processing / unknown / requires_action: still in flight at the
        // gateway — leave the row exactly as it is for the next sweep.
      } catch (err) {
        this.log('error', 'payout resolution threw', { payoutId: payout.publicId, error: String(err) });
      }
    }

    // Stranded dispatches (owner order, 2026-11-27 — a payout is
    // never double-paid): rows the dispatcher claimed but never
    // resolved — `processing` with NO provider reference and a
    // claim older than 10 minutes, so the process died between the
    // claim and the provider call, or between acceptance and the
    // reference stamp. They are invisible to findProcessing (it
    // requires a reference) and to findDueForDispatch (they are not
    // dispatchable) — without this they would sit `processing`
    // forever. The outcome is genuinely unknown (the disbursement
    // may have gone out), so they are marked `unknown` and NEVER
    // re-sent: a human resolves them after checking the gateway.
    // A pre-migration repo has no such method — skip silently.
    if (typeof this.deps.payouts.findStrandedDispatches === 'function') {
      try {
        const stranded = await this.deps.payouts.findStrandedDispatches(this.deps.mode);
        for (const payout of stranded) {
          const won = await this.deps.payouts.markUnknown(
            payout.id,
            'Dispatch started but no provider reference was recorded — outcome unknown, never re-sent. Check the gateway before resolving.',
          );
          if (won) {
            resolved++;
            this.log('error', 'stranded payout dispatch recovered to unknown — never re-sent', {
              payoutId: payout.publicId, claimedAt: payout.claimedAt.toISOString(),
            });
          }
        }
      } catch (err) {
        this.log('error', 'stranded payout recovery threw', { error: String(err) });
      }
    }

    return { examined: processing.length, resolved };
  }

  /**
   * One sweep: every `approved` payout whose scheduled_for has arrived.
   * Paced (2026-10-26 fix): a delay runs between consecutive dispatches
   * so a sweep never bursts into the provider, and a rate-limit rejection
   * stops the sweep at once — the payouts not yet attempted stay due for
   * the next sweep instead of each collecting their own 429.
   * Daily cap (2026-10-30): a cap skip stops the sweep the same way —
   * the rest stay due and go out once the count resets at UTC midnight.
   */
  async sweep(limit = 25): Promise<{ examined: number; sent: number; failed: number; skipped: number }> {
    // Payouts pause gate (migration 028; owner order, 2026-10-27)
    // — with the ADMIN BYPASS (owner order, 2026-11-28): while
    // payouts are paused the sweep still fetches due payouts, but
    // only rows with source 'admin_withdrawal' are attempted. Every
    // merchant row is counted skipped without touching the provider
    // — the same hold as before, decided per row instead of before
    // the fetch, so admin rows can still go out. dispatchOne
    // carries the same per-row gate for the in-request instant
    // dispatch and any other direct caller. The hold is still one
    // log line per sweep, not a skip per merchant row.
    const paused = this.deps.payoutsPaused
      ? await this.deps.payoutsPaused().catch(() => false)
      : false;

    const due = await this.deps.payouts.findDueForDispatch(this.deps.mode, limit);
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    if (paused) {
      const adminDue = due.filter((p) => p.source === 'admin_withdrawal').length;
      this.log('info', 'payout sweep held — payouts paused; admin withdrawals still send', {
        adminDue,
        merchantHeld: due.length - adminDue,
      });
    }

    for (let i = 0; i < due.length; i++) {
      const payout = due[i];
      // Paused sweep: merchant rows are held, admin rows send.
      if (paused && payout.source !== 'admin_withdrawal') {
        skipped++;
        continue;
      }
      let rateLimited = false;
      let capReached = false;
      try {
        const outcome = await this.dispatchOne(payout);
        if (outcome.kind === 'sent') sent++;
        else if (outcome.kind === 'failed' || outcome.kind === 'unknown') {
          failed++;
          rateLimited = outcome.kind === 'failed' && outcome.rateLimited === true;
        } else {
          skipped++;
          capReached = outcome.reason === 'daily_cap_reached';
        }
      } catch (err) {
        failed++;
        this.log('error', 'payout dispatch threw', { payoutId: payout.publicId, error: String(err) });
        await this.deps.payouts.recordDispatchAttemptFailed(payout.id, String(err)).catch(() => {});
      }
      // The provider is throttling, or the day's dispatch cap is hit:
      // stop firing into it. Payouts not yet attempted stay due and
      // are picked up, paced, on the next sweep (or the next day, for
      // the cap).
      if (rateLimited || capReached) break;
      // Pace the next dispatch — never two sends back-to-back.
      if (i < due.length - 1) await this.sleep(this.dispatchIntervalMs);
    }

    return { examined: due.length, sent, failed, skipped };
  }
}

function isNetwork(v: string | null): v is Network {
  return v != null && (NETWORKS as readonly string[]).includes(v);
}
