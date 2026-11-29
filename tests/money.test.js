import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, minorToDecimalString } from '../src/money.js';

test('parses decimal strings to integer minor units', () => {
  assert.equal(parseMoney('12.5'), 1250);
  assert.equal(parseMoney('1,250.50'), 125050);
  assert.equal(parseMoney('£ 99'), 9900);
  assert.equal(parseMoney('0'), 0);
});

test('avoids float drift', () => {
  assert.equal(parseMoney(1.005), 101); // toFixed rounds string-wise, not 100.4999
  assert.equal(parseMoney('0.1') + parseMoney('0.2'), parseMoney('0.3'));
});

test('rejects invalid money', () => {
  for (const bad of ['-5', 'abc', '1.234', '1e5', '', '1,23', '12,34.5', NaN, -1, Infinity]) {
    assert.equal(parseMoney(bad), null, String(bad));
  }
});

test('round-trips to decimal string', () => {
  assert.equal(minorToDecimalString(125050), '1250.50');
  assert.equal(minorToDecimalString(5), '0.05');
});
