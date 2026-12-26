/**
 * Identity tests. Every branch of `authenticate` gets a case, because the
 * failure modes here are "wrong merchant's data" and "test key touches live
 * money" — neither of which shows up in a smoke test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  mintApiKey,
  parseApiKey,
  hashKey,
  verifyKeyHash,
  maskKey,
  mintMerchantPublicId,
  mintWebhookSecret,
  authenticate,
  canTransition,
  testKeysAvailable,
  liveKeysAvailable,
  httpStatusFor,
  sessionCookie,
  clearCookie,
  type ApiKeyRow,
  type MerchantRow,
  type MerchantStatus,
} from '@primemarketpay/identity';

/* ------------------------------------------------------------------ *
 * Key minting
 * ------------------------------------------------------------------ */

test('minted keys match the documented format', () => {
  for (const mode of ['test', 'live'] as const) {
    for (const type of ['secret', 'publishable'] as const) {
      const k = mintApiKey(mode, type);
      const expected = type === 'secret' ? 'sk' : 'pk';
      assert.match(k.plaintext, new RegExp(`^${expected}_${mode}_[A-Za-z0-9]{40}$`));
      assert.equal(k.lookupPrefix.length, 12);
      assert.equal(k.lastFour.length, 4);
      assert.ok(k.plaintext.endsWith(k.lastFour));
    }
  }
});

test('keys are unique across many mints', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) seen.add(mintApiKey('live', 'secret').plaintext);
  assert.equal(seen.size, 2000);
});

test('lookup prefixes are unique enough to index on', () => {
  const prefixes = new Set<string>();
  for (let i = 0; i < 2000; i++) prefixes.add(mintApiKey('live', 'secret').lookupPrefix);
  // 62^12 keyspace — a collision in 2000 draws would mean the RNG is broken.
  assert.equal(prefixes.size, 2000);
});

test('the plaintext is never recoverable from what we store', () => {
  const k = mintApiKey('live', 'secret');
  assert.notEqual(k.keyHash, k.plaintext);
  assert.ok(!k.keyHash.includes(k.plaintext.slice(-8)));
  assert.match(k.keyHash, /^[0-9a-f]{64}$/);
});

test('base62 alphabet has no ambiguous padding or symbols', () => {
  const k = mintApiKey('live', 'secret');
  const secret = k.plaintext.split('_')[2];
  assert.ok(!/[^A-Za-z0-9]/.test(secret), 'no symbols that break URL or shell copy-paste');
});

/* ------------------------------------------------------------------ *
 * Parsing and verification
 * ------------------------------------------------------------------ */

test('parseApiKey extracts type, mode and prefix', () => {
  const k = mintApiKey('test', 'publishable');
  const p = parseApiKey(k.plaintext);
  assert.ok(p);
  assert.equal(p.keyType, 'publishable');
  assert.equal(p.mode, 'test');
  assert.equal(p.lookupPrefix, k.lookupPrefix);
});

