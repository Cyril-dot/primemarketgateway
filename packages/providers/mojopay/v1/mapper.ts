/**
 * MojoPay field mapping — the pure core of the adapter.
 *
 * Everything in here is a function of its inputs: turning our canonical
 * vocabulary into MojoPay's and theirs back into ours, parsing their
 * decimal-string amounts without touching a float, and verifying webhook
 * signatures. The HTTP and the token cache live in index.ts; keeping the
 * mapping pure is what makes it unit-testable without a network.
 *
 * Verified live against the MojoPay API on 2026-10-19 (direct collection,
 * portal settlement move, instant payout) and against the published
 * OpenAPI document at omni.mojo-pay.com/doc/openapi.yaml.
 */

import { createHmac } from 'node:crypto';
import type { CanonicalStatus, ErrorCode, Network } from '@primemarketpay/providers-contract';
import { secureCompare } from '@primemarketpay/providers-shared';

/* ------------------------------------------------------------------ *
 * Networks
 *
 * MojoPay's provider codes come from GET /v1/metadata/mobile_providers
 * — observed live: MTN, VODAFONE, AIRTELTIGO. The mapping below is the
 * ONLY hardcoded part (our TELECEL is their VODAFONE — the network
 * behind the Telecel brand in Ghana); the adapter fetches and caches
 * the live list and resolves against it, so a renamed code degrades to
 * "network unsupported" instead of a silently wrong charge.
 * ------------------------------------------------------------------ */

export const NETWORK_TO_PROVIDER_CODE: Readonly<Record<Network, string>> = {
  MTN: 'MTN',
  TELECEL: 'VODAFONE',
  AIRTELTIGO: 'AIRTELTIGO',
};

/**
 * Resolve the provider code to send for a canonical network.
 *
 * `availableCodes` is the live list from /v1/metadata/mobile_providers,
 * or null when that fetch has never succeeded. When the list is known
 * and does NOT carry our mapped code, the network is unsupported on
 * this rail (return null) — guessing a code MojoPay never advertised
 * would put a prompt on the wrong network. When the list is unknown we
 * fall back to the documented mapping: a metadata outage must not take
 * collections down with it.
 */
export function resolveProviderCode(network: Network, availableCodes: readonly string[] | null): string | null {
  const mapped = NETWORK_TO_PROVIDER_CODE[network];
  if (!mapped) return null;
  if (availableCodes && availableCodes.length > 0) {
    const upper = availableCodes.map((c) => String(c).toUpperCase());
    return upper.includes(mapped) ? mapped : null;
  }
  return mapped;
}

/** Prefix fallback for name checks / refunds, mirroring chain-cashout's table. */
export function networkForMsisdn(msisdn: string): Network {
  const local = msisdn.replace(/\D/g, '').replace(/^233/, '0');
  const prefix = local.slice(0, 3);
  if (prefix === '020' || prefix === '050') return 'TELECEL';
  if (prefix === '026' || prefix === '027' || prefix === '056' || prefix === '057') return 'AIRTELTIGO';
  return 'MTN';
}

/* ------------------------------------------------------------------ *
 * Statuses
 * ------------------------------------------------------------------ */

/**
 * MojoPay transaction status → canonical.
 *
 * 'processing' is a PENDING state, never a success: a payout that is
 * still processing has not landed, and a collection that is processing
 * has not been approved on the handset. Anything unrecognised maps to
 * 'unknown' — never guess 'failed' for a money state we cannot name.
 */
export function toCanonicalStatus(status: unknown): CanonicalStatus {
  switch (typeof status === 'string' ? status.toLowerCase() : '') {
    case 'succeeded':
    case 'successful':
    case 'success':
    case 'completed':
      return 'succeeded';
    case 'processing':
    case 'pending':
    case 'queued':
      return 'processing';
    case 'failed':
    case 'failure':
    case 'rejected':
    case 'declined':
    case 'cancelled':
    case 'canceled':
      return 'failed';
    default:
      return 'unknown';
  }
}

/* ------------------------------------------------------------------ *
 * Amounts — MojoPay speaks decimal strings ("10.00"). Parse exactly,
 * string-wise; a float anywhere near money is a pesewa waiting to
 * vanish. Returns null for anything that is not a clean decimal.
 * ------------------------------------------------------------------ */

export function minorFromDecimalString(value: unknown): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    value = value.toFixed(2);
  }
  if (typeof value !== 'string') return null;
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return null;
  const whole = BigInt(m[2] as string);
  const frac = BigInt(((m[3] as string | undefined) ?? '').padEnd(2, '0') || '0');
  const minor = whole * 100n + frac;
  return m[1] === '-' ? -minor : minor;
}

/**
 * What MojoPay will deduct from a collection before settling to us:
 * amount − merchant_settlement_amount, from the collection response.
 * Zero in fee_mode 'on_top' (the customer pays the fee over the
 * amount). Null when the response does not state a settlement figure.
 */
export function settlementDeductionMinor(body: Record<string, unknown>, amountMinor: bigint): bigint | null {
  const settlement = minorFromDecimalString(body.merchant_settlement_amount);
  if (settlement === null) return null;
  const deduction = amountMinor - settlement;
  return deduction >= 0n ? deduction : null;
}

/* ------------------------------------------------------------------ *
 * MojoPay's on-top collection fee.
 *
 * This account's collection fee mode is 'on_top' (account-level
 * config, confirmed live 2026-10-23 against MojoPay's own API: a
 * GHS 10.00 collection returned fee_mode 'on_top', fee_amount '0.18',
 * amount_payable '10.18', merchant_settlement_amount '10.00'). The
 * fee is 1.8% of the SUBMITTED amount, floored to the pesewa —
 * observed live: 10.00 → 0.18; 51.00 → 0.91; 57.80 → 1.04;
 * 306.00 → 5.50 — and it is charged to the PAYER on top of the
 * submitted amount, while the submitted amount itself settles to us
 * in full.
 * ------------------------------------------------------------------ */

