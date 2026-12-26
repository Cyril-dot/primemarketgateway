/**
 * Payments repository.
 *
 * Everything the worker needs to turn a callback into a ledger entry: find the
 * charge, record the evidence, move the status.
 *
 * These are multi-statement but never need a mid-transaction read, so they run
 * over Neon's HTTP transport like the ledger does. Where atomicity matters the
 * statements go in one `sql.transaction()`.
 */

import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';

export type Mode = 'test' | 'live';
/**
 * A sweep scope: one mode, or 'all'.
 *
 * The embedded worker sweeps 'all' (2026-11-27): the API boots in
 * 'test' unless PRIMEMARKETPAY_MODE=live is set, but real merchants on
 * sk_live_ keys create mode='live' charges — a sweep scoped to the
 * boot mode silently never sees those charges, so a customer who
 * approves a prompt and closes the page is never credited. The
 * per-charge mode is still what prices the settlement (the poller
 * writes the ledger with charge.mode); 'all' only widens which
 * rows the sweep looks at.
 */
export type SweepMode = Mode | 'all';
export type PaymentStatus =
  | 'created' | 'requires_action' | 'processing' | 'succeeded'
  | 'failed' | 'unknown' | 'expired' | 'manual_review' | 'reversed';

export interface ChargeRow {
  id: string;
  publicId: string;
  intentId: string;
  /**
   * The merchant's own order reference, and the intent id they were handed.
   *
   * Both live on payment_intents, not on charges — but every consumer of a
   * charge needs them, because a webhook without the merchant's reference is
   * one they cannot match to an order. Carrying them here costs one join and
   * saves every caller from doing it.
   */
  intentPublicId: string;
  reference: string;
  merchantId: string;
  mode: Mode;
  amountMinor: bigint;
  currency: string;
  status: PaymentStatus;
  settledProviderKey: string | null;
  /** The provider's next-action payload (e.g. redirect URL, USSD prompt). Null for older charges. */
  nextAction: unknown | null;
  /**
   * Set at creation only for customer-pays-fee charges (see createIntentWithCharge).
   * Null for every normal charge and for older rows — callers must treat null
   * as "compute the fee normally," never as zero.
   */
  primemarketpayFeeMinorPinned: bigint | null;
  /**
   * The admin-set collection rate (bps) stamped on the charge at
   * creation (migration 044), beside the customer-fee pin: settlement
   * prices the merchant-side deduction at THIS rate, so an admin
   * rate change never reprices an in-flight charge. Null for charges
   * created before migration 044 — they were created under the old
   * hard-coded 1% and settle at exactly that (the default).
   * Selects read it via to_jsonb(c) so a pre-044 database answers
   * NULL instead of 42703-ing every charge lookup.
   */
  collectionFeeBpsPinned: number | null;
}

export interface RawCallbackInput {
  providerKey: string;
  mode: Mode;
  body: string;
  headers: Record<string, string>;
  sourceIp?: string;
  receivedAt: string;
}

/* ------------------------------------------------------------------ *
 * Status transition legality — enforced in application code.
 *
 * This table mirrors assert_legal_status_transition() in the database
 * (migration 004_payments.sql, as replaced by
 * 016_allow_requires_action_to_manual_review.sql) EXACTLY, and the two
 * must never drift. The trigger stays as a backstop for writers that
 * bypass this repo, but settlement cannot rely on it alone: on a
 * database where the trigger is missing, an unguarded update would
 * let a late success callback resurrect a failed charge — one
 * attempt's payment marking a previous, dead attempt successful
 * (owner's sibling-isolation requirement, 2026-10-20).
 *
 * Terminal states (failed / expired / reversed) have NO outgoing
 * transitions. Same-status is not a transition at all:
 * updateChargeStatus no-ops before this table is consulted, exactly
 * as the trigger returns early.
 * ------------------------------------------------------------------ */
export const LEGAL_STATUS_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  created: ['requires_action', 'processing', 'failed', 'expired'],
  requires_action: ['processing', 'succeeded', 'failed', 'expired', 'unknown', 'manual_review'],
  processing: ['succeeded', 'failed', 'unknown'],
  unknown: ['succeeded', 'failed', 'manual_review'],
  manual_review: ['succeeded', 'failed'],
  succeeded: ['reversed'],
  failed: [],
  expired: [],
  reversed: [],
};

/**
 * A non-terminal charge this old is stuck, not in flight (2026-11-27
 * never-again guardrail): the MoMo prompt itself expires after 30
 * minutes, so a charge still 'processing' / 'unknown' /
 * 'requires_action' 15 minutes after creation has nobody left to act
 * on it — the customer either paid and was never credited, or the
 * prompt died unnoticed. The worker-loop alarm and the admin Overview
 * banner both read this one threshold.
 */
export const STUCK_CHARGE_MINUTES = 15;

export function isLegalStatusTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return from === to || LEGAL_STATUS_TRANSITIONS[from].includes(to);
}

/**
 * Raised by updateChargeStatus when the requested move is illegal.
 * Shaped like the database trigger's refusal — same message format,
 * SQLSTATE 23514 (check_violation) — so callers that already tolerate
 * the trigger's raise (the callback worker treats it as a replay and
 * ignores the job) behave identically when the guard fires in code.
 */
export class IllegalStatusTransitionError extends Error {
  readonly code = '23514';
  constructor(
    readonly from: PaymentStatus,
    readonly to: PaymentStatus,
  ) {
    super(`Illegal status transition ${from} → ${to} on charges`);
    this.name = 'IllegalStatusTransitionError';
  }
}

export class PaymentsRepo {
  constructor(private readonly sql: NeonQueryFunction<false, false>) {}

  /** Cached once true: migration 044's collection-rate pin column. */
  private collectionPinColumnSeen = false;

  /**
   * Whether charges.collection_fee_bps_pinned exists yet (migration
   * 044). Auto-migrate runs at boot, but its failure is non-fatal —
   * the server keeps serving — so naming the column unguarded would
   * 42703 every charge creation on a database the migration has not
   * reached. Probe instead (same guard as the admin settings
   * surface); a negative answer is NOT cached, so the first create
   * after the migration lands starts stamping without a restart.
   */
  private async hasCollectionPinColumn(): Promise<boolean> {
    if (this.collectionPinColumnSeen) return true;
    try {
      const probe = (await this.sql`
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_name = 'charges' AND column_name = 'collection_fee_bps_pinned'
        LIMIT 1
      `) as unknown as Array<{ ok: number }>;
      this.collectionPinColumnSeen = probe.length > 0;
    } catch { /* pre-migration 044 — create without the stamp */ }
    return this.collectionPinColumnSeen;
  }

  /**
   * Persist the callback body exactly as received, before anything interprets it.
   *
   * Done FIRST, before verification or parsing. If the worker crashes halfway
   * through, the evidence survives. And when a gateway insists they sent
   * something your system disagrees about, this table settles it — cheap to
   * keep, impossible to reconstruct afterwards.
   */
  async recordRawCallback(input: RawCallbackInput): Promise<string> {
    const id = randomUUID();
    await this.sql`
      INSERT INTO raw_callbacks (id, provider_key, mode, body, headers, source_ip, received_at)
      VALUES (${id}::uuid, ${input.providerKey}, ${input.mode}::api_mode, ${input.body},
              ${JSON.stringify(input.headers)}::jsonb, ${input.sourceIp ?? null}, ${input.receivedAt}::timestamptz)
    `;
    return id;
  }

  async markCallbackProcessed(rawCallbackId: string, chargeId: string | null, error?: string): Promise<void> {
    await this.sql`
      UPDATE raw_callbacks
      SET processed_at = now(), charge_id = ${chargeId}::uuid, process_error = ${error ?? null}
      WHERE id = ${rawCallbackId}::uuid
    `;
  }