test('parseApiKey rejects malformed input without touching the database', () => {
  for (const bad of ['', 'sk_live_short', 'xx_live_' + 'a'.repeat(40), 'sk_prod_' + 'a'.repeat(40), 'sk_live_' + 'a'.repeat(41), 'Bearer sk_live_' + 'a'.repeat(40)]) {
    assert.equal(parseApiKey(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test('verifyKeyHash accepts the right key and rejects near-misses', () => {
  const k = mintApiKey('live', 'secret');
  assert.equal(verifyKeyHash(k.plaintext, k.keyHash), true);
  assert.equal(verifyKeyHash(k.plaintext + 'x', k.keyHash), false);
  assert.equal(verifyKeyHash(k.plaintext.slice(0, -1), k.keyHash), false);
  assert.equal(verifyKeyHash(mintApiKey('live', 'secret').plaintext, k.keyHash), false);
});

test('maskKey never reveals more than the last four', () => {
  const k = mintApiKey('live', 'secret');
  const masked = maskKey(k.plaintext);
  assert.ok(masked.startsWith('sk_live_'));
  assert.ok(masked.endsWith(k.lastFour));
  assert.ok(!masked.includes(k.lookupPrefix), 'the lookup prefix must not leak');
});

test('merchant public ids and webhook secrets follow their own formats', () => {
  assert.match(mintMerchantPublicId(), /^mch_[A-Za-z0-9]{10}$/);
  const w = mintWebhookSecret();
  assert.match(w.plaintext, /^whsec_[A-Za-z0-9]{32}$/);
  assert.equal(w.secretHash, hashKey(w.plaintext));
});

/* ------------------------------------------------------------------ *
 * Onboarding state machine
 * ------------------------------------------------------------------ */

test('test keys are available before KYB clears, live keys are not', () => {
  // This is the whole point of the two-tier key model.
  assert.equal(testKeysAvailable('pending_kyb'), true);
  assert.equal(liveKeysAvailable('pending_kyb'), false);
  assert.equal(liveKeysAvailable('active'), true);
});

test('a rejected merchant can resubmit', () => {
  assert.equal(canTransition('kyb_rejected', 'pending_kyb'), true);
});

test('closed is terminal and active cannot skip backwards', () => {
  assert.equal(canTransition('closed', 'active'), false);
  assert.equal(canTransition('active', 'pending_kyb'), false);
  assert.equal(canTransition('pending_email', 'active'), false, 'must not skip verification');
});

/* ------------------------------------------------------------------ *
 * Authentication
 * ------------------------------------------------------------------ */

function fixture(opts: { status?: MerchantStatus; mode?: 'test' | 'live'; keyType?: 'publishable' | 'secret'; revokedAt?: Date | null } = {}) {
  const minted = mintApiKey(opts.mode ?? 'live', opts.keyType ?? 'secret');
  const key: ApiKeyRow = {
    id: 'key_1',
    merchantId: 'mrc_1',
    mode: minted.mode,
    keyType: minted.keyType,
    keyHash: minted.keyHash,
    revokedAt: opts.revokedAt ?? null,
  };
  const merchant: MerchantRow = { id: 'mrc_1', publicId: 'mch_abc', status: opts.status ?? 'active' };
  return {
    plaintext: minted.plaintext,
    deps: {
      parse: parseApiKey,
      verify: verifyKeyHash,
      lookup: (prefix: string) => (prefix === minted.lookupPrefix ? { key, merchant } : null),
      requireSecretKey: true,
    },
  };
}

test('a valid live secret key on an active merchant authenticates', () => {
  const f = fixture();
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.ctx.merchantId, 'mrc_1');
    assert.equal(r.ctx.mode, 'live');
  }
});

test('a missing header is reported distinctly from a bad key', () => {
  const f = fixture();
  const r = authenticate({ presentedKey: undefined, ...f.deps });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.failure.kind, 'missing');
});

test('an unknown key does not reveal whether it exists', () => {
  const f = fixture();
  const other = mintApiKey('live', 'secret');
  const r = authenticate({ presentedKey: other.plaintext, ...f.deps });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.failure.kind, 'unknown_key');
    assert.equal(r.failure.message, 'Invalid API key.', 'must stay vague — anything else is a probe oracle');
  }
});

test('a revoked key is refused, but a future revocation still works', () => {
  const past = fixture({ revokedAt: new Date(Date.now() - 1000) });
  const r1 = authenticate({ presentedKey: past.plaintext, ...past.deps });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.failure.kind, 'revoked');

  // Rotation grace period: the old key keeps working until the cutoff.
  const future = fixture({ revokedAt: new Date(Date.now() + 86_400_000) });
  const r2 = authenticate({ presentedKey: future.plaintext, ...future.deps });
  assert.equal(r2.ok, true);
});

test('a publishable key cannot create charges', () => {
  const f = fixture({ keyType: 'publishable' });
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.failure.kind, 'wrong_key_type');
});