export const MOJO_ON_TOP_FEE_BPS = 180;

/** MojoPay's on-top fee for a submitted amount (1.8%, floored). */
export function mojoOnTopFeeMinor(submitMinor: bigint): bigint {
  return (submitMinor * BigInt(MOJO_ON_TOP_FEE_BPS)) / 10_000n;
}

/**
 * The amount to SUBMIT to MojoPay so the payer's total — submission
 * plus MojoPay's on-top fee — equals the charge's pinned gross
 * exactly (owner order 2026-10-23, pin raised to 3% by owner
 * order 2026-11-27: on this rail the customer pays the pinned +3%
 * in TOTAL; MojoPay's 1.8% comes out of that pin instead of
 * stacking on top of it, leaving the platform the remainder of
 * the pin after MojoPay's fee — about 1.2% of the request).
 *
 * Returns the largest submission whose submission + fee does not
 * exceed the gross. Fee flooring means a few gross values have no
 * exact submission (the fee steps over them); for those the payer
 * pays one pesewa UNDER the pinned total — never over it.
 */
export function mojoOnTopSubmitMinor(grossMinor: bigint): bigint {
  if (grossMinor <= 0n) return grossMinor;
  let submit = grossMinor - mojoOnTopFeeMinor(grossMinor);
  if (submit < 0n) submit = 0n;
  while (submit + mojoOnTopFeeMinor(submit) > grossMinor) submit -= 1n;
  while (submit + 1n + mojoOnTopFeeMinor(submit + 1n) <= grossMinor) submit += 1n;
  return submit;
}

/* ------------------------------------------------------------------ *
 * Errors — MojoPay error bodies look like
 *   { "error": { "code": "…", "message": "…", "request_id": "…" } }
 * but the mapper also copes with a bare { message } body.
 * ------------------------------------------------------------------ */

export interface MojoPayErrorBody {
  code?: string;
  message: string;
}

export function parseErrorBody(body: unknown): MojoPayErrorBody {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const err = (b.error ?? null) as Record<string, unknown> | null;
    if (err && typeof err === 'object') {
      return {
        code: typeof err.code === 'string' ? err.code : undefined,
        message: typeof err.message === 'string' ? err.message : 'MojoPay request failed',
      };
    }
    if (typeof b.message === 'string') {
      return { code: typeof b.code === 'string' ? b.code : undefined, message: b.message };
    }
  }
  return { message: 'MojoPay request failed' };
}

export function toErrorCode(httpStatus: number, err: MojoPayErrorBody): ErrorCode {
  const text = `${err.code ?? ''} ${err.message}`.toLowerCase();
  if (/insufficient/.test(text)) return 'INSUFFICIENT_FUNDS';
  if (/duplicate|idempotenc/.test(text)) return 'DUPLICATE_REFERENCE';
  if (/not.?found|no account|unregistered|invalid.*(number|msisdn|mobile)|unknown.*(number|msisdn)/.test(text)) return 'INVALID_NUMBER';
  if (httpStatus === 401 || httpStatus === 403 || /unauthor|forbidden|invalid client|authentication/.test(text)) return 'AUTH_ERROR';
  if (httpStatus === 404) return 'VALIDATION_REJECTED';
  if (httpStatus === 400 || httpStatus === 422 || /validation|invalid|required/.test(text)) return 'VALIDATION_REJECTED';
  if (httpStatus === 429 || httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';
  return 'PROVIDER_ERROR';
}

/* ------------------------------------------------------------------ *
 * Webhooks — MojoPay-Signature: t=<unix>,v1=<hex>
 *   v1 = HMAC-SHA256(webhook secret, "<t>.<raw body>")
 * Webhooks are configured PER API CLIENT in the MojoPay portal; the
 * signing secret is generated when the webhook URL is saved there and
 * reaches us as MOJOPAY_WEBHOOK_SECRET.
 * ------------------------------------------------------------------ */

export function getHeader(headers: Record<string, string>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

export function parseSignatureHeader(value: string): { t: string; v1: string } | null {
  if (!value) return null;
  let t = '';
  let v1 = '';
  for (const part of value.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') t = v;
    if (k === 'v1') v1 = v;
  }
  return t && v1 ? { t, v1 } : null;
}

export function verifyMojoPaySignature(
  signingKey: string,
  rawBody: string,
  headerValue: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): boolean {
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) return false;
  const ts = Number(parsed.t);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > toleranceSeconds) return false;
  const expected = createHmac('sha256', signingKey).update(`${parsed.t}.${rawBody}`, 'utf8').digest('hex');
  return secureCompare(expected, parsed.v1);
}

/**
 * The webhook event envelope, as observed live 2026-10-21:
 * { id: "EVT_…", type: "collection.succeeded", data: { object: { …resource… } } }.
 * The resource (with merchant_reference) nests under data.object —
 * the adapter originally read data.merchant_reference directly, so
 * every real callback failed to resolve and died in the worker while
 * settlement fell back to polling alone. `data` below is normalised
 * to the resource object itself; a flat data (the pre-live assumed
 * shape) still works.
 */
export interface MojoPayWebhookEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export function parseWebhookEvent(rawBody: string): MojoPayWebhookEvent | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    let data = (parsed.data ?? parsed) as Record<string, unknown>;
    if (data && typeof data === 'object' && data.object && typeof data.object === 'object') {
      data = data.object as Record<string, unknown>;
    }
    const id = typeof parsed.id === 'string' ? parsed.id : '';
    if (!type && !id) return null;
    return { id, type, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return null;
  }
}
