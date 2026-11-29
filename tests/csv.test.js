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
  const { objects, missing } = rowsToObjects([['Deal ID', 'Owner', 'Stage', 'Amount', 'Created Date'], ['7', 'Amy', 'Won', '10', '2026-01-01']]);
  assert.deepEqual(missing, []);
  assert.equal(objects[0].rep, 'Amy');
  assert.equal(objects[0].status, 'Won');
  assert.equal(objects[0]._row, 2);
  assert.deepEqual(rowsToObjects([['customer']]).missing, ['createdAt', 'status']);
});