  /**
   * Resolve an inbound callback to a charge.
   *
   * Scoped by provider, because two gateways can legitimately issue the same
   * reference string and matching on the ref alone would eventually credit the
   * wrong merchant.
   */
  async findChargeByProviderRef(providerKey: string, providerRef: string): Promise<ChargeRow | null> {
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             i.public_id AS intent_public_id, i.reference
      FROM provider_attempts pa
      JOIN charges c ON c.id = pa.charge_id
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE pa.provider_key = ${providerKey} AND pa.provider_ref = ${providerRef}
      ORDER BY pa.attempt_number DESC
      LIMIT 1
    `) as unknown as Array<Record<string, string>>;

    return rows.length ? mapCharge(rows[0]) : null;
  }

  /**
   * A merchant's per-merchant fee override, if any — see migration
   * 015_merchant_fee_override.sql. The two fields now feed DIFFERENT
   * moments in the fee model:
   *
   *   - `primemarketpayBps` is the WITHDRAWAL commission override. It is final:
   *     it beats the merchant's requested rate and the platform default
   *     (see resolveWithdrawalCommissionBps). Settlement ignores it —
   *     the platform takes no commission when a payment settles.
   *   - `reserveBps` is retained for historical/config compatibility
   *     only: the reserve was removed (2026-10-07) and the settlement
   *     resolver forces it to 0 regardless of this value.
   *
   * NULL on a field means "no override" for that field.
   */
  async getFeeOverride(merchantId: string): Promise<{ primemarketpayBps: number | null; reserveBps: number | null } | null> {
    const rows = (await this.sql`
      SELECT fee_akwapay_bps_override, fee_reserve_bps_override
      FROM merchants WHERE id = ${merchantId}::uuid
    `) as unknown as Array<{ fee_akwapay_bps_override: number | null; fee_reserve_bps_override: number | null }>;
    if (rows.length === 0) return null;
    return { primemarketpayBps: rows[0].fee_akwapay_bps_override, reserveBps: rows[0].fee_reserve_bps_override };
  }

  async findChargeByPublicId(publicId: string): Promise<ChargeRow | null> {
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             i.public_id AS intent_public_id, i.reference, i.next_action
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE c.public_id = ${publicId}
    `) as unknown as Array<Record<string, string>>;
    return rows.length ? mapCharge(rows[0]) : null;
  }

  /**
   * Which provider (and that provider's own reference) is actually handling
   * this charge's most recent attempt. Used by the OTP-validate routes in
   * server.ts — see findIntentWithHandlingProvider() below for the fuller
   * explanation of why "the current global default provider" was wrong here.
   */
  async findHandlingProviderForCharge(chargeId: string): Promise<{ providerKey: string; providerRef: string } | null> {
    const rows = (await this.sql`
      SELECT provider_key, provider_ref
      FROM provider_attempts
      WHERE charge_id = ${chargeId}::uuid
        AND provider_ref IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 1
    `) as unknown as Array<{ provider_key: string; provider_ref: string }>;
    return rows.length ? { providerKey: rows[0].provider_key, providerRef: rows[0].provider_ref } : null;
  }

  /**
   * Look up a payment intent by its public ID and verify the client secret.
   *
   * This is the only path that authenticates the public checkout route: it
   * must NOT use merchantId because the caller has no API key.
   *
   * Returns null if either the public_id doesn't exist or the secret is wrong,
   * so the caller cannot distinguish "not found" from "wrong secret" — same
   * behaviour as Stripe, to avoid leaking whether an intent exists at all.
   */
  async findIntentByPublicIdAndSecret(
    publicId: string,
    clientSecret: string,
  ): Promise<{ intentId: string; merchantId: string } | null> {
    const rows = (await this.sql`
      SELECT id, merchant_id
      FROM payment_intents
      WHERE public_id     = ${publicId}
        AND client_secret = ${clientSecret}
      LIMIT 1
    `) as unknown as Array<{ id: string; merchant_id: string }>;

    if (rows.length === 0) return null;
    return { intentId: rows[0].id, merchantId: rows[0].merchant_id };
  }

  /**
   * Same lookup, but also resolves which provider is ACTUALLY handling this
   * intent's most recent attempt — and that attempt's own provider_ref.
   *
   * Exists because /v1/checkout/{id}/validate (the OTP-submit route) used to
   * always call `cfg.defaultProviderKey` regardless of which gateway the
   * charge was actually routed to. That's silently wrong the moment routing
   * sends two different charges to two different gateways — which is the
   * entire point of multi-gateway routing — and it broke OTP submission for
   * any charge that landed on a non-default provider. See server.ts.
   */
  async findIntentWithHandlingProvider(
    publicId: string,
    clientSecret: string,
  ): Promise<{ intentId: string; merchantId: string; chargeId: string; providerKey: string; providerRef: string; nextAction: unknown | null } | null> {
    const rows = (await this.sql`
      SELECT
        pi.id AS intent_id,
        pi.merchant_id,
        pi.next_action,
        c.id AS charge_id,
        pa.provider_key,
        pa.provider_ref
      FROM payment_intents pi
      JOIN charges c ON c.intent_id = pi.id
      JOIN provider_attempts pa ON pa.charge_id = c.id
      WHERE pi.public_id     = ${publicId}
        AND pi.client_secret = ${clientSecret}
        AND pa.provider_ref IS NOT NULL
      ORDER BY pa.created_at DESC
      LIMIT 1
    `) as unknown as Array<{ intent_id: string; merchant_id: string; next_action: unknown | null; charge_id: string; provider_key: string; provider_ref: string }>;

    if (rows.length === 0) return null;
    return {
      intentId:    rows[0].intent_id,
      merchantId:  rows[0].merchant_id,
      chargeId:    rows[0].charge_id,
      providerKey: rows[0].provider_key,
      providerRef: rows[0].provider_ref,
      nextAction:  rows[0].next_action ?? null,
    };
  }

  /**
   * Move a charge's status.
   *
   * Legality is enforced HERE first (LEGAL_STATUS_TRANSITIONS, mirroring
   * the database trigger in migrations 004/016): an illegal move raises
   * IllegalStatusTransitionError before any UPDATE runs, so a refused
   * move touches neither the charge nor its intent — and the refusal
   * holds even on a database where the trigger is absent. The trigger
   * remains as the backstop for writers that bypass this repo.
   * `unknown → processing` in particular is refused, which is what
   * stops a retry path re-issuing a charge whose customer may already
   * have been debited.
   *
   * ATOMIC CLAIM (2026-11-27 — the double-credit block): the UPDATE
   * itself carries `WHERE status = <previous>` and RETURNING, so the
   * claim is one atomic statement, not a read followed by a blind
   * write. Before this, two settlers racing the same charge (the
   * callback worker and the poller, or two page polls hitting the
   * checkout re-check) could BOTH read 'processing', BOTH pass the
   * legality check, and BOTH update to 'succeeded' — the database
   * trigger allows a same-status update, so the second write
   * succeeded too and both callers believed THEY had settled the
   * charge (changed: true). The ledger's idempotency key saved the
   * money itself, but the loser's side effects still fired:
   * a second auto-withdrawal queue attempt, a second auto-sweep
   * trigger, a second phone-blockade strike. Now exactly one caller
   * wins the claim (changed: true); every loser re-reads, sees the
   * charge already moved, and returns changed: false — its ledger
   * write is a no-op on the idempotency key and its side effects
   * are skipped by the callers that check `changed`.
   *
   * Returns false when the charge was already in the target status — a
   * re-delivered callback, not an error.
   */
  async updateChargeStatus(
    chargeId: string,
    status: PaymentStatus,
    opts: { settledProviderKey?: string; fees?: { primemarketpayMinor: bigint; gatewayMinor: bigint; reserveMinor: bigint } } = {},
  ): Promise<{ changed: boolean; previous: PaymentStatus }> {
    const before = (await this.sql`
      SELECT status FROM charges WHERE id = ${chargeId}::uuid
    `) as unknown as Array<{ status: PaymentStatus }>;

    if (!before.length) throw new Error(`No such charge: ${chargeId}`);
    const previous = before[0].status;
    if (previous === status) return { changed: false, previous };

    if (!isLegalStatusTransition(previous, status)) {
      throw new IllegalStatusTransitionError(previous, status);
    }

    // The claim: only the caller whose view of the previous status is
    // still true wins the row. A loser (another settler moved the
    // charge after our SELECT) updates zero rows.
    const claimed = (await this.sql`
      UPDATE charges
      SET status = ${status}::payment_status,
          settled_provider_key = COALESCE(${opts.settledProviderKey ?? null}, settled_provider_key),
          akwapay_fee_minor = COALESCE(${opts.fees?.primemarketpayMinor.toString() ?? null}::bigint, akwapay_fee_minor),
          gateway_fee_minor = COALESCE(${opts.fees?.gatewayMinor.toString() ?? null}::bigint, gateway_fee_minor),
          reserve_minor = COALESCE(${opts.fees?.reserveMinor.toString() ?? null}::bigint, reserve_minor),
          unknown_since = CASE WHEN ${status} = 'unknown' THEN now() ELSE unknown_since END
      WHERE id = ${chargeId}::uuid AND status = ${previous}::payment_status
      RETURNING id
    `) as unknown as Array<{ id: string }>;

    if (claimed.length === 0) {
      // Lost the race. Re-read: if the charge is already where we
      // wanted it, that is a lost race, not an error — the winner
      // settled it. Anything else means the charge moved somewhere
      // our caller did not expect; say so loudly rather than
      // silently pretending we moved it.
      const now = (await this.sql`
        SELECT status FROM charges WHERE id = ${chargeId}::uuid
      `) as unknown as Array<{ status: PaymentStatus }>;
      const current = now[0]?.status ?? previous;
      if (current === status) return { changed: false, previous: current };
      throw new IllegalStatusTransitionError(previous, status);
    }

    // The intent tracks the charge, so the merchant's view stays in step.
    await this.sql`
      UPDATE payment_intents SET status = ${status}::payment_status
      WHERE id = (SELECT intent_id FROM charges WHERE id = ${chargeId}::uuid)
        AND status <> ${status}::payment_status
    `;

    return { changed: true, previous };
  }

  /**
   * Record what the provider will deduct from this charge before
   * settling to us (migration 027: charges.provider_fee_minor).
   *
   * Written at initiation from the provider's own response — MojoPay
   * states merchant_settlement_amount on the collection, so the
   * deduction is a fact, not a formula. BluPay states nothing at
   * initiation, so its charges never call this and keep provider_fee
   * NULL; admin gross reporting falls back to BluPay's exact 2%
   * per-charge formula for NULL rows.
   */
  async recordChargeProviderFee(chargeId: string, feeDeductionMinor: bigint): Promise<void> {
    await this.sql`
      UPDATE charges
      SET provider_fee_minor = ${feeDeductionMinor.toString()}::bigint
      WHERE id = ${chargeId}::uuid
    `;
  }

  async recordAttempt(input: {
    chargeId: string;
    merchantId: string;
    mode: Mode;
    providerKey: string;
    adapterVersion: string;
    attemptNumber: number;
    operation: string;
    providerRef?: string;
    httpStatus?: number;
    latencyMs?: number;
    outcome: 'ok' | 'error' | 'timeout';
    errorCode?: string;
    failedOver?: boolean;
    requestBody?: unknown;
    responseBody?: unknown;
  }): Promise<void> {
    await this.sql`
      INSERT INTO provider_attempts
        (charge_id, merchant_id, mode, provider_key, adapter_version, attempt_number,
         operation, provider_ref, http_status, latency_ms, outcome, error_code, failed_over,
         request_body, response_body, started_at)
      VALUES
        (${input.chargeId}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
         ${input.providerKey}, ${input.adapterVersion}, ${input.attemptNumber},
         ${input.operation}, ${input.providerRef ?? null}, ${input.httpStatus ?? null},
         ${input.latencyMs ?? null}, ${input.outcome}, ${input.errorCode ?? null},
         ${input.failedOver ?? false},
         ${JSON.stringify(input.requestBody ?? null)}::jsonb,
         ${JSON.stringify(input.responseBody ?? null)}::jsonb,
         now())
    `;
  }

  /**
   * Create an intent, a charge and its first provider attempt in one go.
   *
   * Used by the API and by the end-to-end test. All three rows in one
   * transaction: a charge without an attempt row is unreachable by any callback,
   * and an attempt without a charge is an orphan.
   *
   * Generates a client_secret (cs_<32 hex chars>) at creation time. This is
   * the credential the public checkout page uses to fetch intent state without
   * a merchant API key — it must be included in the checkout_url and never
   * logged or exposed beyond the initial create response.
   */
  async createIntentWithCharge(input: {
    merchantId: string;
    mode: Mode;
    amountMinor: bigint;
    currency: string;
    reference: string;
    description: string;
    method: 'mobile_money' | 'card' | 'bank_transfer' | 'ussd';
    network?: 'MTN' | 'TELECEL' | 'AIRTELTIGO';
    /** NGN ussd method only — the customer's own bank's numeric code. */
    bankCode?: string;
    customerMsisdn?: string;
    customerEmail?: string;
    customerName?: string;
    returnUrl?: string;
    providerKey: string;
    adapterVersion: string;
    providerRef: string;
    /** Provider next-action payload to surface on the public checkout route. */
    nextAction?: unknown;
    /**
     * Stored on payment_intents.metadata (JSONB). First-party callers
     * use it for traceability — payment links stamp
     * { source: 'payment_link', payment_link_slug } so the hosted
     * checkout can offer a fresh payment on the same link after one
     * completes (Job 4, 2026-11-27). Never sent to the provider.
     */
    metadata?: Record<string, unknown>;
    /**
     * Set ONLY when the caller defers provider initiation to a
     * later step (Yebeck, 2026-11-27): the intent + charge are
     * born 'created' with no next_action and NO provider_attempts
     * row — there is no attempt yet to record, and a row claiming
     * outcome 'ok' before any provider call would be false
     * evidence. The initiating steps (POST /yebeck, then POST /momo) write the
     * attempt row + next_action when it actually calls the
     * provider, and moves the charge to requires_action. Every
     * other provider omits this and keeps the old behaviour
     * (born 'requires_action' with the attempt row, initiation
     * at creation).
     */
    initialStatus?: 'created';
    /**
     * Set ONLY in customer-pays-fee mode. Pins the primemarketpay fee computed at
     * charge time (from the merchant's true net request) so the callback
     * worker settles with this exact figure instead of recomputing
     * calculateFees against amountMinor — which, in customer-pays-fee mode,
     * is already the grossed-up (customer-charged) amount, and re-deriving
     * the fee from it floors twice and can undershoot the merchant's
     * requested net by a pesewa on some amounts.
     *
     * Since the 2026-10-14 fee-model change, EVERY new charge pins its
     * customer fee (customerFeeMinor of the requested amount): the
     * amount stored here is the grossed-up, customer-charged figure.
     * Settlement deducts the pin AND the 1% settlement deduction
     * (of the requested amount), crediting the merchant 99% of what
     * they requested (owner's stack, 2026-10-15 — see
     * pinnedSettlementFees). Charges created between the 2026-10-07
     * model and this one carry no pin and settle under the same 1%
     * rule via resolveSettlementFeeConfig.
     */
    pinnedPrimeMarketPayFeeMinor?: bigint;
    /**
     * The admin-set collection rate (bps) in force at creation
     * (migration 044). Stamped on the charge beside the customer-fee
     * pin so settlement deducts at the rate the charge was created
     * under, even if an admin changes the rate while the prompt is
     * in flight. Omitted/null = no stamp; settlement then falls back
     * to the 1% default those charges were created under.
     */
    pinnedCollectionFeeBps?: number | null;
  }): Promise<{
    intentId: string;
    chargeId: string;
    intentPublicId: string;
    chargePublicId: string;
    clientSecret: string;
  }> {
    const intentId = randomUUID();
    const chargeId = randomUUID();
    const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
    const intentPublicId = `pi_${suffix}`;
    const chargePublicId = `chg_${suffix}`;
    // cs_ + 32 hex chars = 35 chars total, cryptographically unguessable.
    const clientSecret = `cs_${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`.slice(0, 35);

    const sql = this.sql;
    // Deferred initiation (Yebeck): born 'created', no
    // next_action, no attempt row — see initialStatus above.
    const initialStatus = input.initialStatus ?? 'requires_action';
    const initialNextActionJson =
      initialStatus === 'created'
        ? null
        : input.nextAction != null
          ? JSON.stringify(input.nextAction)
          : null;
    const attemptInsert =
      initialStatus === 'created'
        ? []
        : [
            sql`
              INSERT INTO provider_attempts
                (charge_id, merchant_id, mode, provider_key, adapter_version, attempt_number,
                 operation, provider_ref, outcome, started_at)
              VALUES
                (${chargeId}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
                 ${input.providerKey}, ${input.adapterVersion}, 1, 'collection', ${input.providerRef}, 'ok', now())
            `,
          ];
    // Stamp the collection rate in force at creation (migration
    // 044) when the column exists; pre-migration the charge is
    // created exactly as before and settles at the 1% default it
    // was created under — an admin cannot have changed the rate
    // before the settings columns exist either.
    const chargeInsert = (await this.hasCollectionPinColumn())
      ? sql`
          INSERT INTO charges
            (id, public_id, intent_id, merchant_id, mode, amount_minor, currency, status, akwapay_fee_minor, collection_fee_bps_pinned)
          VALUES
            (${chargeId}::uuid, ${chargePublicId}, ${intentId}::uuid, ${input.merchantId}::uuid,
             ${input.mode}::api_mode, ${input.amountMinor.toString()}::bigint, ${input.currency},
             ${initialStatus}::payment_status,
             ${input.pinnedPrimeMarketPayFeeMinor != null ? input.pinnedPrimeMarketPayFeeMinor.toString() : null}::bigint,
             ${input.pinnedCollectionFeeBps ?? null}::int)
        `
      : sql`
          INSERT INTO charges
            (id, public_id, intent_id, merchant_id, mode, amount_minor, currency, status, akwapay_fee_minor)
          VALUES
            (${chargeId}::uuid, ${chargePublicId}, ${intentId}::uuid, ${input.merchantId}::uuid,
             ${input.mode}::api_mode, ${input.amountMinor.toString()}::bigint, ${input.currency},
             ${initialStatus}::payment_status,
             ${input.pinnedPrimeMarketPayFeeMinor != null ? input.pinnedPrimeMarketPayFeeMinor.toString() : null}::bigint)
        `;
    // No metadata → '{}', NEVER an explicit NULL below: the column is
    // NOT NULL DEFAULT '{}' (migration 004), and an explicit NULL
    // overrides the default. Passing NULL 500d EVERY API-key create
    // without a metadata field (2026-11-27, 741bead started listing
    // the column) — payment links never hit it because they always
    // stamp a metadata object.
    await sql.transaction([
      sql`
        INSERT INTO payment_intents
          (id, public_id, merchant_id, mode, amount_minor, currency, reference, description,
           method, network, bank_code, customer_msisdn, customer_email, customer_name, return_url, status, next_action, client_secret, metadata)
        VALUES
          (${intentId}::uuid, ${intentPublicId}, ${input.merchantId}::uuid, ${input.mode}::api_mode,
           ${input.amountMinor.toString()}::bigint, ${input.currency}, ${input.reference}, ${input.description},
           ${input.method}::payment_method, ${input.network ?? null}::mno_network,
           ${input.bankCode ?? null},
           ${input.customerMsisdn ?? null}, ${input.customerEmail ?? null}, ${input.customerName ?? null},
           ${input.returnUrl ?? null}, ${initialStatus}::payment_status,
           ${initialNextActionJson}::jsonb,
           ${clientSecret}, ${input.metadata != null ? JSON.stringify(input.metadata) : '{}'}::jsonb)
      `,
      chargeInsert,
      ...attemptInsert,
    ]);

    return { intentId, chargeId, intentPublicId, chargePublicId, clientSecret };
  }

  /**
   * Persist the provider's next_action payload after a successful initiation.
   *
   * Called immediately after `initiateCollection` returns OK, so the public
   * checkout route can serve it without contacting the gateway again.
   */
  async updateIntentNextAction(intentId: string, nextAction: unknown): Promise<void> {
    await this.sql`
      UPDATE payment_intents
      SET next_action = ${JSON.stringify(nextAction)}::jsonb
      WHERE id = ${intentId}::uuid
    `;
  }

  /**
   * Replace the provider_ref on the latest attempt with the handle the gateway
   * actually issued.
   *
   * WHY THIS EXISTS
   *
   * We write provider_ref BEFORE calling the gateway, using our own reference.
   * That is right for gateways that echo our reference back — Flutterwave takes
   * our string as tx_ref and every later status query uses it.
   *
   * It is wrong for gateways that mint their own. RushPay returns
   * "API1786517209095509299508" and its /status endpoint accepts ONLY that. If
   * we leave our own reference in the row, findChargesToPoll hands the poller a
   * string the gateway has never seen, the gateway says not-found, and the
   * charge sits at requires_action forever while the customer's money is gone.
   * That is exactly what happened on 2026-08-12.
   *
   * So: after a successful initiation, if the ack carries a providerRef that
   * differs from what we wrote, store theirs. Calling this when they match is a
   * harmless no-op.
   *
   * SCOPE: this is for correcting the ref of the attempt that was JUST
   * made — the initial creation flow, and the OTP-validate flow where a
   * gateway's trigger call rotates the ref of the SAME collection. A
   * RE-INITIATION (a brand-new prompt on a terminal-dead charge) must
   * NOT come through here: overwriting erases the previous prompt's
   * ref, and a customer who then approves that previous prompt pays a
   * reference no charge points at. Re-initiation APPENDS instead —
   * see appendAttemptProviderRef.
   */
  async updateAttemptProviderRef(chargeId: string, providerRef: string): Promise<void> {
    await this.sql`
      UPDATE provider_attempts
      SET provider_ref = ${providerRef}
      WHERE charge_id = ${chargeId}::uuid
        AND attempt_number = (
          SELECT max(attempt_number) FROM provider_attempts WHERE charge_id = ${chargeId}::uuid
        )
    `;
  }

  /**
   * Append a NEW provider_attempts row for a re-initiation, carrying
   * the new prompt's provider_ref (owner fix, 2026-10-20).
   *
   * Attempts are evidence (migration 004 makes the table append-only
   * against deletes for the same reason): when a terminal-dead charge
   * is re-initiated, the OLD prompt's row must survive untouched, so
   * a late approval of that old prompt still resolves to this charge
   * via findChargeByProviderRef instead of landing as orphaned money
   * in the reconciliation queue. The new row takes the next
   * attempt_number, so every "latest attempt" reader (the poller's
   * lateral join, the OTP routes) follows the NEW ref, while the old
   * ref keeps resolving to the same charge.
   */
  async appendAttemptProviderRef(input: {
    chargeId: string;
    merchantId: string;
    mode: Mode;
    providerKey: string;
    adapterVersion: string;
    providerRef: string;
    operation?: string;
  }): Promise<void> {
    await this.sql`
      INSERT INTO provider_attempts
        (charge_id, merchant_id, mode, provider_key, adapter_version, attempt_number,
         operation, provider_ref, outcome, started_at)
      VALUES
        (${input.chargeId}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
         ${input.providerKey}, ${input.adapterVersion},
         (SELECT COALESCE(MAX(attempt_number), 0) + 1 FROM provider_attempts WHERE charge_id = ${input.chargeId}::uuid),
         ${input.operation ?? 'collection'}, ${input.providerRef}, 'ok', now())
    `;
  }

  /**
   * Claim charges due for polling.
   *
   * Joins the latest provider attempt to get the gateway and its reference —
   * without those the poller has nothing to ask.
   *
   * `mode` may be 'all': the mode gate is then a tautology and charges
   * of both modes are returned (see SweepMode). A single mode still
   * filters to that mode only.
   */  async findChargesToPoll(mode: SweepMode, limit = 25): Promise<Array<ChargeRow & { providerKey: string | null; providerRef: string | null; pollAttempts: number; createdAt: Date }>> {
    // When mode is 'all' the gate below is a tautology, so the equality
    // arm is never reached — but bind a VALID enum member anyway: the
    // planner may evaluate the cast independently of the gate, and
    // 'all' is not an api_mode value (that would 500 the whole sweep).
    const modeParam: Mode = mode === 'all' ? 'test' : mode;
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             c.poll_attempts, c.created_at,
             i.public_id AS intent_public_id, i.reference,
             pa.provider_key, pa.provider_ref
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      -- LEFT JOIN (2026-11-27): the inner join dropped every charge
      -- with no provider attempt row — a deferred Yebeck charge whose
      -- /momo append was lost, or one whose prompt was never sent —
      -- from BOTH sweeps, so it sat unresolved forever with no log
      -- line, no review item and no count anywhere. The left join
      -- returns such charges with NULL providerKey/providerRef, and
      -- pollOne opens a missing_provider_ref review item for them.
      LEFT JOIN LATERAL (
        SELECT provider_key, provider_ref
        FROM provider_attempts
        WHERE charge_id = c.id AND provider_ref IS NOT NULL
        ORDER BY attempt_number DESC
        LIMIT 1
      ) pa ON true
      WHERE (${mode === 'all'}::boolean OR c.mode = ${modeParam}::api_mode)
        AND c.status IN ('unknown', 'processing', 'requires_action')
        AND (c.next_poll_at IS NULL OR c.next_poll_at <= now())
      ORDER BY c.next_poll_at NULLS FIRST
      LIMIT ${limit}
    `) as unknown as Array<Record<string, string | number | null>>;

    return rows.map((r) => ({
      ...mapCharge(r as Record<string, string>),
      providerKey: r.provider_key as string | null,
      providerRef: r.provider_ref as string | null,
      pollAttempts: Number(r.poll_attempts ?? 0),
      createdAt: new Date(r.created_at as string),
    }));
  }

  /**
   * Stuck-charge alarm (owner order, 2026-11-27): how many charges sit
   * non-terminal ('processing' / 'unknown' / 'requires_action') older
   * than `olderThanMinutes`, plus the oldest one's public id and age.
   * 'created' charges are excluded on purpose — no prompt has been
   * sent for them, so no debit is possible and an old one is an
   * abandoned checkout, not a stuck payment. The worker loop calls
   * this after a stalled sweep; the admin Overview reads the same
   * numbers through platformStats.
   */
  async countStuckCharges(
    mode: SweepMode,
    olderThanMinutes: number = STUCK_CHARGE_MINUTES,
  ): Promise<{ count: number; oldestPublicId: string | null; oldestAgeMinutes: number | null }> {
    const modeParam: Mode = mode === 'all' ? 'test' : mode;
    // One row, always: count(*) over an empty set is 0 and the two
    // subselects are NULL, so callers never need a missing-row check.
    const rows = (await this.sql`
      SELECT count(*)::text AS n,
             (SELECT public_id FROM charges
               WHERE (${mode === 'all'}::boolean OR mode = ${modeParam}::api_mode)
                 AND status IN ('processing', 'unknown', 'requires_action')
                 AND created_at < now() - make_interval(mins => ${olderThanMinutes})
               ORDER BY created_at ASC LIMIT 1) AS oldest_public_id,
             (SELECT EXTRACT(EPOCH FROM (now() - created_at)) / 60 FROM charges
               WHERE (${mode === 'all'}::boolean OR mode = ${modeParam}::api_mode)
                 AND status IN ('processing', 'unknown', 'requires_action')
                 AND created_at < now() - make_interval(mins => ${olderThanMinutes})
               ORDER BY created_at ASC LIMIT 1) AS oldest_age_minutes
      FROM charges c
      WHERE (${mode === 'all'}::boolean OR c.mode = ${modeParam}::api_mode)
        AND c.status IN ('processing', 'unknown', 'requires_action')
        AND c.created_at < now() - make_interval(mins => ${olderThanMinutes})
    `) as unknown as Array<{ n: string; oldest_public_id: string | null; oldest_age_minutes: string | null }>;
    const r = rows[0]!;
    return {
      count: Number(r.n),
      oldestPublicId: r.oldest_public_id,
      oldestAgeMinutes: r.oldest_age_minutes != null ? Math.floor(Number(r.oldest_age_minutes)) : null,
    };
  }

  /**
   * One charge, by public id, in a shape the status poller can settle
   * — but ONLY while it is still settleable (unknown / processing /
   * requires_action). Used by the checkout status read (GET
   * /v1/checkout/:id, 2026-11-27 instant-credit work): the payer's
   * page polls that route every 5s while a prompt is in flight, and
   * the route re-queries Yebeck through StatusPoller.pollOne instead
   * of only re-reading the stored status — so a payment approved on
   * the handset credits the merchant on the next page poll instead
   * of waiting for the next poller sweep. Terminal charges return
   * null (nothing to re-query; a succeeded charge must never be
   * re-polled into motion), as do 'created' charges (no prompt has
   * been sent yet — created → succeeded is not a legal transition,
   * so pollOne could not settle one anyway).
   */
  async findPollableChargeByPublicId(
    publicId: string,
  ): Promise<(ChargeRow & { providerKey: string; providerRef: string; pollAttempts: number; createdAt: Date; lastPolledAt: Date | null }) | null> {
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             c.poll_attempts, c.created_at, c.last_polled_at,
             i.public_id AS intent_public_id, i.reference,
             pa.provider_key, pa.provider_ref
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      JOIN LATERAL (
        SELECT provider_key, provider_ref
        FROM provider_attempts
        WHERE charge_id = c.id AND provider_ref IS NOT NULL
        ORDER BY attempt_number DESC
        LIMIT 1
      ) pa ON true
      WHERE c.public_id = ${publicId}
        AND c.status IN ('unknown', 'processing', 'requires_action')
      LIMIT 1
    `) as unknown as Array<Record<string, string | number | null>>;
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      ...mapCharge(r as Record<string, string>),
      providerKey: r.provider_key as string,
      providerRef: r.provider_ref as string,
      pollAttempts: Number(r.poll_attempts ?? 0),
      createdAt: new Date(r.created_at as string),
      lastPolledAt: r.last_polled_at != null ? new Date(r.last_polled_at as string) : null,
    };
  }

  /**
   * One page of charges for the reconciliation sweep (worker): every
   * charge created at/after `since` in ONE given status, IGNORING the
   * poll schedule entirely — the sweep exists precisely for charges
   * the backoff clock would leave sitting (deep backoff, a cleared
   * next_poll_at, a 'created' charge findChargesToPoll never picks
   * up). Keyset-paged on (created_at, id) so charges changing status
   * mid-sweep cannot shift the window and skip a row. Same
   * latest-attempt join and pinned-fee column as the callback path,
   * so anything the sweep settles prices exactly like a
   * callback-settled charge.
   */
  async findChargesForSweep(
    mode: SweepMode,
    since: Date,
    status: PaymentStatus,
    after: { createdAt: Date; id: string } | null,
    limit = 100,
  ): Promise<Array<ChargeRow & { providerKey: string | null; providerRef: string | null; pollAttempts: number; createdAt: Date }>> {
    // Same valid-enum binding as findChargesToPoll: 'all' is not an
    // api_mode value, so the equality arm always carries a real mode
    // and only the boolean gate decides whether it applies.
    const modeParam: Mode = mode === 'all' ? 'test' : mode;
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             c.poll_attempts, c.created_at,
             i.public_id AS intent_public_id, i.reference,
             pa.provider_key, pa.provider_ref
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      -- LEFT JOIN (2026-11-27): same blind spot as findChargesToPoll —
      -- the inner join made a charge with no attempt row invisible to
      -- the reconciliation sweep too, so the "strict net under the
      -- poller" had the same hole as the poller. Ref-less charges now
      -- page through with NULLs; resolveCreated leaves a 'created'
      -- one alone (normal deferred state) and pollOne opens a
      -- missing_provider_ref review item for a past-'created' one.
      LEFT JOIN LATERAL (
        SELECT provider_key, provider_ref
        FROM provider_attempts
        WHERE charge_id = c.id AND provider_ref IS NOT NULL
        ORDER BY attempt_number DESC
        LIMIT 1
      ) pa ON true
      WHERE (${mode === 'all'}::boolean OR c.mode = ${modeParam}::api_mode)
        AND c.status = ${status}
        AND c.created_at >= ${since.toISOString()}::timestamptz
        AND (${after === null}::boolean
             OR (c.created_at, c.id) > (${after?.createdAt.toISOString() ?? null}::timestamptz, ${after?.id ?? null}::uuid))
      ORDER BY c.created_at, c.id
      LIMIT ${limit}
    `) as unknown as Array<Record<string, string | number | null>>;

    return rows.map((r) => ({
      ...mapCharge(r as Record<string, string>),
      providerKey: r.provider_key as string | null,
      providerRef: r.provider_ref as string | null,
      pollAttempts: Number(r.poll_attempts ?? 0),
      createdAt: new Date(r.created_at as string),
    }));
  }

  /**
   * Charges parked in manual_review by an amount_mismatch escalation
   * (2026-11-27): the poller compared Yebeck's reported amount
   * against the gross and escalated every paid charge, and the sweep's
   * NON_TERMINAL set excludes manual_review — so a fixed comparison
   * would never re-check them and they would sit parked forever.
   * The reconciliation sweep re-drives these on every run: pollOne
   * can move manual_review → succeeded (legal), and the corrected
   * comparison settles the ones Yebeck actually paid. Only charges
   * whose amount_mismatch item is still OPEN are returned — a
   * charge a human already resolved stays with the human.
   */
  async findManualReviewMismatchCharges(
    mode: SweepMode,
    since: Date,
    after: { createdAt: Date; id: string } | null,
    limit = 100,
  ): Promise<Array<ChargeRow & { providerKey: string | null; providerRef: string | null; pollAttempts: number; createdAt: Date }>> {
    const modeParam: Mode = mode === 'all' ? 'test' : mode;
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             c.poll_attempts, c.created_at,
             i.public_id AS intent_public_id, i.reference,
             pa.provider_key, pa.provider_ref
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      LEFT JOIN LATERAL (
        SELECT provider_key, provider_ref
        FROM provider_attempts
        WHERE charge_id = c.id AND provider_ref IS NOT NULL
        ORDER BY attempt_number DESC
        LIMIT 1
      ) pa ON true
      WHERE (${mode === 'all'}::boolean OR c.mode = ${modeParam}::api_mode)
        AND c.status = 'manual_review'
        AND c.created_at >= ${since.toISOString()}::timestamptz
        AND EXISTS (
          SELECT 1 FROM review_items ri
          WHERE ri.charge_id = c.id
            AND ri.reason = 'amount_mismatch'
            AND ri.resolved_at IS NULL
        )
        AND (${after === null}::boolean
             OR (c.created_at, c.id) > (${after?.createdAt.toISOString() ?? null}::timestamptz, ${after?.id ?? null}::uuid))
      ORDER BY c.created_at, c.id
      LIMIT ${limit}
    `) as unknown as Array<Record<string, string | number | null>>;

    return rows.map((r) => ({
      ...mapCharge(r as Record<string, string>),
      providerKey: r.provider_key as string | null,
      providerRef: r.provider_ref as string | null,
      pollAttempts: Number(r.poll_attempts ?? 0),
      createdAt: new Date(r.created_at as string),
    }));
  }

  /**
   * Schedule the next poll. `waitSeconds = null` means stop polling — the
   * charge is resolved or has been escalated to a human.
   */
  async schedulePoll(chargeId: string, waitSeconds: number | null, attempts: number): Promise<void> {
    await this.sql`
      UPDATE charges
      SET last_polled_at = now(),
          poll_attempts = ${attempts},
          next_poll_at = CASE
            WHEN ${waitSeconds}::int IS NULL THEN NULL
            ELSE now() + make_interval(secs => ${waitSeconds}::int)
          END
      WHERE id = ${chargeId}::uuid
    `;
  }

  /**
   * Open a review item. Idempotent on (charge, reason), so a poller loop
   * cannot flood the queue with duplicates of the same problem.
   */
  async openReviewItem(input: {
    chargeId: string;
    merchantId: string;
    mode: Mode;
    reason: string;
    detail: string;
    amountMinor: bigint;
    providerKey?: string;
    providerRef?: string;
  }): Promise<void> {
    await this.sql`
      INSERT INTO review_items (charge_id, merchant_id, mode, reason, detail, amount_minor, provider_key, provider_ref)
      VALUES (${input.chargeId}::uuid, ${input.merchantId}::uuid, ${input.mode}::api_mode,
              ${input.reason}, ${input.detail}, ${input.amountMinor.toString()}::bigint,
              ${input.providerKey ?? null}, ${input.providerRef ?? null})
      ON CONFLICT (charge_id, reason) DO NOTHING
    `;
  }

  async openReviewItems(mode: Mode, limit = 50): Promise<Array<{ id: string; chargeId: string; reason: string; detail: string; amountMinor: bigint; createdAt: string }>> {
    const rows = (await this.sql`
      SELECT id, charge_id, reason, detail, amount_minor::text AS amount, created_at
      FROM review_items
      WHERE mode = ${mode}::api_mode AND resolved_at IS NULL
      ORDER BY created_at ASC LIMIT ${limit}
    `) as unknown as Array<Record<string, string>>;

    return rows.map((r) => ({
      id: r.id,
      chargeId: r.charge_id,
      reason: r.reason,
      detail: r.detail,
      amountMinor: BigInt(r.amount),
      createdAt: r.created_at,
    }));
  }

  /** Charges the poller should chase. */
  async findStaleCharges(mode: Mode, olderThanSeconds: number, limit = 50): Promise<ChargeRow[]> {
    const rows = (await this.sql`
      SELECT c.id, c.public_id, c.intent_id, c.merchant_id, c.mode,
             c.amount_minor::text AS amount, c.currency, c.status, c.settled_provider_key,
             c.akwapay_fee_minor::text AS primemarketpay_fee_minor_pinned,
             (to_jsonb(c) ->> 'collection_fee_bps_pinned')::int AS collection_fee_bps_pinned,
             i.public_id AS intent_public_id, i.reference
      FROM charges c
      JOIN payment_intents i ON i.id = c.intent_id
      WHERE c.mode = ${mode}::api_mode
        AND c.status IN ('unknown', 'processing', 'requires_action')
        AND c.updated_at < now() - make_interval(secs => ${olderThanSeconds})
      ORDER BY c.updated_at ASC
      LIMIT ${limit}
    `) as unknown as Array<Record<string, string>>;
    return rows.map(mapCharge);
  }
}

