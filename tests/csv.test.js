import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, toCSV, rowsToObjects } from '../src/csv.js';

test('parses quotes, embedded commas/newlines, CRLF and BOM', () => {
  const text = '﻿customer,value\r\n"Smith, J",10\r\n"Line\nBreak","5"\r\n"He said ""hi""",1\r\n\r\n';
  assert.deepEqual(parseCSV(text), [['customer', 'value'], ['Smith, J', '10'], ['Line\nBreak', '5'], ['He said "hi"', '1']]);
});

test('handles missing trailing newline and empty fields', () => {
  assert.deepEqual(parseCSV('a,b,c\n1,,3'), [['a', 'b', 'c'], ['1', '', '3']]);
});

test('export neutralises spreadsheet formula injection but keeps negatives', () => {
  const out = toCSV([['=HYPERLINK("x")', '+cmd', '@SUM(A1)', '-12.50', 'ok']]);
  assert.equal(out, `"'=HYPERLINK(""x"")",'+cmd,'@SUM(A1),-12.50,ok\r\n`);
});

test('round trip', () => {
  const rows = [['a,b', 'c"d', 'e\nf']];
  assert.deepEqual(parseCSV(toCSV(rows)), rows);
});

test('header aliases and required-column detection', () => {
  const aliases = { date: ['date'], ww: ['wakawax', 'ww'], card: ['card', 'cc'] };
  const { objects, missing } = rowsToObjects([['Date', 'WW', 'Cc', 'Ignored'], ['2026-11-02', '35', '605', 'x']], aliases, ['date']);
  assert.deepEqual(missing, []);
  assert.deepEqual(objects[0], { _row: 2, date: '2026-11-02', ww: '35', card: '605' });
  assert.deepEqual(rowsToObjects([['cash']], aliases, ['date']).missing, ['date']);
});
