/**
 * Routing engine and failover executor (architecture §19.3, §19.4).
 *
 * This is where "build fallbacks for other gateways" actually happens. Two
 * separate concerns, deliberately separated:
 *
 *   selectProvider()  — which gateway SHOULD carry this charge
 *   executeWithFallback() — what to do when the chosen one refuses
 *
 * The second one is the dangerous half. Failure mode #14: "Failing over an
 * ambiguous charge to a second gateway is the fastest way to double-charge a
 * customer, and multi-gateway is what makes it possible."
 */

import {
  mayFailOver,
  ProviderError,
  type PaymentProvider,
  type ProviderContext,
  type ProviderResult,
  type CollectionRequest,
  type CollectionAck,
  type Network,
  type PaymentMethod,
  type Money,
} from '@primemarketpay/providers-contract';
import type { ProviderRegistry, CircuitBreaker } from './registry.js';

export interface RoutingCriteria {
  readonly method: PaymentMethod;
  readonly network?: Network;
  readonly amount: Money;
  readonly mode: 'test' | 'live';
  /** Merchant pinned a specific gateway. Honoured over cost, but not over safety. */
  readonly pinnedProvider?: string;
  readonly excludedProviders?: readonly string[];
  /**
   * The customer has already been told "approve the prompt on your phone".
   * Only gateways with a direct MoMo prompt may serve this — falling back to a
   * redirect-based gateway mid-flight strands them on a page they didn't expect.
   */
  readonly requiresDirectPrompt?: boolean;
}

export interface RoutingDecision {
  readonly selected: PaymentProvider;
  /** Ordered fallbacks. Logged in full on every charge — see below. */
  readonly fallbackChain: readonly PaymentProvider[];
  readonly candidates: ReadonlyArray<{ key: string; version: string; eligible: boolean; reason: string }>;
  readonly reason: string;
}

const MIN_SUCCESS_RATE = 0.5;

export class RoutingEngine {
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly breaker: CircuitBreaker,
    private readonly maxAttempts = 3,
  ) {}

  selectProvider(c: RoutingCriteria): RoutingDecision | null {
    const all = this.registry.all(c.mode);
    const candidates: Array<{ key: string; version: string; eligible: boolean; reason: string }> = [];
    const eligible: PaymentProvider[] = [];

    for (const p of all) {
      const verdict = this.evaluate(p, c);
      candidates.push({ key: p.key, version: p.version, eligible: verdict.ok, reason: verdict.reason });
      if (verdict.ok) eligible.push(p);
    }

    if (eligible.length === 0) return null;

    // 5. WEIGHTED SELECTION — priority first, then cost, then weight.
    const ranked = eligible.sort((a, b) => {
      const ca = this.registry.configFor(a);
      const cb = this.registry.configFor(b);
      const pri = (ca?.priority ?? 100) - (cb?.priority ?? 100);
      if (pri !== 0) return pri;

      const costDiff = this.estimateCost(a, c) - this.estimateCost(b, c);
      if (costDiff !== 0) return costDiff;

      // Higher weight sorts first; this is what enables a 5% canary.
      return (cb?.weight ?? 1) - (ca?.weight ?? 1);
    });

    const selected = c.pinnedProvider ? (ranked.find((p) => p.key === c.pinnedProvider) ?? ranked[0]) : ranked[0];
    const fallbackChain = ranked.filter((p) => p !== selected).slice(0, this.maxAttempts - 1);

    return {
      selected,
      fallbackChain,
      candidates,
      reason: c.pinnedProvider === selected.key ? 'merchant pin' : 'priority → cost → weight',
    };
  }

  private evaluate(p: PaymentProvider, c: RoutingCriteria): { ok: boolean; reason: string } {
    if (c.excludedProviders?.includes(p.key)) return { ok: false, reason: 'merchant-excluded' };

    // 1. CAPABILITY FILTER
    if (!p.supportsMethod(c.method)) return { ok: false, reason: `method ${c.method} unsupported` };
    if (c.network && !p.supportsNetwork(c.network)) return { ok: false, reason: `network ${c.network} unsupported` };
    if (!p.capabilities.currencies.includes(c.amount.currency)) return { ok: false, reason: `currency unsupported` };
    if (c.amount.amount < p.capabilities.minAmount) return { ok: false, reason: 'below provider minimum' };
    if (p.capabilities.maxAmount !== null && c.amount.amount > p.capabilities.maxAmount)
      return { ok: false, reason: 'above provider maximum' };

    // The UX-continuity filter. Not in the original spec, but it is the
    // difference between a fallback the customer never notices and one that
    // dumps them onto an unexpected hosted page mid-payment.
    if (c.requiresDirectPrompt && !p.capabilities.directMomoPrompt)
      return { ok: false, reason: 'no direct MoMo prompt — would break the promised UX' };

    // 2. HEALTH FILTER
    if (!this.breaker.isClosed(p.key, c.network)) return { ok: false, reason: 'circuit breaker open' };
    const rate = this.breaker.successRate(p.key, c.network);
    if (rate < MIN_SUCCESS_RATE) return { ok: false, reason: `success rate ${(rate * 100).toFixed(0)}% below floor` };

    return { ok: true, reason: 'eligible' };
  }

  /** 4. COST OPTIMISATION — in minor units, from the DB cost_structure. */
  private estimateCost(p: PaymentProvider, c: RoutingCriteria): number {
    const cfg = this.registry.configFor(p);
    const cs = cfg?.costStructure;
    if (!cs) return Number.MAX_SAFE_INTEGER; // unpriced provider sorts last, visibly

    const bps = c.method === 'card' ? (cs.cardCollectionBps ?? cs.momoCollectionBps ?? 0) : (cs.momoCollectionBps ?? 0);
    const variable = (Number(c.amount.amount) * bps) / 10_000;
    const flat = Number(cs.momoCollectionFlatMinor ?? 0n);
    const total = variable + flat;
    const cap = cs.capMinor === null || cs.capMinor === undefined ? Infinity : Number(cs.capMinor);
    return Math.min(total, cap);
  }
}