function mapCharge(r: Record<string, unknown>): ChargeRow {
  return {
    id: r.id as string,
    publicId: r.public_id as string,
    intentId: r.intent_id as string,
    intentPublicId: r.intent_public_id as string,
    reference: r.reference as string,
    merchantId: r.merchant_id as string,
    mode: r.mode as Mode,
    amountMinor: BigInt(r.amount as string),
    currency: r.currency as string,
    status: r.status as PaymentStatus,
    settledProviderKey: (r.settled_provider_key as string) ?? null,
    nextAction: r.next_action ?? null,
    primemarketpayFeeMinorPinned: r.primemarketpay_fee_minor_pinned != null ? BigInt(r.primemarketpay_fee_minor_pinned as string) : null,
    collectionFeeBpsPinned: r.collection_fee_bps_pinned != null ? Number(r.collection_fee_bps_pinned) : null,
  };
}

/* ------------------------------------------------------------------ *
 * The fee model (CURRENT: owner-confirmed 2026-11-27 — 3% customer on
 * top, 1% off at settlement, 5% commission on withdrawals. Supersedes
 * the 2026-10-14/15 model and the 2026-10-25 rates below for every
 * charge created from now on).
 *
 *   - Per-DEPOSIT, the fee stack has TWO layers:
 *       1. the CUSTOMER bears 3%: every new charge is grossed up by
 *          CUSTOMER_FEE_BPS at creation — a ₵100 deposit prompts the
 *          customer for ₵103.00 — and that fee is pinned on the
 *          charge (primemarketpay_fee_minor_pinned).
 *       2. the MERCHANT bears 1% when the money comes in:
 *          GATEWAY_FEE_BPS (100) of the REQUESTED amount is deducted
 *          in the settlement entry itself, so on a ₵100 deposit the
 *          merchant is credited ₵99.00. Pinned charges price this
 *          through pinnedSettlementFees(); unpinned legacy charges
 *          through resolveSettlementFeeConfig() — the same 1% of the
 *          charge amount, which for them IS the requested amount.
 *   - The platform commission (DEFAULT_WITHDRAWAL_COMMISSION_BPS, 5.0%)
 *     is charged on WITHDRAWALS only. 5% is the DEFAULT: an admin can
 *     set a different rate per merchant, and that set rate is final.
 *
 *   - The 3% is BACKGROUND (owner order, 2026-11-27): it is never
 *     added to any amount shown or credited on the admin/merchant
 *     side. Every merchant/admin total — /v1/me/stats, /v1/me/payments,
 *     the CSV export, the admin "Made today" hero — is the REQUESTED
 *     amount (amount_minor − the pinned fee), and the ledger credits
 *     the requested amount less the 1% (GH₵100 requested → GH₵99
 *     lands). The grossed total (requested + 3%) exists only on the
 *     payer-facing side: the prompt, the checkout receipt, the
 *     customer-facing `amount` on the create response, and the
 *     webhook's `amount_charged` / `customer_fee` fields.
 *
 * History (do not re-apply): 2% customer fee set 2026-10-14, raised to
 * 2.5% 2026-10-25, back to 2% 2026-11-23, raised to 3% 2026-11-27 (owner order); settlement deduction 3.5% ->
 * 3% 2026-11-04, then 3% -> 1% by owner correction 2026-11-17 (the
 * site's copy changed that day, the code only caught up 2026-11-23);
 * withdrawal commission 7% -> 5% 2026-11-17 (admin default) and the
 * backend default followed 2026-11-23.
 *
 * UPDATE (owner order, 2026-12-26): the rates are ADMIN-SET variables
 * now — "the percentage/commission percentage is set by the admin".
 * They live on platform_settings (migration 044: collection_fee_bps,
 * withdrawal_commission_bps, customer_fee_bps, payout_platform_fee_bps),
 * read fresh from the DB at transaction creation / payout move time via
 * getCommissionRates() in platform-settings.ts, and changed from Admin
 * → Settings → Fees & commissions. The constants below are only the
 * DEFAULTS those settings are seeded with (and the fail-soft values
 * before migration 044 runs) — at the defaults every figure is exactly
 * what the hard-coded model produced. A rate change applies to NEW
 * transactions immediately: the customer fee and the collection rate
 * are stamped on the charge at creation, payout splits are stamped on
 * the payout/move row, and settled money is never repriced. Still
 * deliberately not env vars. The per-merchant lever also still exists:
 * the admin-set override (migration 015), and for withdrawals the
 * merchant's own requested rate (migration 019) sits underneath it —
 * see resolveWithdrawalCommissionBps.
 *
 * There is NO reserve withholding (owner decision, 2026-10-07, later
 * the same day): the 5% rolling reserve was removed. The 1% is
 * deducted in the settlement entry itself (owner's rule, 2026-10-08):
 * the merchant's credited balance is the requested amount minus that
 * 1% from the moment the payment settles, so the available balance is
 * never the gross. resolveSettlementFeeConfig forces reserveBps to 0;
 * amounts held under the old model still release through the existing
 * reserve_released ledger path.
 * ------------------------------------------------------------------ */

