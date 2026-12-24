/**
 * Yebeck field mapping — the pure core of the adapter.
 *
 * Everything in here is a function of its inputs: turning our canonical
 * vocabulary into Yebeck's and theirs back into ours, and parsing their
 * major-unit amounts without touching a float. The HTTP lives in
 * index.ts (shared HttpClient, attempt records) and client.ts
 * (standalone helpers); keeping the mapping pure is what makes it
 * unit-testable without a network.
 *
 * Verified live 2026-11-26: a GH₵1 MTN collection went
 * pending → successful, fee 0, gateway "doss", reference "MVN-…".
 * Yebeck docs state no signature scheme for webhooks, so callbacks
 * are doorbells — see parseCallbackBody / index.ts verifyCallback.
 */

import type { CanonicalStatus, ErrorCode, Network } from '@primemarketpay/providers-contract';

/* ------------------------------------------------------------------ *
 * Networks
 *
 * Yebeck takes lowercase "mtn" | "telecel" | "at" on collections and
 * disbursements. Our AIRTELTIGO is their "at".
 * ------------------------------------------------------------------ */

export type YebeckNetwork = 'mtn' | 'telecel' | 'at';

export const NETWORK_TO_YEBECK: Readonly<Record<Network, YebeckNetwork>> = {
  MTN: 'mtn',
  TELECEL: 'telecel',
  AIRTELTIGO: 'at',
};

export function toYebeckNetwork(network: Network): YebeckNetwork | null {
  return NETWORK_TO_YEBECK[network] ?? null;
}

/* ------------------------------------------------------------------ *
 * Statuses
 *
 * Yebeck collection/disbursement statuses: "pending" → "successful" /
 * "failed" (and "reversed" on the status read). 'pending' is a PENDING
 * state, never a success: a collection that is pending has not been
 * approved on the handset. Anything unrecognised maps to 'unknown' —
 * never guess 'failed' for a money state we cannot name.
 * ------------------------------------------------------------------ */

export function toCanonicalStatus(status: unknown): CanonicalStatus {
  switch (typeof status === 'string' ? status.toLowerCase() : '') {
    case 'successful':
    case 'succeeded':
    case 'success':
    case 'completed':
      return 'succeeded';
    case 'pending':
    case 'processing':
    case 'queued':
      return 'processing';
    case 'failed':
    case 'failure':
    case 'rejected':
    case 'declined':
    case 'cancelled':
    case 'canceled':
      return 'failed';
    case 'reversed':
    case 'refunded':
      return 'reversed';
    default:
      return 'unknown';
  }
}

/* ------------------------------------------------------------------ *
 * Amounts — Yebeck speaks major-unit NUMBERS on the wire
 * (amount: 1, fee: 7.5), not decimal strings. Parse exactly,
 * string-wise; a float anywhere near money is a pesewa waiting to
 * vanish. Returns null for anything that is not a clean number or
 * decimal string with at most 2dp.
 * ------------------------------------------------------------------ */

export function minorFromMajor(value: unknown): bigint | null {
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

/* ------------------------------------------------------------------ *
 * Envelopes — Yebeck wraps reads in { success, data: { … } }; accept
 * a bare object too so a shape change degrades instead of crashing.
 * ------------------------------------------------------------------ */

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Unwrap { data: { … } } one level; a flat object passes through. */
export function unwrapData(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  const inner = record.data;
  return inner && typeof inner === 'object' && !Array.isArray(inner)
    ? (inner as Record<string, unknown>)
    : record;
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/* ------------------------------------------------------------------ *
 * Errors — Yebeck's error body shape is not documented; cope with
 * { message }, { error: "…" }, and { error: { code, message } }.
 * ------------------------------------------------------------------ */

export interface YebeckErrorBody {
  code?: string;
  message: string;
}

export function parseErrorBody(body: unknown): YebeckErrorBody {
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const err = b.error;
    if (typeof err === 'string' && err.trim()) {
      return { code: typeof b.code === 'string' ? b.code : undefined, message: err };
    }
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      if (typeof e.message === 'string') {
        return { code: typeof e.code === 'string' ? e.code : undefined, message: e.message };
      }
    }
    if (typeof b.message === 'string') {
      return { code: typeof b.code === 'string' ? b.code : undefined, message: b.message };
    }
  }
  return { message: 'Yebeck request failed' };
}

