'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePhone, isValidPhone, formatPhone, COUNTRIES } = require('../public/phone');

test('US numbers are accepted with and without the +1 country code', () => {
  const withCode = normalizePhone('+1 (212) 555-0142');
  assert.equal(withCode.valid, true);
  assert.equal(withCode.country, 'US');
  assert.equal(withCode.e164, '+12125550142');
  assert.equal(withCode.formatted, '+1 (212) 555-0142');

  const national = normalizePhone('212-555-0187');
  assert.equal(national.valid, true);
  assert.equal(national.e164, '+12125550187');
});

test('US numbers reject invalid area and exchange codes', () => {
  assert.equal(isValidPhone('+1 (012) 555-0142'), false);
  assert.equal(isValidPhone('+1 (212) 155-0142'), false);
  assert.equal(isValidPhone('+1 (212) 555-014'), false);
});

test('UK numbers are accepted in national and +44 form', () => {
  const london = normalizePhone('020 7946 0182');
  assert.equal(london.valid, true);
  assert.equal(london.country, 'GB');
  assert.equal(london.e164, '+442079460182');
  assert.equal(london.formatted, '+44 20 7946 0182');

  const mobile = normalizePhone('+44 7700 900318');
  assert.equal(mobile.valid, true);
  assert.equal(mobile.e164, '+447700900318');
  assert.equal(mobile.formatted, '+44 7700 900318');
});

test('UK numbers reject malformed national numbers', () => {
  assert.equal(isValidPhone('020 7946 01'), false);
  assert.equal(isValidPhone('0712 345'), false);
});

test('Non-US/UK/UA numbers are rejected', () => {
  const result = normalizePhone('2348035550142');
  assert.equal(result.valid, false);
  assert.match(result.error, /US \(\+1\), UK \(\+44\) or Ukraine \(\+380\)/);
  assert.equal(isValidPhone('08035550142'), false);
});

test('the country hint chooses between ambiguous ten-digit numbers', () => {
  assert.equal(normalizePhone('2125550142', 'US').country, 'US');
  assert.equal(normalizePhone('2125550142', 'GB').valid, false);
});

test('formatPhone returns a readable value and leaves invalid input untouched', () => {
  assert.equal(formatPhone('2125550142', 'US'), '+1 (212) 555-0142');
  assert.equal(formatPhone('not a number'), 'not a number');
});

test('country metadata exposes the US, UK and Ukraine dialling codes', () => {
  assert.deepEqual(COUNTRIES.map((country) => country.dial), ['1', '44', '380']);
});

test('Ukraine numbers are accepted in +380 and national form', () => {
  const mobile = normalizePhone('+380 50 1234 5678');
  assert.equal(mobile.valid, true);
  assert.equal(mobile.country, 'UA');
  assert.equal(mobile.e164, '+3805012345678');
  assert.equal(mobile.formatted, '+380 501 234 5678');

  const national = normalizePhone('05012345678', 'UA');
  assert.equal(national.valid, true);
  assert.equal(national.country, 'UA');
  assert.equal(national.e164, '+3805012345678');
});

test('Ukraine numbers reject malformed numbers', () => {
  assert.equal(isValidPhone('+380 123'), false);
  assert.equal(isValidPhone('+380 50 123'), false);
  assert.equal(normalizePhone('380501234', 'UA').valid, false);
});