/** DEFAULT merchant-side deposit deduction (1% of the requested amount), taken at settlement when the money comes in. The live rate is the admin-set platform_settings.collection_fee_bps (migration 044), stamped on each charge at creation; this constant is its seed/fail-soft value and the rate pre-044 charges settle at. Owner correction 2026-11-17 (3% -> 1%); the code caught up 2026-11-23 — before that the site said 1% while this constant still read 300. */
export const DEFAULT_COLLECTION_FEE_BPS = 100;
/** @deprecated Alias of DEFAULT_COLLECTION_FEE_BPS — the live rate is admin-set; read getCommissionRates(). */
export const GATEWAY_FEE_BPS = DEFAULT_COLLECTION_FEE_BPS;
/** DEFAULT customer-borne deposit fee (3%), added on top of the requested amount at charge creation (owner order 2026-11-27; replaces the 2% set 2026-11-23). The live rate is the admin-set platform_settings.customer_fee_bps (migration 044); this is its seed/fail-soft value. */
export const DEFAULT_CUSTOMER_FEE_BPS = 300;
/** @deprecated Alias of DEFAULT_CUSTOMER_FEE_BPS — the live rate is admin-set; read getCommissionRates(). */
export const CUSTOMER_FEE_BPS = DEFAULT_CUSTOMER_FEE_BPS;

