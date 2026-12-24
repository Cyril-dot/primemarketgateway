/**
 * The provider adapter contract (architecture §7).
 *
 * Adding a gateway = one new folder under packages/providers/, one registry
 * entry, one config row. If a new gateway requires touching packages/core/,
 * the abstraction has leaked — fix that before adding the third provider.
 */

import type { ProviderResult } from './errors.js';
import type {
  CollectionRequest,
  CollectionAck,
  PayoutRequest,
  PayoutAck,
  StatusResult,
  RawCallback,
  ParsedCallbackEvent,
  VerificationResult,
  ProviderCapabilities,
  HealthStatus,
  Network,
  PaymentMethod,
} from './types.js';

/**
 * One row per HTTP call to a provider (architecture §2). "When a merchant
 * disputes something in nine months, this table is your only friend."
 * The adapter emits these; the core persists them.
 */
export interface ProviderAttemptRecord {
  readonly providerKey: string;
  readonly adapterVersion: string;
  readonly operation: string;
  readonly chargeId?: string;
  readonly url: string;
  readonly httpMethod: string;
  readonly requestBody: unknown;   // already redacted
  readonly responseBody: unknown;  // already redacted
  readonly httpStatus?: number;
  readonly latencyMs: number;
  readonly attemptNumber: number;
  readonly outcome: 'ok' | 'error' | 'timeout';
  readonly providerRef?: string;
  readonly startedAt: string;
}

export type ProviderAttemptSink = (rec: ProviderAttemptRecord) => void;

export interface ProviderContext {
  readonly recordAttempt: ProviderAttemptSink;
  readonly log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Threaded into every log line, span and provider call. */
  readonly correlationId: string;
  /** Adapter-specific pass-through metadata (e.g. Moolre OTP context). */
  readonly meta?: Record<string, unknown>;
}

export interface PaymentProvider {
  readonly key: string;              // 'nalo' | 'expresspay' | 'flutterwave'
  readonly version: string;          // 'v1' | 'v4' — side-by-side, never in-place (§19.5)
  readonly mode: 'test' | 'live';
  readonly capabilities: ProviderCapabilities;

  initiateCollection(req: CollectionRequest, ctx: ProviderContext): Promise<ProviderResult<CollectionAck>>;
  queryCollectionStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>>;

  initiatePayout(req: PayoutRequest, ctx: ProviderContext): Promise<ProviderResult<PayoutAck>>;
  queryPayoutStatus(providerRef: string, ctx: ProviderContext): Promise<ProviderResult<StatusResult>>;

  /** Runs in the ingress app. Must not do I/O — it has a 50ms budget. */
  verifyCallback(raw: RawCallback): VerificationResult;
  /** Runs in the worker, after the raw body is safely persisted. */
  parseCallback(raw: RawCallback): ProviderResult<ParsedCallbackEvent>;

  supportsNetwork(n: Network): boolean;
  supportsMethod(m: PaymentMethod): boolean;
  healthCheck(): Promise<HealthStatus>;

  /**
   * Optional — only meaningful for gateways that support NGN ussd/bank
   * transfer (currently Flutterwave only). Returns the numeric bank codes
   * a checkout UI needs to build a bank picker for `ussd` charges, since
   * asking a customer to type their own bank's code from memory is not
   * realistic. Adapters without NGN support simply omit this method
   * rather than implementing a stub that always throws — check for its
   * presence with `'listBanks' in provider` before calling.
   */
  listBanks?(country: 'NG' | 'GH', ctx: ProviderContext): Promise<ProviderResult<BankListEntry[]>>;
}

export interface BankListEntry {
  readonly code: string;
  readonly name: string;
}

export type ProviderFactory = (cfg: ProviderConfigRow) => PaymentProvider;

/** Architecture §19.1: provider config lives in the database, not in code. */
export interface ProviderConfigRow {
  readonly providerKey: string;
  readonly adapterVersion: string;
  readonly mode: 'test' | 'live';
  readonly enabled: boolean;
  readonly priority: number;
  readonly weight: number;
  readonly baseUrl: string;
  /** Resolved from Secrets Manager by the caller. Never read process.env in an adapter. */
  readonly credentials: Readonly<Record<string, string>>;
  readonly capabilitiesOverride?: Partial<ProviderCapabilities>;
  readonly costStructure?: {
    readonly momoCollectionBps?: number;
    readonly momoCollectionFlatMinor?: bigint;
    readonly cardCollectionBps?: number;
    readonly payoutFlatMinor?: bigint;
    readonly capMinor?: bigint | null;
  };
  readonly healthStatus?: string;
}
