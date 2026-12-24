/**
 * Redaction. Runs before any payload reaches a log file OR the provider_attempts
 * table — that table is long-lived and widely read, so an unredacted secret in
 * it is a durable breach, not a transient one.
 *
 * NALOPAY_API.md §11 is explicit about why `trans_hash` is on the list: it is a
 * *valid signature*. Replaying it authorises a charge. Same reasoning applies to
 * expressPay's `api-key` and Flutterwave's bearer token.
 */

const SECRET_KEYS = new Set(
  [
    // NALOPAY
    'trans_hash', 'token', 'merchant_id', 'callback', 'callback_url', 'secret_key', 'basic_auth',
    // expressPay
    'api-key', 'api_key', 'apikey', 'merchant-id',
    // Flutterwave
    'client_secret', 'client_id', 'access_token', 'secret_hash', 'encryption_key',
    // generic
    'authorization', 'password', 'pin', 'otp', 'card-number', 'card_number', 'cvv', 'card-cvv',
  ].map((k) => k.toLowerCase()),
);

const PHONE_KEYS = new Set(
  ['phone', 'phone_number', 'phonenumber', 'msisdn', 'account_number', 'accountnumber', 'customer_number',
   // Yebeck names the contact/customer fields differently on its
   // responses — mask those too (2026-11-27: the initiation-failure
   // log line redacts the Yebeck body through here).
   'customer_msisdn', 'customer_contact', 'recipient_msisdn', 'recipient_contact'].map((k) =>
    k.toLowerCase(),
  ),
);

export const REDACTED = '***REDACTED***';

/** 0536064739 -> 053****739. Ghana DPA (Act 843) — PII masked in every log. */
export function maskPhone(v: string): string {
  const digits = v.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

export function maskEmail(v: string): string {
  const at = v.indexOf('@');
  if (at <= 0) return '***';
  const name = v.slice(0, at);
  return `${name[0]}***${v.slice(at)}`;
}

/**
 * Deep-redact. Walks nested objects because NALOPAY nests credentials inside a
 * `merchant` object one level down, and a top-level-only pass would miss them.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '***DEPTH***';
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (typeof value !== 'object') return value;

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (SECRET_KEYS.has(lk)) out[k] = REDACTED;
    else if (PHONE_KEYS.has(lk) && typeof v === 'string') out[k] = maskPhone(v);
    else if (lk === 'email' && typeof v === 'string') out[k] = maskEmail(v);
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

/** Redact a form-urlencoded or JSON body given as a string. Never throws. */
export function redactBody(body: string, contentType = ''): unknown {
  try {
    if (contentType.includes('form-urlencoded') || (!contentType && !body.trimStart().startsWith('{'))) {
      const params = new URLSearchParams(body);
      return redact(Object.fromEntries(params.entries()));
    }
    return redact(JSON.parse(body));
  } catch {
    return '***UNPARSEABLE_BODY***';
  }
}

export function redactHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    out[k] = SECRET_KEYS.has(k.toLowerCase()) ? REDACTED : v;
  }
  return out;
}