/** The largest single deposit the platform accepts: 5,000.00 in the charge currency (500_000 minor units), judged on the REQUESTED amount before the customer fee is grossed on top (owner decision, 2026-10-15). Anything above is refused at intent creation on every path (API, checkout, payment links). Hard-coded, same as every limit here. */
export const MAX_DEPOSIT_MINOR = 500_000;

/**
 * The customer fee for a requested amount: bps of the REQUESTED amount,
 * floored — the same integer style as calculateFees, so a ₵100 deposit
 * carries exactly 300 pesewas and the customer is prompted for ₵103.00.
 * Settlement then deducts the pinned fee AND the 1% settlement
 * deduction from the grossed amount: (requested + fee) − pinned fee
 * − 1% of requested = 99% of requested credited.
 */
export function customerFeeMinor(
  requestedMinor: bigint,
  customerFeeBps: number = DEFAULT_CUSTOMER_FEE_BPS,
): bigint {
  return (requestedMinor * BigInt(customerFeeBps)) / 10_000n;
}

/**
 * How a PINNED charge settles (owner's stack, 2026-10-15, rates
 * updated 2026-11-23, gateway 3% -> 1% by owner correction 2026-11-17): the pinned customer fee comes off the
 * grossed amount, and the 1% settlement deduction comes off the
 * REQUESTED amount (the grossed amount minus the pin) — the same
 * base the legacy path prices, since an unpinned charge's amount
 * IS its requested amount. Both settlement paths (callback worker,
 * status poller) price pinned charges through here so they can
 * never drift apart.
 */
