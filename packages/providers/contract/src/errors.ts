/**
 * Error taxonomy (architecture §7) and the failover policy (§19.4).
 *
 * This file is the single most safety-critical thing in the providers package.
 * Failure mode #14 on the doc's list: "Failing over an ambiguous charge to a
 * second gateway — the fastest way to double-charge a customer, and
 * multi-gateway is what makes it possible."
 *
 * Every adapter MUST map its provider's errors into `ErrorCode`. Anything it
 * cannot map becomes UNKNOWN, which is deliberately not failover-safe.
 */

export type ErrorCode =
  | 'CUSTOMER_ACTION_REQUIRED'
  | 'INSUFFICIENT_FUNDS'
  | 'CUSTOMER_DECLINED'
  | 'CUSTOMER_TIMEOUT'
  | 'INVALID_NUMBER'
  | 'WRONG_NETWORK'
  | 'LIMIT_EXCEEDED'
  | 'DUPLICATE_REFERENCE'
  | 'VALIDATION_REJECTED'   // provider refused before touching the rails
  | 'PROVIDER_UNAVAILABLE'  // connection refused, 502/503, circuit open
  | 'PROVIDER_ERROR'
  | 'AUTH_ERROR'            // our credentials. Page on-call NOW.
  | 'AMBIGUOUS'             // timeout / no response. Money may have moved.
  | 'UNKNOWN';

/**
 * Failover matrix.
 *
 * `true` means: the request was DEFINITIVELY rejected before any money moved,
 * so re-issuing it on another gateway cannot double-charge.
 *
 * When in doubt the answer is `false`. An availability loss is an inconvenience;
 * a double debit on someone's MTN wallet is a refund, a support ticket, a
 * WhatsApp screenshot, and a merchant who tells three other merchants.
 */
export const FAILOVER_SAFE: Record<ErrorCode, boolean> = {
  PROVIDER_UNAVAILABLE: true,   // no debit occurred
  AUTH_ERROR: true,             // our creds broke; also pages on-call
  VALIDATION_REJECTED: true,    // pre-authorisation rejection
  INVALID_NUMBER: false,        // terminal — fix the input, don't retry elsewhere
  WRONG_NETWORK: false,         // terminal — same
  DUPLICATE_REFERENCE: false,   // the first charge may be live. Query it.
  CUSTOMER_DECLINED: false,     // terminal; the customer must act
  INSUFFICIENT_FUNDS: false,    // terminal; the customer must act
  CUSTOMER_TIMEOUT: false,      // the prompt may still be sitting on the handset
  LIMIT_EXCEEDED: false,        // terminal
  CUSTOMER_ACTION_REQUIRED: false, // not an error at all
  AMBIGUOUS: false,             // THE important one. Query status, never re-issue.
  PROVIDER_ERROR: false,        // unexpected — investigate before moving money
  UNKNOWN: false,               // unmapped — default deny
};

/** Errors that should wake someone up regardless of whether we failed over. */
export const PAGES_ONCALL: readonly ErrorCode[] = ['AUTH_ERROR', 'AMBIGUOUS', 'UNKNOWN'];

export class ProviderError extends Error {
  readonly code: ErrorCode;
  readonly providerKey: string;
  readonly adapterVersion: string;
  /** Provider's own code/text, kept verbatim for the fixtures and for support. */
  readonly providerCode?: string;
  readonly httpStatus?: number;
  readonly retryable: boolean;
  readonly raw?: unknown;

  constructor(init: {
    code: ErrorCode;
    message: string;
    providerKey: string;
    adapterVersion: string;
    providerCode?: string;
    httpStatus?: number;
    raw?: unknown;
    cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.name = 'ProviderError';
    this.code = init.code;
    this.providerKey = init.providerKey;
    this.adapterVersion = init.adapterVersion;
    this.providerCode = init.providerCode;
    this.httpStatus = init.httpStatus;
    this.raw = init.raw;
    this.retryable = FAILOVER_SAFE[init.code];
  }

  /** Can this charge be re-issued on a different gateway? */
  get failoverSafe(): boolean {
    return FAILOVER_SAFE[this.code];
  }

  get pagesOncall(): boolean {
    return PAGES_ONCALL.includes(this.code);
  }
}

/* ------------------------------------------------------------------ *
 * Result type — adapters never throw across the boundary
 * ------------------------------------------------------------------ */

export type ProviderResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ProviderError };

export const Ok = <T>(value: T): ProviderResult<T> => ({ ok: true, value });
export const Err = <T>(error: ProviderError): ProviderResult<T> => ({ ok: false, error });

/**
 * Guard used by the routing engine. Kept as a function rather than an inline
 * lookup so there is exactly one place to audit.
 */
export function mayFailOver(err: ProviderError, attemptNumber: number, maxAttempts: number): boolean {
  if (attemptNumber >= maxAttempts) return false;
  return err.failoverSafe;
}
