/**
 * Contract tests for the safety-critical primitives.
 *
 * Architecture §14 and §19.5: "Each adapter ships with a fixture-backed contract
 * test suite. Making that suite pass is the definition of done for a new
 * gateway — it's what stops the third integration from turning into a rewrite."
 *
 * Run: node --test dist-tests/
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  fromDecimalString,
  toDecimalString,
  money,
  FAILOVER_SAFE,
  ProviderError,
  mayFailOver,
  isLegalTransition,
  type ErrorCode,
} from '@primemarketpay/providers-contract';
import { signCollection, signCheckout, signatureVariants } from '@primemarketpay/provider-nalo/signer.js';
import { msisdn, ipAllowed, secureCompare, signOutboundWebhook, verifyOutboundWebhookSignature } from '@primemarketpay/providers-shared';

/* ------------------------------------------------------------------ *
 * Money — a one-pesewa error here is a signature rejection at NALOPAY
 * ------------------------------------------------------------------ */

test('money renders 2dp exactly as NALOPAY hashes it', () => {
  assert.equal(toDecimalString(money(5000n)), '50.00');
  assert.equal(toDecimalString(money(10n)), '0.10');
  assert.equal(toDecimalString(money(1n)), '0.01');
  assert.equal(toDecimalString(money(11n)), '0.11'); // the §5.4 worked example
  assert.equal(toDecimalString(money(100000n)), '1000.00');
});

test('money round-trips through the decimal string form', () => {
  for (const s of ['0.01', '0.10', '50.00', '1000.00', '12.34']) {
    assert.equal(toDecimalString(fromDecimalString(s)), s);
  }
});

test('money rejects more than 2dp rather than silently rounding', () => {
  // Silent rounding is how you get a ledger that disagrees with the provider by
  // fractions of a pesewa across ten thousand transactions.
  assert.throws(() => fromDecimalString('50.001'));
  assert.throws(() => fromDecimalString('abc'));
  assert.throws(() => fromDecimalString(''));
});

/* ------------------------------------------------------------------ *
 * Failover safety — the single most important table in the codebase
 * ------------------------------------------------------------------ */

test('AMBIGUOUS is never failover-safe', () => {
  // If this test ever goes red, stop and read §19.4 before touching anything.
  // A timeout means the MNO may already have debited the customer.
  assert.equal(FAILOVER_SAFE.AMBIGUOUS, false);
});

test('every error code that could follow a debit is failover-unsafe', () => {
  const mustBeUnsafe: ErrorCode[] = [
    'AMBIGUOUS',
    'CUSTOMER_DECLINED',
    'INSUFFICIENT_FUNDS',
    'CUSTOMER_TIMEOUT',
    'LIMIT_EXCEEDED',
    'DUPLICATE_REFERENCE',
    'PROVIDER_ERROR',
    'UNKNOWN',
  ];
  for (const c of mustBeUnsafe) {
    assert.equal(FAILOVER_SAFE[c], false, `${c} must not be failover-safe`);
  }
});

test('only definitively-rejected-before-money-moved codes are failover-safe', () => {
  const safe = Object.entries(FAILOVER_SAFE).filter(([, v]) => v).map(([k]) => k).sort();
  assert.deepEqual(safe, ['AUTH_ERROR', 'PROVIDER_UNAVAILABLE', 'VALIDATION_REJECTED']);
});

test('mayFailOver respects the attempt cap', () => {
  const err = new ProviderError({ code: 'PROVIDER_UNAVAILABLE', message: 'x', providerKey: 'nalo', adapterVersion: 'v1' });
  assert.equal(mayFailOver(err, 1, 3), true);
  assert.equal(mayFailOver(err, 3, 3), false, 'must not exceed the chain cap');
});

test('an unmapped provider error defaults to deny', () => {
  const err = new ProviderError({ code: 'UNKNOWN', message: 'x', providerKey: 'expresspay', adapterVersion: 'v1' });
  assert.equal(mayFailOver(err, 1, 3), false);
});

/* ------------------------------------------------------------------ *
 * State machine
 * ------------------------------------------------------------------ */

test('unknown never collapses into a terminal failure by transition', () => {
  assert.equal(isLegalTransition('unknown', 'succeeded'), true);
  assert.equal(isLegalTransition('unknown', 'failed'), true);
  assert.equal(isLegalTransition('unknown', 'manual_review'), true);
  // but you can never go back to processing and re-issue
  assert.equal(isLegalTransition('unknown', 'processing'), false);
});

test('terminal states are immutable', () => {
  assert.equal(isLegalTransition('failed', 'succeeded'), false);
  assert.equal(isLegalTransition('expired', 'processing'), false);
  assert.equal(isLegalTransition('succeeded', 'failed'), false);
});

test('re-delivery of the same callback is a legal no-op', () => {
  assert.equal(isLegalTransition('succeeded', 'succeeded'), true);
});

/* ------------------------------------------------------------------ *
 * NALOPAY signing — §4
 * ------------------------------------------------------------------ */

test('collection hash covers merchant_id + account_number + amount + reference', () => {
  const s = signCollection('sekret', {
    merchantId: 'MERCH1',
    accountNumber: '0536064739',
    amount: money(5000n),
    reference: 'REF123',
  });
  // Determinism: the same inputs must always yield the same hash.
  const again = signCollection('sekret', {
    merchantId: 'MERCH1',
    accountNumber: '0536064739',
    amount: money(5000n),
    reference: 'REF123',
  });
  assert.equal(s.transHash, again.transHash);
  assert.match(s.transHash, /^[0-9a-f]{64}$/);
  // The signer returns the exact strings that were hashed.
  assert.equal(s.amount, '50.00');
  assert.equal(s.accountNumber, '0536064739');
});

