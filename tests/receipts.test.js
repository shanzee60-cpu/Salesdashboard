import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReceiptText } from '../web/js/receipts.js';
import { parseMoney, periodEnd, periodStart, dayLabel, addDays } from '../web/js/util.js';

test('reads a typical approved EFTPOS receipt', () => {
  const r = parseReceiptText(`SMARTPAY
  PURCHASE
  29/11/26 14:32
  TOTAL AUD $75.00
  APPROVED 00
  REF: 004512`);
  assert.equal(r.amount_cents, 7500);
  assert.equal(r.kind, 'transaction');
  assert.equal(r.approved, true);
  assert.equal(r.uncertain, false);
  assert.equal(r.provider, 'SMARTPAY');
  assert.equal(r.txn_ref, '004512');
  assert.equal(r.date, '2026-11-29');
  assert.equal(r.time, '14:32');
});

test('recognises a settlement report so it is not counted as a sale', () => {
  const r = parseReceiptText('SETTLEMENT REPORT\nTOTAL $605.00\n');
  assert.equal(r.kind, 'settlement');
  assert.equal(r.amount_cents, 60500);
});

test('never guesses when there are competing totals', () => {
  const r = parseReceiptText('TOTAL $25.00\nTOTAL $50.00\nAPPROVED');
  assert.equal(r.amount_cents, null);
  assert.equal(r.uncertain, true);
  assert.deepEqual(r.candidates, [5000, 2500]);
});

test('unreadable text gives no amount (no invented numbers)', () => {
  const r = parseReceiptText('~~ blurry ~~');
  assert.equal(r.amount_cents, null);
  assert.equal(r.uncertain, true);
  assert.ok(r.notes.some((n) => /Type it in/.test(n)));
});

test('flags declined and refund receipts; ignores tip/surcharge lines', () => {
  assert.equal(parseReceiptText('PURCHASE $10.00\nDECLINED').uncertain, true);
  const refund = parseReceiptText('REFUND\nAMOUNT $25.00\nAPPROVED');
  assert.equal(refund.is_refund, true);
  assert.equal(refund.amount_cents, 2500);
  const tip = parseReceiptText('SURCHARGE $0.38\nTOTAL $25.38\nAPPROVED');
  assert.equal(tip.amount_cents, 2538);
});

test('money parsing is exact (integer cents)', () => {
  assert.equal(parseMoney('730'), 73000);
  assert.equal(parseMoney('$1,250.50'), 125050);
  assert.equal(parseMoney('0.1'), 10);
  assert.equal(parseMoney('-5'), null);
  assert.equal(parseMoney('1.234'), null);
});

test('working weeks: Mon–Sun and Mon–Sat', () => {
  assert.equal(periodEnd('2026-11-25'), '2026-11-29');
  assert.equal(periodStart('2026-11-29'), '2026-11-23');
  assert.equal(periodEnd('2026-11-25', 1, 6), '2026-11-28');
  assert.equal(periodEnd('2026-11-29', 1, 6), '2026-11-28', 'a Sunday belongs to the Mon–Sat week before (no Sunday work week)');
  assert.equal(dayLabel('2026-11-30'), 'Mon 30/11');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});
