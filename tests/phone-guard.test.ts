/**
 * No number block (owner order 2026-12-27): phone-guard module is
 * normalisation only — no blockade, no in-flight wait.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseGhPhone } from '@primemarketpay/api';

const PHONE = '233244123456';

test('normaliseGhPhone unifies local, +233 and 233 forms and rejects junk', () => {
  assert.equal(normaliseGhPhone('0244123456'), PHONE);
  assert.equal(normaliseGhPhone('+233244123456'), PHONE);
  assert.equal(normaliseGhPhone('233244123456'), PHONE);
  assert.equal(normaliseGhPhone('244 123 456'), PHONE);
  assert.equal(normaliseGhPhone(''), null);
  assert.equal(normaliseGhPhone(undefined), null);
  assert.equal(normaliseGhPhone('12'), null);
});
