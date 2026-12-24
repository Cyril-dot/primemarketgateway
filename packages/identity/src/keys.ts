/**
 * API key minting and verification.
 *
 * Key format:  sk_live_9fK2mQx7Lp4vN8rT...
 *              │  │    └─ 40 chars base62 secret
 *              │  └────── mode: test | live
 *              └───────── type: sk (secret) | pk (publishable)
 *
 * The first 12 characters of the secret segment are the `lookup_prefix`, stored
 * in the clear and uniquely indexed. That's what makes verification O(1): find
 * the one candidate row by prefix, then compare the full hash in constant time.
 * Without a prefix you'd have to hash the presented key against every row in the
 * table on every single request, which is both slow and a timing oracle.
 *
 * The plaintext key exists exactly once — in the HTTP response that created it.
 * We store only SHA-256. A merchant who loses their key rotates it; there is no
 * recovery, and that's correct. "We can email you your secret key" means you're
 * storing it reversibly, which means a database dump is a total compromise.
 *
 * Why SHA-256 and not argon2 here, when passwords use argon2: an API key is 40
 * characters of CSPRNG output, so there is no dictionary to attack and no
 * benefit to a slow hash. Passwords are low-entropy and human-chosen, so they
 * need the work factor. Different threat, different tool.
 */

import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

export type ApiMode = 'test' | 'live';
export type ApiKeyType = 'publishable' | 'secret';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SECRET_LENGTH = 40;
const PREFIX_LENGTH = 12;

export interface MintedKey {
  /** Shown to the merchant exactly once. Never persisted. */
  readonly plaintext: string;
  readonly lookupPrefix: string;
  readonly keyHash: string;
  readonly lastFour: string;
  readonly mode: ApiMode;
  readonly keyType: ApiKeyType;
}

/** Rejection-sampled base62 — modulo bias on a credential is avoidable, so avoid it. */
function randomBase62(length: number): string {
  const out: string[] = [];
  const max = 256 - (256 % ALPHABET.length);
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= max) continue; // discard, don't wrap
      out.push(ALPHABET[byte % ALPHABET.length]);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

export function mintApiKey(mode: ApiMode, keyType: ApiKeyType): MintedKey {
  const secret = randomBase62(SECRET_LENGTH);
  const typePrefix = keyType === 'secret' ? 'sk' : 'pk';
  const plaintext = `${typePrefix}_${mode}_${secret}`;

  return {
    plaintext,
    lookupPrefix: secret.slice(0, PREFIX_LENGTH),
    keyHash: hashKey(plaintext),
    lastFour: secret.slice(-4),
    mode,
    keyType,
  };
}

export function hashKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export interface ParsedKey {
  readonly keyType: ApiKeyType;
  readonly mode: ApiMode;
  readonly lookupPrefix: string;
}

/**
 * Parse without touching the database. Cheap rejection of malformed input
 * before we spend a query on it — and it catches the single most common
 * integration mistake, which is a test key against a live endpoint.
 */
export function parseApiKey(presented: string): ParsedKey | null {
  const m = /^(sk|pk)_(test|live)_([A-Za-z0-9]{40})$/.exec(presented.trim());
  if (!m) return null;
  return {
    keyType: m[1] === 'sk' ? 'secret' : 'publishable',
    mode: m[2] as ApiMode,
    lookupPrefix: m[3].slice(0, PREFIX_LENGTH),
  };
}

/** Constant-time hash comparison. Both sides are hex of the same length. */
export function verifyKeyHash(presented: string, storedHash: string): boolean {
  const a = Buffer.from(hashKey(presented), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Webhook signing secrets follow the same rules. whsec_... , hashed, shown once. */
export function mintWebhookSecret(): { plaintext: string; secretHash: string; lastFour: string } {
  const secret = randomBase62(32);
  const plaintext = `whsec_${secret}`;
  return { plaintext, secretHash: hashKey(plaintext), lastFour: secret.slice(-4) };
}

/** mch_7QWv2Kx9Lp — identifies, does not authenticate. Safe in URLs and logs. */
export function mintMerchantPublicId(): string {
  return `mch_${randomBase62(10)}`;
}

/**
 * Redact a key for display or logging: sk_live_••••••••4vN8.
 * Never log a key even partially beyond the last four — the prefix is a
 * database lookup key, and publishing it narrows an attacker's search.
 */
export function maskKey(plaintext: string): string {
  const parsed = parseApiKey(plaintext);
  if (!parsed) return '••••';
  const prefix = plaintext.slice(0, plaintext.lastIndexOf('_') + 1);
  return `${prefix}${'•'.repeat(16)}${plaintext.slice(-4)}`;
}