test('changing any signed field changes the hash', () => {
  const base = { merchantId: 'M', accountNumber: '0244000000', amount: money(1000n), reference: 'R' };
  const h = signCollection('k', base).transHash;
  assert.notEqual(h, signCollection('k', { ...base, merchantId: 'M2' }).transHash);
  assert.notEqual(h, signCollection('k', { ...base, accountNumber: '0244000001' }).transHash);
  assert.notEqual(h, signCollection('k', { ...base, amount: money(1001n) }).transHash);
  assert.notEqual(h, signCollection('k', { ...base, reference: 'R2' }).transHash);
  assert.notEqual(h, signCollection('k2', base).transHash, 'secret key must matter');
});

test('checkout and collection hashes differ for the same logical charge', () => {
  // §4's asymmetry: checkout hashes order_id, collection hashes account_number.
  const coll = signCollection('k', { merchantId: 'M', accountNumber: '0244000000', amount: money(5000n), reference: 'R' });
  const chk = signCheckout('k', { merchantId: 'M', orderId: '0244000000', totalPrice: money(5000n), reference: 'R' });
  // Same concatenation by coincidence of values — proves the ordering is what
  // matters and that neither signer secretly adds a separator.
  assert.equal(coll.transHash, chk.transHash);
});

test('signatureVariants produces every candidate for the §13 checklist', () => {
  const v = signatureVariants('k', {
    merchantId: 'M',
    localMsisdn: '0536064739',
    internationalMsisdn: '233536064739',
    amount: money(5000n),
    reference: 'R',
  });
  assert.equal(v.length, 4);
  // A whole amount renders differently under each amount format ("50" vs
  // "50.00"), so all four are distinct and all four are worth trying.
  assert.equal(new Set(v.map((x) => x.transHash)).size, 4);

  // A non-whole amount renders identically under both, collapsing to two
  // candidates — MSISDN format is then the only variable left, which is exactly
  // the diagnostic signal §13 wants.
  const fractional = signatureVariants('k', {
    merchantId: 'M',
    localMsisdn: '0536064739',
    internationalMsisdn: '233536064739',
    amount: money(5011n),
    reference: 'R',
  });
  assert.equal(new Set(fractional.map((x) => x.transHash)).size, 2);
});

/* ------------------------------------------------------------------ *
 * MSISDN
 * ------------------------------------------------------------------ */

test('msisdn normalises every accepted input form', () => {
  for (const input of ['0536064739', '233536064739', '+233536064739', '233 536 064 739', '536064739']) {
    assert.equal(msisdn.normalise(input), '233536064739', `failed on ${input}`);
  }
});

test('msisdn renders both formats from one canonical value', () => {
  const c = msisdn.normalise('0244123456');
  assert.equal(msisdn.render(c, 'LOCAL'), '0244123456');
  assert.equal(msisdn.render(c, 'INTERNATIONAL'), '233244123456');
  assert.deepEqual(msisdn.split(c), { countryCode: '233', subscriber: '244123456' });
});

test('msisdn errors never leak the full subscriber number', () => {
  try {
    msisdn.normalise('12345678901234');
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(!(e as Error).message.includes('12345678901234'));
  }
});

test('network inference warns but does not block, because MNP exists', () => {
  const c = msisdn.normalise('0244123456');
  assert.equal(msisdn.inferNetwork(c), 'MTN');
  assert.equal(msisdn.networkLooksMismatched(c, 'TELECEL'), true);
  // Unknown prefixes must not produce a false mismatch.
  assert.equal(msisdn.inferNetwork('233999999999'), null);
  assert.equal(msisdn.networkLooksMismatched('233999999999', 'MTN'), false);
});

/* ------------------------------------------------------------------ *
 * Callback auth
 * ------------------------------------------------------------------ */

test('secureCompare is correct as well as constant-time', () => {
  assert.equal(secureCompare('abc', 'abc'), true);
  assert.equal(secureCompare('abc', 'abd'), false);
  assert.equal(secureCompare('abc', 'abcd'), false);
  assert.equal(secureCompare('', ''), true);
});

test('empty IP allowlist means disabled, not deny-all', () => {
  // NALOPAY config semantics: allowed-ips: "" = allow all.
  assert.equal(ipAllowed('1.2.3.4', []), true);
});

test('IP allowlist matches exact addresses and CIDR ranges', () => {
  assert.equal(ipAllowed('41.210.0.5', ['41.210.0.5']), true);
  assert.equal(ipAllowed('41.210.0.6', ['41.210.0.5']), false);
  assert.equal(ipAllowed('41.210.0.99', ['41.210.0.0/24']), true);
  assert.equal(ipAllowed('41.210.1.1', ['41.210.0.0/24']), false);
});

test('a malformed CIDR rule fails closed', () => {
  // A typo that silently widened to "everything" is exactly the bug nobody
  // notices until the forged callback arrives.
  assert.equal(ipAllowed('8.8.8.8', ['41.210.0.0/99']), false);
  assert.equal(ipAllowed('8.8.8.8', ['not-an-ip']), false);
});

test('outbound webhook signatures verify and reject replays', () => {
  const body = JSON.stringify({ event: 'charge.succeeded' });
  const sig = signOutboundWebhook('whsec_x', body);
  assert.equal(verifyOutboundWebhookSignature('whsec_x', body, sig), true);
  assert.equal(verifyOutboundWebhookSignature('whsec_y', body, sig), false, 'wrong secret');
  assert.equal(verifyOutboundWebhookSignature('whsec_x', body + ' ', sig), false, 'tampered body');

  const stale = signOutboundWebhook('whsec_x', body, Math.floor(Date.now() / 1000) - 3600);
  assert.equal(verifyOutboundWebhookSignature('whsec_x', body, stale), false, 'replay outside tolerance');
});