export function pinnedSettlementFees(
  amountMinor: bigint,
  pinnedFeeMinor: bigint,
  collectionFeeBps: number = DEFAULT_COLLECTION_FEE_BPS,
): { primemarketpayMinor: bigint; gatewayMinor: bigint; reserveMinor: bigint } {
  const requestedMinor = amountMinor - pinnedFeeMinor;
  return {
    primemarketpayMinor: pinnedFeeMinor,
    gatewayMinor: (requestedMinor * BigInt(collectionFeeBps)) / 10_000n,
    reserveMinor: 0n,
  };
}

/**
 * Owner's rule (2026-11-27, top priority): WHEN CONFIRMING, ADD THE
 * 3%. The charge stores the gross (requested + 3% pin), and Yebeck's
 * figures must add up to that gross under one of the readings below.
 * Anything else is a genuine shortfall and must still escalate —
 * never credit a figure that does not reconcile to the gross.
 *
 * CORRECTION (2026-11-27, live log 15:10:35): ea85ca6's theory was
 * that Yebeck reports the requested amount (gross minus the pin).
 * The live log proves the opposite for the stuck charges — Yebeck's
 * status read reports the gross PLUS its own 0.3% fee, with the fee
 * stated separately (9 charges, all exact: reported - fee == gross,
 * e.g. expected 51000, reported 51153, fee 153; expected 81600,
 * reported 81845, fee 245). The adapter passes both figures through
 * untouched (toStatusResult reads rec.amount / rec.fee directly), so
 * the fee rides in the reported figure because Yebeck puts it there,
 * not because our code adds it. The 'gross-plus-fee' reading is the
 * one the live charges actually need; the other readings stay as
 * accepted fallbacks for the shapes Yebeck has used before.
 *
 * Readings:
 *   - 'gross':         reported == gross (Yebeck reports the total).
 *   - 'requested':     reported == gross - pin (Yebeck reports the
 *                      requested; adding the 3% pin back gives the
 *                      total the customer paid — the owner's rule).
 *   - 'net-plus-fee':  reported + reportedFee == gross (Yebeck
 *                      reports the amount net of its own fee, with
 *                      the fee stated separately).
 *   - 'gross-plus-fee': reported - reportedFee == gross (Yebeck
 *                      reports the gross plus its own fee — the
 *                      live 2026-11-27 shape: amount is the total
 *                      collected including Yebeck's 0.3% fee, fee
 *                      stated separately).
 *
 * WHEN CREDITING, the 3% is DEDUCTED — the merchant is credited
 * requested - 1%, which pinnedSettlementFees already prices. This
 * function only decides CONFIRMATION; it never changes pricing.
 */