test('a publishable key is fine where no secret is required', () => {
  const f = fixture({ keyType: 'publishable' });
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps, requireSecretKey: false });
  assert.equal(r.ok, true);
});

test('a live key fails while KYB is still pending, with a message that says so', () => {
  const f = fixture({ status: 'pending_kyb', mode: 'live' });
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.failure.kind, 'mode_not_available');
    assert.match(r.failure.message, /business verification is still in review/);
  }
});

test('a test key works while KYB is pending', () => {
  const f = fixture({ status: 'pending_kyb', mode: 'test' });
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.ctx.mode, 'test');
});

test('a suspended merchant is 403, everything else is 401', () => {
  const f = fixture({ status: 'suspended' });
  const r = authenticate({ presentedKey: f.plaintext, ...f.deps });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.failure.kind, 'merchant_suspended');
    assert.equal(httpStatusFor(r.failure), 403);
    assert.equal(httpStatusFor({ kind: 'revoked', message: '' }), 401);
  }
});

test('a key belonging to one merchant never resolves to another', () => {
  const a = fixture();
  const b = fixture();
  // b's key against a's lookup table: prefix miss, no context returned.
  const r = authenticate({ presentedKey: b.plaintext, ...a.deps });
  assert.equal(r.ok, false);
});

/* ------------------------------------------------------------------ *
 * Signing in before a merchant exists
 * ------------------------------------------------------------------ */

test('the login lookup must not inner-join merchants', async () => {
  // Regression. Under the two-stage model a newly registered user has
  // merchant_id NULL until their application is approved. An inner join
  // silently drops those rows, so a correct password returned "invalid
  // credentials" for every account that had not yet been approved,
  // which is indistinguishable from a typo.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(
    new URL('../packages/api/src/admin.ts', import.meta.url),
    'utf8',
  );

  const loginQuery = source.slice(
    source.indexOf('SELECT mu.id, mu.password_hash'),
    source.indexOf('WHERE lower(mu.email)'),
  );

  assert.match(loginQuery, /LEFT JOIN merchants/, 'login must LEFT JOIN merchants');
  assert.doesNotMatch(
    loginQuery.replace(/LEFT JOIN/g, ''),
    /\bJOIN merchants\b/,
    'an inner join here locks out every user who has not been approved yet',
  );
});

/* ------------------------------------------------------------------ *
 * Session cookies — cross-origin calls (2026-11-23)
 *
 * The web UI calls the API straight at its Railway host, so the
 * session cookie must ride cross-origin: SameSite=None; Secure in
 * production. SameSite=None without Secure is rejected by
 * browsers, so local dev keeps Lax. Clearing must carry the same
 * attributes as the cookie it deletes, or a Secure session
 * survives sign-out.
 * ------------------------------------------------------------------ */

test('session cookie is SameSite=None; Secure in production, Lax locally', () => {
  const prod = sessionCookie('primemarketpay_session', 'tok', { maxAgeSeconds: 3600, secure: true });
  assert.match(prod, /SameSite=None/);
  assert.match(prod, /; Secure/);
  assert.doesNotMatch(prod, /SameSite=Lax/);

  const dev = sessionCookie('primemarketpay_session', 'tok', { maxAgeSeconds: 3600, secure: false });
  assert.match(dev, /SameSite=Lax/);
  assert.doesNotMatch(dev, /SameSite=None/);
  assert.doesNotMatch(dev, /; Secure/);
});

test('clearing a cookie carries the same attributes, or a Secure session survives sign-out', () => {
  const prod = clearCookie('primemarketpay_session', '/', true);
  assert.match(prod, /^primemarketpay_session=;/);
  assert.match(prod, /SameSite=None/);
  assert.match(prod, /; Secure/);
  assert.match(prod, /Max-Age=0/);

  const dev = clearCookie('primemarketpay_session');
  assert.match(dev, /SameSite=Lax/);
  assert.doesNotMatch(dev, /; Secure/);
});
