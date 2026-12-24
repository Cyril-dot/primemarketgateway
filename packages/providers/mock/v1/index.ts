/**
 * Mock provider adapter.
 *
 * Implements PaymentProvider with no credentials and no network calls, so the
 * whole pipeline — ingress → queue → worker → ledger — can run end to end
 * before any gateway contract exists.
 *
 * It is NOT a toy. It is the fixture every contract test runs against, and it
 * deliberately reproduces the awkward behaviours of the real ones:
 *
 *   * callbacks are unsigned, so `requiresStatusQuery` is true
 *   * a status query can disagree with the callback body
 *   * failure modes are reachable on demand, including AMBIGUOUS
 *
 * Behaviour is driven by the reference string, so a test can ask for a specific
 * outcome without wiring up state:
 *
 *   ref containing 'fail'        → charge fails
 *   ref containing 'timeout'     → AMBIGUOUS (money may have moved)
 *   ref containing 'insufficient'→ INSUFFICIENT_FUNDS
 *   ref containing 'pending'     → stays processing
 *   anything else                → succeeds
 *
 * `mock` is registered in test mode only. There is a guard in the constructor,
 * because a mock provider reachable in live mode would report payments as
 * succeeded that never happened.
 */

import {
  Ok,
  Err,
  ProviderError,
  fromDecimalString,
  type PaymentProvider,
  type ProviderConfigRow,
  type ProviderContext,
  type ProviderResult,
  type CollectionRequest,
  type CollectionAck,
  type PayoutRequest,
  type PayoutAck,
  type StatusResult,
  type RawCallback,
  type ParsedCallbackEvent,
  type VerificationResult,
  type ProviderCapabilities,
  type HealthStatus,
  type CanonicalStatus,
  type Network,
  type PaymentMethod,
} from '@primemarketpay/providers-contract';
import { secureCompare } from '@primemarketpay/providers-shared';

const KEY = 'mock';
const VERSION = 'v1';

function outcomeFor(reference: string): CanonicalStatus {
  const r = reference.toLowerCase();
  if (r.includes('timeout')) return 'unknown';
  if (r.includes('insufficient') || r.includes('fail')) return 'failed';
  if (r.includes('pending')) return 'processing';
  return 'succeeded';
}

export class MockProviderV1 implements PaymentProvider {
  readonly key = KEY;
  readonly version = VERSION;
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  private readonly callbackToken: string;
  /** providerRef → what a status query should report. */
  private readonly outcomes = new Map<string, CanonicalStatus>();

  constructor(cfg: ProviderConfigRow) {
    if (cfg.mode === 'live') {
      throw new Error('The mock provider must never be enabled in live mode — it reports payments that never happened.');
    }
    this.mode = cfg.mode;
    this.callbackToken = cfg.credentials.callbackToken ?? 'mock-token';

    this.capabilities = {
      collections: true,
      payouts: true,
      nativeRefunds: true,
      hostedCheckout: true,
      statusQuery: true,
      cards: true,
      bankTransfer: true,
      directMomoPrompt: true,
      networks: ['MTN', 'TELECEL', 'AIRTELTIGO'],
      currencies: ['GHS'],
      minAmount: 1n,
      maxAmount: null,
      ...cfg.capabilitiesOverride,
    };
  }

  supportsNetwork(n: Network): boolean {
    return this.capabilities.networks.includes(n);
  }

  supportsMethod(_m: PaymentMethod): boolean {
    return true;
  }

  async initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>> {
    const providerRef = `MOCK-${req.reference}`;
    const eventual = outcomeFor(req.reference);
    this.outcomes.set(providerRef, eventual);

    ctx.log('info', '[mock] collection initiated', { providerRef, eventual });

    if (req.reference.toLowerCase().includes('reject')) {
      // A pre-authorisation rejection: definitively refused before the rails
      // were touched, so it is failover-safe.
      return Err(
        new ProviderError({
          code: 'VALIDATION_REJECTED',
          message: 'Mock rejected the request before processing',
          providerKey: KEY,
          adapterVersion: VERSION,
        }),
      );
    }

    return Ok({
      providerRef,
      status: 'requires_action',
      nextAction: {
        type: 'await_prompt',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        ussdFallback: '*170#',
      },
      raw: { mock: true, providerRef },
    });
  }

  async queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>> {
    const status = this.outcomes.get(providerRef) ?? statusFromRef(providerRef);
    ctx.log('info', '[mock] status query', { providerRef, status });

    if (status === 'unknown') {
      // Still ambiguous. The poller keeps asking; nothing is re-issued.
      return Ok({ status: 'unknown', providerRef, raw: { mock: true } });
    }

    return Ok({ status, providerRef, providerTransactionId: `MOCKTX-${providerRef}`, raw: { mock: true } });
  }

  async initiatePayout(req: PayoutRequest): Promise<ProviderResult<PayoutAck>> {
    return Ok({ providerRef: `MOCKPO-${req.reference}`, status: 'processing', raw: { mock: true } });
  }

  async queryPayoutStatus(providerRef: string): Promise<ProviderResult<StatusResult>> {
    return Ok({ status: 'succeeded', providerRef, raw: { mock: true } });
  }

  /** Same posture as the real ones: a path token stands in for a signature. */
  verifyCallback(raw: RawCallback): VerificationResult {
    const supplied = raw.pathParams?.token ?? '';
    if (!supplied || !secureCompare(supplied, this.callbackToken)) {
      return { ok: false, reason: 'bad callback token', alert: true };
    }
    return { ok: true, method: 'shared_secret' };
  }

  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent> {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw.body) as Record<string, unknown>;
    } catch {
      payload = Object.fromEntries(new URLSearchParams(raw.body).entries());
    }

    const providerRef = typeof payload.order_id === 'string' ? payload.order_id : undefined;
    if (!providerRef) {
      return Err(
        new ProviderError({
          code: 'VALIDATION_REJECTED',
          message: 'Mock callback carried no order_id',
          providerKey: KEY,
          adapterVersion: VERSION,
        }),
      );
    }

    const rawAmount = payload.amount;

    return Ok({
      providerRef,
      status: mapStatus(payload.status),
      amount: typeof rawAmount === 'string' ? safeAmount(rawAmount) : undefined,
      metadata: (payload.extra_data as Record<string, unknown>) ?? undefined,
      kind: 'collection',
      // Unsigned, like the real ones. The worker re-queries before touching the
      // ledger, which is the behaviour this mock exists to exercise.
      requiresStatusQuery: true,
      raw: payload,
    });
  }

  async healthCheck(): Promise<HealthStatus> {
    return { state: 'healthy', latencyMs: 0 };
  }
}

function mapStatus(raw: unknown): CanonicalStatus {
  switch (String(raw ?? '').toUpperCase()) {
    case 'COMPLETED':
    case 'SUCCESS':
      return 'succeeded';
    case 'FAILED':
      return 'failed';
    case 'PENDING':
      return 'processing';
    default:
      return 'unknown';
  }
}

function statusFromRef(providerRef: string): CanonicalStatus {
  return outcomeFor(providerRef.replace(/^MOCK-/, ''));
}

function safeAmount(s: string) {
  try {
    return fromDecimalString(s);
  } catch {
    return undefined;
  }
}

export const mockV1Factory = (cfg: ProviderConfigRow) => new MockProviderV1(cfg);