export function reportedAmountReconciles(
  reportedMinor: bigint,
  grossMinor: bigint,
  pinnedFeeMinor: bigint | null,
  reportedFeeMinor: bigint | null,
): 'gross' | 'requested' | 'net-plus-fee' | 'gross-plus-fee' | null {
  if (reportedMinor === grossMinor) return 'gross';
  if (pinnedFeeMinor != null && reportedMinor === grossMinor - pinnedFeeMinor) return 'requested';
  if (reportedFeeMinor != null && reportedMinor + reportedFeeMinor === grossMinor) return 'net-plus-fee';
  if (reportedFeeMinor != null && reportedMinor - reportedFeeMinor === grossMinor) return 'gross-plus-fee';
  return null;
}
/** DEFAULT platform commission at withdrawal when neither an admin override nor a merchant request exists. The live platform rate is the admin-set platform_settings.withdrawal_commission_bps (migration 044); this is its seed/fail-soft value. The admin-set per-merchant rate is final. */
export const DEFAULT_WITHDRAWAL_COMMISSION_BPS = 500;

/**
 * Fee calculation.
 *
 * Integer arithmetic throughout: bps of gross, floored. Floating point here
 * would put fractions of a pesewa into the ledger and the trial balance would
 * stop closing — slowly, and only at scale.
 */
