/**
 * Contract tests for the safety-critical primitives: money
 * rendering, the failover-safety table, the charge state machine,
 * MSISDN handling, and callback/webhook auth helpers. Paystack is
 * the only gateway; these primitives are what its adapter and the
 * ledger share.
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
import { msisdn, ipAllowed, secureCompare, signOutboundWebhook, verifyOutboundWebhookSignature } from '@primemarketpay/providers-shared';

/* ------------------------------------------------------------------ *
 * Money — a one-pesewa error here is a ledger/provider mismatch
 * ------------------------------------------------------------------ */

test('money renders 2dp exactly', () => {
  assert.equal(toDecimalString(money(5000n)), '50.00');
  assert.equal(toDecimalString(money(10n)), '0.10');
  assert.equal(toDecimalString(money(1n)), '0.01');
  assert.equal(toDecimalString(money(11n)), '0.11');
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
  // If this test ever goes red, stop before touching anything.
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
  const err = new ProviderError({ code: 'PROVIDER_UNAVAILABLE', message: 'x', providerKey: 'paystack', adapterVersion: 'v1' });
  assert.equal(mayFailOver(err, 1, 3), true);
  assert.equal(mayFailOver(err, 3, 3), false, 'must not exceed the chain cap');
});

test('an unmapped provider error defaults to deny', () => {
  const err = new ProviderError({ code: 'UNKNOWN', message: 'x', providerKey: 'paystack', adapterVersion: 'v1' });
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
