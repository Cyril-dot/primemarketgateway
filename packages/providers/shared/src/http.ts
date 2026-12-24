/**
 * Shared HTTP client for all provider adapters.
 *
 * This file enforces two rules centrally so no adapter can get them wrong:
 *
 * 1. A TIMEOUT IS `AMBIGUOUS`, NEVER `failed`.
 *    Architecture §8 and failure mode #2: "Customer debited, merchant not paid,
 *    you find out via Twitter." A request that times out may have reached the
 *    MNO switch. The only correct next move is a status query, never a re-issue.
 *
 * 2. RETRIES ARE ONLY EVER APPLIED TO READS.
 *    `retryable` defaults to false. A collection or payout call must opt out of
 *    retries entirely — that's failure mode #3, blind retry of debits.
 *    NALOPAY_API.md §10 permits 2 retries on collections because reference and
 *    trans_hash are fixed and the credit is idempotent on order_id; we still
 *    don't, because expressPay and Flutterwave offer no such guarantee and one
 *    rule across three gateways beats three rules.
 */

import { ProviderError, type ErrorCode } from '@primemarketpay/providers-contract';
import type { ProviderContext } from '@primemarketpay/providers-contract';
import { redact, redactBody, redactHeaders } from './redact.js';

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly json?: unknown;
  readonly form?: Record<string, string>;
  readonly timeoutMs?: number;
  /** Reads only. Mutating calls must leave this false. */
  readonly retryable?: boolean;
  readonly maxRetries?: number;
  readonly operation: string;
  readonly chargeId?: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly text: string;
  readonly json: unknown;
  readonly latencyMs: number;
}

export interface HttpClientOptions {
  readonly providerKey: string;
  readonly adapterVersion: string;
  readonly defaultTimeoutMs?: number;
  readonly userAgent?: string;
  readonly fetchImpl?: typeof fetch;
}

