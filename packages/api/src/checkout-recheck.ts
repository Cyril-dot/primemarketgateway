/**
 * Checkout re-check — the instant-credit fast path (owner order,
 * 2026-11-27: "payment is done and confirmed but takes long to
 * credit the merchant... fix it so its instant immediately after
 * payment is done").
 *
 * THE DELAY IT REMOVES
 *
 * The payer's page polls GET /v1/checkout/:id every 2s in the first
 * minute after the prompt is sent (then 5s, then 15s — see
 * CheckoutFlow) while a prompt is in flight, but that route used
 * to only ever re-read the STORED status. The stored status only
 * changed when (a) a webhook arrived
 * through ingress — dead while ingress 502s — or (b) the worker's
 * status-poller sweep ran, every 120s with a 60s first backoff, or
 * (c) the reconciliation sweep, every 30 minutes. So a payment
 * approved on the handset sat uncredited for 60–180s (worst case
 * 30 minutes) while the page directly above it asked "is it paid
 * yet?" every 5s and was told "not yet".
 *
 * This module is the fix on the read path: when the checkout status
 * is read for a charge that is still settleable, re-query the
 * gateway AT ONCE through StatusPoller.pollOne — the one settlement
 * pipeline (amount guard, legal transitions, idempotent ledger
 * write) — instead of waiting for the next sweep. The sweep
 * intervals were tightened alongside (15s poll sweep, 5m
 * reconciliation, front-loaded backoff), so a payment credits
 * within one page poll (~2s + one gateway round trip) with the page
 * open, and within one sweep tick (~15s) with it closed.
 *
 * HARD RULES (same as the poller — this adds a trigger, never a
 * second way to move money):
 *
 *   - Never flips a charge to paid without provider truth: pollOne
 *     re-queries the gateway and only settles on its answer.
 *   - Never credits twice: the settlement goes through pollOne, so
 *     the guarded status transition and the ledger's idempotency
 *     key (`collection_succeeded:<charge>`) make a second run — a
 *     repeated page poll, a webhook redelivery, a sweep — write
 *     nothing.
 *   - Throttled: a charge polled within the last 3s is skipped, so
 *     a page polling every 2s costs at most one gateway status call
 *     per 3s per in-flight charge, and a gateway outage cannot turn
 *     the checkout page into a status-query hammer (pollOne's own
 *     backoff scheduling updates last_polled_at on failure too).
 *     The 3s quiet (owner order, 2026-11-27 — the payment-link
 *     prompt was not being sent, and once it is, confirmation must
 *     land within ~5s of approval) replaces the original 10s: with
 *     the page polling every 2s in the first minute after the
 *     prompt, a 10s quiet was the binding delay — worst case 10s
 *     throttle + 5s poll phase + gateway round trip ≈ 15s+ after
 *     approval, which is what the owner reported as "takes too much
 *     time". At 3s the worst case is 3s + 2s + one round trip ≈
 *     7s, typically 3–5s. The cost is ~3x the status calls per
 *     in-flight charge (≈20/min at most); a 429/5xx from the
 *     gateway still backs the charge off through pollOne, so a
 *     gateway outage cannot turn the page into a hammer.
 *   - Never fails the read: any error here is swallowed by the
 *     caller and the stored status is returned — a checkout page
 *     must never 500 because the gateway was slow.
 */

export interface RecheckableCharge {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly mode: string;
  readonly status: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly providerKey: string;
  readonly providerRef: string;
  readonly pollAttempts: number;
  readonly createdAt: Date;
  /** Null when the charge has never been polled — due at once. */
  readonly lastPolledAt: Date | null;
  readonly actionStartedAt?: Date | null;
}

export interface CheckoutRecheckDeps {
  /** Loads the charge in pollable shape, or null when it is terminal / unknown. */
  readonly findCharge: (chargePublicId: string) => Promise<RecheckableCharge | null>;
  /** True when an adapter is registered for the key. A charge whose provider is not registered must never reach the poller — pollOne would open a review item for a missing adapter on every page poll. */
  readonly hasProvider: (providerKey: string) => boolean;
  /** The one settlement pipeline. Any outcome is fine — resolved, still pending, error. */
  readonly pollOne: (charge: RecheckableCharge) => Promise<unknown>;
  /** Quiet period between re-queries of the same charge. Default 3_000ms. */
  readonly minQuietMs?: number;
  readonly now?: () => number;
  readonly log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export type RecheckOutcome = 'settled' | 'still_pending' | 'skipped';

/**
 * Re-check one charge right now, if it is due. Returns 'settled' when
 * the poll ran (the charge may or may not have resolved — the caller
 * re-reads the stored status afterwards), 'still_pending' when the
 * poll ran and the charge is still open, and 'skipped' when nothing
 * was asked (terminal/unknown charge, no adapter, or polled too
 * recently). Never throws.
 */
export function makeCheckoutRechecker(deps: CheckoutRecheckDeps): (chargePublicId: string) => Promise<RecheckOutcome> {
  const minQuietMs = deps.minQuietMs ?? 3_000;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => {});

  return async (chargePublicId: string): Promise<RecheckOutcome> => {
    try {
      const charge = await deps.findCharge(chargePublicId);
      // Terminal, 'created', or unknown: nothing to re-query.
      if (!charge) { log('info', `[PM-CONFIRM] recheck skipped charge=${chargePublicId} reason=not_settleable_or_no_attempt`); return 'skipped'; }
      if (!deps.hasProvider(charge.providerKey)) {
        log('warn', `[PM-CONFIRM] recheck skipped charge=${chargePublicId} reason=no_adapter provider=${charge.providerKey}`, { chargeId: chargePublicId, providerKey: charge.providerKey });
        return 'skipped';
      }
      if (charge.lastPolledAt != null && now() - charge.lastPolledAt.getTime() < minQuietMs) {
        log('info', `[PM-CONFIRM] recheck throttled charge=${chargePublicId} stored=${charge.status}`);
        return 'skipped';
      }
      log('info', `[PM-CONFIRM] recheck querying charge=${chargePublicId} stored=${charge.status} ref=${charge.providerRef}`);
      const outcome = (await deps.pollOne(charge)) as { kind?: string } | null;
      return outcome != null && typeof outcome === 'object' && outcome.kind === 'resolved' ? 'settled' : 'still_pending';
    } catch (err) {
      log('warn', 'checkout re-check failed; stored status stands', { chargeId: chargePublicId, error: String(err) });
      return 'skipped';
    }
  };
}