/* ------------------------------------------------------------------ *
 * Failover executor
 * ------------------------------------------------------------------ */

export interface FailoverOutcome {
  readonly result: ProviderResult<CollectionAck>;
  readonly attempts: ReadonlyArray<{
    providerKey: string;
    adapterVersion: string;
    outcome: 'ok' | 'error';
    errorCode?: string;
    failedOver: boolean;
  }>;
  readonly finalProvider: PaymentProvider;
}

/**
 * Try the selected provider; on a DEFINITIVELY-REJECTED-BEFORE-MONEY-MOVED
 * failure, try the next in the chain.
 *
 * Each attempt is a new ProviderAttempt row against the same Charge (§19.4).
 * The chain is capped at maxAttempts.
 *
 * Read the guard carefully before changing anything here. `mayFailOver` returns
 * false for AMBIGUOUS, and that is the entire point: a timeout means the MNO may
 * already have debited the customer. The correct response is to leave the charge
 * `unknown` and let the status poller resolve it — NOT to send the same money
 * request to a second gateway.
 */
export async function executeWithFallback(
  decision: RoutingDecision,
  req: CollectionRequest,
  ctx: ProviderContext,
  breaker: CircuitBreaker,
  network?: Network,
): Promise<FailoverOutcome> {
  const chain = [decision.selected, ...decision.fallbackChain];
  const attempts: Array<{ providerKey: string; adapterVersion: string; outcome: 'ok' | 'error'; errorCode?: string; failedOver: boolean }> = [];

  // §19.3: log the selected provider, the FULL candidate list, and the reason,
  // on every charge. Without the candidate list you cannot tell "routing chose
  // badly" from "the provider degraded" after the fact.
  ctx.log('info', '[routing] provider selected', {
    chargeId: req.chargeId,
    selected: `${decision.selected.key}@${decision.selected.version}`,
    reason: decision.reason,
    fallbackChain: decision.fallbackChain.map((p) => `${p.key}@${p.version}`),
    candidates: decision.candidates,
  });

  let lastError: ProviderError | null = null;

  for (let i = 0; i < chain.length; i++) {
    const provider = chain[i];
    const attemptNumber = i + 1;

    // Each failover attempt gets its own idempotency key. Reusing the key across
    // gateways is harmless (they don't share a namespace) but reusing it means a
    // retry on the SAME gateway can't be distinguished from a fresh attempt.
    const attemptReq: CollectionRequest = {
      ...req,
      idempotencyKey: attemptNumber === 1 ? req.idempotencyKey : `${req.idempotencyKey}:fo${attemptNumber}`,
    };

    const result = await provider.initiateCollection(attemptReq, ctx);

    if (result.ok) {
      breaker.recordSuccess(provider.key, network);
      attempts.push({ providerKey: provider.key, adapterVersion: provider.version, outcome: 'ok', failedOver: false });
      if (attemptNumber > 1) {
        ctx.log('warn', '[routing] charge succeeded on a FALLBACK provider', {
          chargeId: req.chargeId,
          provider: provider.key,
          attemptNumber,
          primaryError: lastError?.code,
        });
      }
      return { result, attempts, finalProvider: provider };
    }

    const err = result.error;
    lastError = err;
    breaker.recordFailure(provider.key, network);

    const canFailOver = mayFailOver(err, attemptNumber, chain.length);
    attempts.push({
      providerKey: provider.key,
      adapterVersion: provider.version,
      outcome: 'error',
      errorCode: err.code,
      failedOver: canFailOver,
    });

    if (err.pagesOncall) {
      ctx.log('error', `[routing] ${err.code} on ${provider.key} — PAGE ON-CALL`, {
        chargeId: req.chargeId,
        message: err.message,
      });
    }

    if (!canFailOver) {
      // Stop here. Either the error is terminal for the customer, or — worse and
      // more important — money may have moved and re-issuing could double-debit.
      ctx.log(err.code === 'AMBIGUOUS' ? 'error' : 'info', '[routing] halting chain; failover not permitted', {
        chargeId: req.chargeId,
        provider: provider.key,
        errorCode: err.code,
        rationale: err.code === 'AMBIGUOUS' ? 'possible debit — charge is unknown, status query required' : 'terminal or unsafe',
      });
      return { result, attempts, finalProvider: provider };
    }

    ctx.log('warn', '[routing] failing over', {
      chargeId: req.chargeId,
      from: provider.key,
      to: chain[i + 1]?.key,
      errorCode: err.code,
    });
  }

  return {
    result: { ok: false, error: lastError! },
    attempts,
    finalProvider: chain[chain.length - 1],
  };
}