export class HttpClient {
  private readonly providerKey: string;
  private readonly adapterVersion: string;
  private readonly defaultTimeoutMs: number;
  private readonly userAgent: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: HttpClientOptions) {
    this.providerKey = opts.providerKey;
    this.adapterVersion = opts.adapterVersion;
    // 20s matches NALOPAY_API.md §10 — they hit the telco switch synchronously
    // before answering, so a short timeout produces ambiguity we don't need.
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 20_000;
    this.userAgent = opts.userAgent ?? `PrimeMarket Pay/1.0 (+https://primemarketpay.com)`;
    this.doFetch = opts.fetchImpl ?? fetch;
  }

  async send(req: HttpRequest, ctx: ProviderContext): Promise<HttpResponse> {
    const maxAttempts = req.retryable ? (req.maxRetries ?? 2) + 1 : 1;
    let lastErr: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const startedAt = new Date().toISOString();
      const t0 = Date.now();
      const controller = new AbortController();
      const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs;
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      const { body, contentType } = encodeBody(req);
      const headers: Record<string, string> = {
        'user-agent': this.userAgent,
        'x-correlation-id': ctx.correlationId,
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(req.headers ?? {}),
      };

      try {
        const res = await this.doFetch(req.url, {
          method: req.method,
          headers,
          body,
          signal: controller.signal,
        });
        clearTimeout(timer);

        const text = await res.text();
        const latencyMs = Date.now() - t0;
        const parsed = tryParseJson(text);

        ctx.recordAttempt({
          providerKey: this.providerKey,
          adapterVersion: this.adapterVersion,
          operation: req.operation,
          chargeId: req.chargeId,
          url: stripQuerySecrets(req.url),
          httpMethod: req.method,
          requestBody: body ? redactBody(body, contentType ?? '') : null,
          responseBody: redact(parsed ?? text.slice(0, 4000)),
          httpStatus: res.status,
          latencyMs,
          attemptNumber: attempt,
          outcome: res.ok ? 'ok' : 'error',
          startedAt,
        });

        // 5xx and 429 on a RETRYABLE read: back off and try again.
        if (req.retryable && attempt < maxAttempts && (res.status >= 500 || res.status === 429)) {
          await backoff(attempt);
          continue;
        }

        return {
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          text,
          json: parsed,
          latencyMs,
        };
      } catch (err) {
        clearTimeout(timer);
        const latencyMs = Date.now() - t0;
        const aborted = controller.signal.aborted;

        ctx.recordAttempt({
          providerKey: this.providerKey,
          adapterVersion: this.adapterVersion,
          operation: req.operation,
          chargeId: req.chargeId,
          url: stripQuerySecrets(req.url),
          httpMethod: req.method,
          requestBody: body ? redactBody(body, contentType ?? '') : null,
          responseBody: { error: aborted ? 'timeout' : String(err) },
          latencyMs,
          attemptNumber: attempt,
          outcome: aborted ? 'timeout' : 'error',
          startedAt,
        });

        lastErr = err;

        if (aborted) {
          // THE important branch. Do not retry, do not mark failed.
          ctx.log('error', `[${this.providerKey}] TIMEOUT after ${latencyMs}ms — charge is AMBIGUOUS, status query required`, {
            operation: req.operation,
            chargeId: req.chargeId,
            correlationId: ctx.correlationId,
          });
          throw new ProviderError({
            code: 'AMBIGUOUS',
            message: `${this.providerKey} timed out after ${timeoutMs}ms on ${req.operation}. Money may have moved — query status, never re-issue.`,
            providerKey: this.providerKey,
            adapterVersion: this.adapterVersion,
            cause: err,
          });
        }

        // A transport error before the request was accepted: no debit occurred.
        if (attempt < maxAttempts) {
          await backoff(attempt);
          continue;
        }

        throw new ProviderError({
          code: 'PROVIDER_UNAVAILABLE',
          message: `${this.providerKey} unreachable on ${req.operation}: ${String(err)}`,
          providerKey: this.providerKey,
          adapterVersion: this.adapterVersion,
          cause: err,
        });
      }
    }

    throw new ProviderError({
      code: 'PROVIDER_UNAVAILABLE',
      message: `${this.providerKey} exhausted attempts on ${req.operation}: ${String(lastErr)}`,
      providerKey: this.providerKey,
      adapterVersion: this.adapterVersion,
      cause: lastErr,
    });
  }

  /** Map an HTTP status to a canonical code when the body gave us nothing better. */
  httpStatusToCode(status: number): ErrorCode {
    if (status === 401 || status === 403) return 'AUTH_ERROR';
    if (status === 400 || status === 422) return 'VALIDATION_REJECTED';
    if (status === 409) return 'DUPLICATE_REFERENCE';
    if (status === 429) return 'PROVIDER_UNAVAILABLE';
    if (status >= 500) return 'PROVIDER_UNAVAILABLE';
    return 'PROVIDER_ERROR';
  }

  error(code: ErrorCode, message: string, extra: { providerCode?: string; httpStatus?: number; raw?: unknown } = {}): ProviderError {
    return new ProviderError({
      code,
      message,
      providerKey: this.providerKey,
      adapterVersion: this.adapterVersion,
      ...extra,
    });
  }
}

function encodeBody(req: HttpRequest): { body?: string; contentType?: string } {
  if (req.form) {
    return { body: new URLSearchParams(req.form).toString(), contentType: 'application/x-www-form-urlencoded' };
  }
  if (req.json !== undefined) {
    return { body: JSON.stringify(req.json), contentType: 'application/json' };
  }
  return {};
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** expressPay's checkout URL carries the token in the query string. Don't log it. */
function stripQuerySecrets(url: string): string {
  try {
    const u = new URL(url);
    for (const k of ['token', 'api-key', 'api_key', 'access_token']) {
      if (u.searchParams.has(k)) u.searchParams.set(k, '***');
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Exponential backoff with full jitter — avoids retry storms when a gateway wobbles. */
async function backoff(attempt: number): Promise<void> {
  const base = Math.min(250 * 2 ** (attempt - 1), 4_000);
  await new Promise((r) => setTimeout(r, Math.random() * base));
}
