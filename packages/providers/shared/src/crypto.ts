/**
 * Crypto helpers for provider auth and callback verification.
 *
 * All three gateways need something from this file, and all three need something
 * *different*, which is the argument for keeping the primitives here and the
 * field-ordering in each adapter's signer:
 *
 *   NALOPAY     HMAC-SHA256 over concatenated request fields  (they sign the REQUEST)
 *   expressPay  no signature at all — a shared secret and an IP allowlist
 *   Flutterwave a static `verif-hash` secret compared constant-time
 */

import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';

/** Hex-encoded HMAC-SHA256. NALOPAY's trans_hash. */
export function hmacSha256Hex(key: string, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

export function hmacSha512Hex(key: string, message: string): string {
  return createHmac('sha512', key).update(message, 'utf8').digest('hex');
}

export function hmacSha256Base64(key: string, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('base64');
}

/**
 * Constant-time string compare.
 *
 * `a === b` on a secret leaks its prefix through timing. It is a small leak and
 * a real one, and the fix costs nothing. Length is compared first via a hash so
 * that unequal lengths don't throw out of timingSafeEqual.
 */
export function secureCompare(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'primemarketpay-cmp').update(a).digest();
  const hb = createHmac('sha256', 'primemarketpay-cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** URL-path-safe token for callback URLs (NALOPAY_API.md §6 ships the token in the path). */
export function generateCallbackToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Outbound merchant webhook signature (architecture §5.5):
 *   X-PrimeMarket Pay-Signature: t=<unix>,v1=<hmac_sha256(t + "." + rawBody, whsec)>
 *
 * Merchants compare in constant time and reject timestamps older than ~5 min.
 * Document that, with a code sample, or they won't do it.
 */
export function signOutboundWebhook(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const v1 = hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  return `t=${timestamp},v1=${v1}`;
}

export function verifyOutboundWebhookSignature(
  secret: string,
  rawBody: string,
  header: string,
  toleranceSeconds = 300,
): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=').map((s) => s.trim()) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds) return false;
  return secureCompare(hmacSha256Hex(secret, `${t}.${rawBody}`), parts.v1 ?? '');
}

/**
 * IP allowlist check with CIDR support.
 *
 * Deliberately fails CLOSED on a malformed rule: a typo'd CIDR that silently
 * widens to "everything" is exactly the kind of bug nobody notices until the
 * forged callback arrives.
 */
export function ipAllowed(ip: string, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true; // empty = disabled, per NALOPAY config semantics
  const target = ipv4ToInt(ip);
  if (target === null) return false;

  for (const rule of allowlist) {
    const trimmed = rule.trim();
    if (!trimmed) continue;
    if (!trimmed.includes('/')) {
      if (ipv4ToInt(trimmed) === target) return true;
      continue;
    }
    const [net, bitsRaw] = trimmed.split('/');
    const bits = Number(bitsRaw);
    const netInt = ipv4ToInt(net);
    if (netInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue; // malformed → no match
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if ((target & mask) >>> 0 === (netInt & mask) >>> 0) return true;
  }
  return false;
}

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}