/**
 * Yebeck's failure reason can live in several places: data.message,
 * data.reason, data.detail, data.error (string or { message }), a
 * data.errors array, or the top-level envelope's message/error.
 * The collection/payout 'failed' branches used to read only
 * data.message, so a reason carried anywhere else collapsed to
 * "no reason given" — a GH₵10 ZentraPay deposit failed at
 * initiation on 2026-11-27 with no usable reason, and the failure
 * left no trace anywhere. Check each body in order and return the
 * first non-empty reason, or undefined when nothing names one.
 */
export function extractFailureReason(...bodies: unknown[]): string | undefined {
  for (const body of bodies) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) continue;
    const b = body as Record<string, unknown>;
    for (const key of ['message', 'reason', 'detail']) {
      const v = str(b[key]);
      if (v) return v;
    }
    const err = b.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object' && !Array.isArray(err)) {
      const m = str((err as Record<string, unknown>).message);
      if (m) return m;
    }
    if (Array.isArray(b.errors)) {
      for (const e of b.errors) {
        if (typeof e === 'string' && e.trim()) return e.trim();
        if (e && typeof e === 'object' && !Array.isArray(e)) {
          const m = str((e as Record<string, unknown>).message);
          if (m) return m;
        }
      }
    }
  }
  return undefined;
}

export function toErrorCode(httpStatus: number, err: YebeckErrorBody): ErrorCode {
  const text = `${err.code ?? ''} ${err.message}`.toLowerCase();
  if (/insufficient/.test(text)) return 'INSUFFICIENT_FUNDS';
  if (/duplicate|already exists|idempot/.test(text)) return 'DUPLICATE_REFERENCE';
  if (/limit|maximum|exceed|too large/.test(text)) return 'LIMIT_EXCEEDED';
  if (/not.?found|no account|unregistered|invalid.*(number|msisdn|mobile|account)|unknown.*(number|msisdn|account)/.test(text)) {
    return 'INVALID_NUMBER';
  }
  if (httpStatus === 401 || httpStatus === 403 || /unauthor|forbidden|invalid.*(key|token)|authentication/.test(text)) {
    return 'AUTH_ERROR';
  }
  if (httpStatus === 409) return 'DUPLICATE_REFERENCE';
  if (httpStatus === 400 || httpStatus === 422 || /validation|invalid|required/.test(text)) return 'VALIDATION_REJECTED';
  if (httpStatus === 429 || httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';
  return 'PROVIDER_ERROR';
}

/* ------------------------------------------------------------------ *
 * Webhooks — Yebeck posts
 *   { event: "collection.successful" | "disbursement.successful",
 *     data: { reference, type, status, amount, fee, customer_contact,
 *             network, created_at } }
 * with NO signature scheme in the docs. There is nothing to verify
 * against, so verifyCallback (index.ts) only checks the body parses
 * as a well-formed doorbell, and parseCallback ALWAYS sets
 * requiresStatusQuery — settlement comes only from the status
 * re-query, never from the payload.
 * ------------------------------------------------------------------ */

export interface YebeckWebhookEvent {
  event: string;
  data: Record<string, unknown>;
}

export function parseCallbackBody(rawBody: string): YebeckWebhookEvent | null {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const event = typeof parsed.event === 'string' ? parsed.event : '';
    const data = parsed.data;
    if (!event || !data || typeof data !== 'object' || Array.isArray(data)) return null;
    return { event, data: data as Record<string, unknown> };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Banks — GET /banks (public) returns
 *   { success, data: [{ code, name }] } — Ghana banks, codes 3003xx.
 * ------------------------------------------------------------------ */

export interface YebeckBankEntry {
  code: string;
  name: string;
}

export function parseBankList(json: unknown): YebeckBankEntry[] {
  const record = asRecord(json);
  const list = Array.isArray(json)
    ? json
    : Array.isArray(record.data)
      ? record.data
      : [];
  const out: YebeckBankEntry[] = [];
  for (const item of list as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const code = str(r.code);
    const name = str(r.name);
    if (code && name) out.push({ code, name });
  }
  return out;
}