export function calculateFees(
  grossMinor: bigint,
  cfg: { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null },
): { primemarketpayMinor: bigint; gatewayMinor: bigint; reserveMinor: bigint } {
  const apply = (bps: number) => (grossMinor * BigInt(bps)) / 10_000n;

  let primemarketpayMinor = apply(cfg.primemarketpayBps);
  if (cfg.capMinor != null && primemarketpayMinor > cfg.capMinor) primemarketpayMinor = cfg.capMinor;

  return {
    primemarketpayMinor,
    gatewayMinor: apply(cfg.gatewayBps),
    reserveMinor: apply(cfg.reserveBps),
  };
}

/**
 * Merges a merchant's per-merchant fee override (if any) on top of the
 * global fee schedule.
 *
 * NULL on either override field falls through to the global value.
 * `gatewayBps` and `capMinor` are never merchant-overridable — gateway cost
 * is what the gateway actually charges, not a business lever, and the cap
 * is a platform-wide safety ceiling.
 *
 * NOTE on the merged `primemarketpayBps`: since the 2026-10-07 fee-model change
 * it no longer prices settlement at all — resolveSettlementFeeConfig()
 * forces it to 0 on the way into calculateFees(). The field is still
 * merged here so this function stays a faithful picture of the merchant's
 * configured rates; the primemarketpayBps value itself now only has meaning as
 * the WITHDRAWAL commission override (resolveWithdrawalCommissionBps).
 */
export function resolveFeeConfig(
  base: { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null },
  override: { primemarketpayBps: number | null; reserveBps: number | null } | null,
): { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null } {
  if (!override) return base;
  return {
    ...base,
    primemarketpayBps: override.primemarketpayBps ?? base.primemarketpayBps,
    reserveBps: override.reserveBps ?? base.reserveBps,
  };
}

/**
 * The fee config a charge actually SETTLES with.
 *
 * This is the one place the settlement rates are applied: the
 * platform commission is ZERO (it is charged at withdrawal now, not
 * here) and the gateway portion is the collection rate the charge
 * was created under — `collectionFeeBps`, stamped on the charge at
 * creation from the admin-set platform rate (migration 044), or the
 * 1% default for charges created before the stamp existed. Whatever
 * a base config or an env var says about either rate never reaches
 * the ledger. The reserve is forced to ZERO (removed by the owner,
 * 2026-10-07 — the 1% is the whole settlement deduction); only the fee
 * cap passes through untouched, as a platform-wide safety ceiling.
 *
 * Every settlement path (callback worker, status poller) must route
 * through this rather than handing calculateFees() a raw config — that
 * is what makes "no platform fee at settlement" a property of the code
 * rather than of the current deployment's environment.
 */
export function resolveSettlementFeeConfig(
  base: { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null },
  override: { primemarketpayBps: number | null; reserveBps: number | null } | null,
  collectionFeeBps: number = DEFAULT_COLLECTION_FEE_BPS,
): { primemarketpayBps: number; gatewayBps: number; reserveBps: number; capMinor?: bigint | null } {
  const resolved = resolveFeeConfig(base, override);
  return { ...resolved, primemarketpayBps: 0, gatewayBps: collectionFeeBps, reserveBps: 0 };
}

/**
 * The ONE resolution order for the withdrawal commission rate:
 *
 *   1. `overrideBps`  — set by an admin per merchant (migration 015,
 *      PATCH /v1/admin/merchants/:id/fees). FINAL. Wins even when it is
 *      0: an admin who sets 0% means 0%, not "fall through to default".
 *   2. `requestedBps` — what the merchant asked for on their application
 *      (migration 019). A request, honoured unless an admin overrode it.
 *   3. `platformBps` — the admin-set platform rate
 *      (platform_settings.withdrawal_commission_bps, migration 044),
 *      read fresh at move/queue time. Wins even when it is 0.
 *   4. DEFAULT_WITHDRAWAL_COMMISSION_BPS (500 = 5.0%) — only when no
 *      platform rate was supplied (pre-044 / unreadable settings).
 *
 * Every withdrawal path — the manual /v1/me/payouts endpoint and the
 * automated queue — resolves through here, so the rate a merchant is
 * charged can never depend on which door they took their money out of.
 * FEE_WITHDRAWAL_BPS no longer sets the rate anywhere.
 */
export function resolveWithdrawalCommissionBps(input: {
  overrideBps?: number | null;
  requestedBps?: number | null;
  platformBps?: number | null;
}): number {
  return input.overrideBps ?? input.requestedBps ?? input.platformBps ?? DEFAULT_WITHDRAWAL_COMMISSION_BPS;
}

/**
 * Withdrawal commission.
 *
 * Separate from `calculateFees`, which is charged when money COMES IN.
 * This one is charged when it goes OUT, and conflating the two would
 * mean a merchant paying a collection fee twice on the same cedi.
 *
 * Integer arithmetic throughout, truncating rather than rounding. A
 * fraction of a pesewa cannot be moved, and rounding up would mean
 * taking a pesewa the merchant never agreed to.
 */
export function calculateWithdrawalCommission(
  grossMinor: bigint,
  cfg: { bps: number; minMinor?: bigint; capMinor?: bigint | null },
): { commissionMinor: bigint; netMinor: bigint } {
  if (grossMinor <= 0n) {
    throw new Error('Withdrawal amount must be positive.');
  }

  let commissionMinor = (grossMinor * BigInt(cfg.bps)) / 10_000n;

  if (cfg.capMinor != null && commissionMinor > cfg.capMinor) commissionMinor = cfg.capMinor;
  if (cfg.minMinor != null && commissionMinor < cfg.minMinor) commissionMinor = cfg.minMinor;

  const netMinor = grossMinor - commissionMinor;

  // A withdrawal that would send nothing, or less than nothing, is
  // refused here rather than producing an unbalanced entry later. It
  // happens with a flat minimum on a very small withdrawal.
  if (netMinor <= 0n) {
    throw new Error(
      `A commission of ${commissionMinor} pesewas leaves nothing to send from ${grossMinor}.`,
    );
  }

  return { commissionMinor, netMinor };
}

/**
 * DEFAULT platform cut of every payout: a flat 2% of the gross, taken
 * ALONGSIDE the withdrawal commission (owner decision, 2026-10-15).
 * FORCED: it stacks on top of every commission rate, including an
 * admin override and a 0% rate. The live rate is the admin-set
 * platform_settings.payout_platform_fee_bps (migration 044); this
 * constant is its seed/fail-soft value. The withdrawal cap, where
 * set, caps the commission only — never this fee.
 */
export const DEFAULT_PAYOUT_PLATFORM_FEE_BPS = 200;
/** @deprecated Alias of DEFAULT_PAYOUT_PLATFORM_FEE_BPS — the live rate is admin-set; read getCommissionRates(). */
export const PAYOUT_PLATFORM_FEE_BPS = DEFAULT_PAYOUT_PLATFORM_FEE_BPS;

/**
 * The full deduction split for a payout of `grossMinor`: the
 * withdrawal commission at the merchant's resolved rate PLUS the
 * flat platform fee. `commissionMinor` on a payout row stores the
 * TOTAL (`totalFeeMinor`) — that is the platform's ledger invariant:
 * every completion path books fee revenue as gross − net (the
 * dispatcher derives it exactly that way), so the two parts travel
 * as one stored figure and every path stays balanced. Payouts
 * created before 2026-10-15 keep the split they were created with;
 * this applies to new requests only.
 */
export function calculatePayoutSplit(
  grossMinor: bigint,
  cfg: { bps: number; capMinor?: bigint | null; platformFeeBps?: number },
): { commissionMinor: bigint; platformFeeMinor: bigint; totalFeeMinor: bigint; netMinor: bigint } {
  const { commissionMinor } = calculateWithdrawalCommission(grossMinor, {
    bps: cfg.bps,
    capMinor: cfg.capMinor ?? null,
  });
  const platformFeeMinor = (grossMinor * BigInt(cfg.platformFeeBps ?? DEFAULT_PAYOUT_PLATFORM_FEE_BPS)) / 10_000n;
  const totalFeeMinor = commissionMinor + platformFeeMinor;
  const netMinor = grossMinor - totalFeeMinor;
  if (netMinor <= 0n) {
    throw new Error(
      `Fees of ${totalFeeMinor} pesewas leave nothing to send from ${grossMinor}.`,
    );
  }
  return { commissionMinor, platformFeeMinor, totalFeeMinor, netMinor };
}