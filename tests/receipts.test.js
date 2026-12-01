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

import { parseReceiptsPhoto } from '../web/js/receipts.js';

test('one photo with several receipts: one amount per receipt, added up', () => {
  const r = parseReceiptsPhoto({ blocks: [
    ['SQUARE', 'PURCHASE $25.00', 'TOTAL $25.00', 'APPROVED', 'REF 0001', 'CUSTOMER COPY'],
    ['SQUARE', 'PURCHASE $50.00', 'SURCHARGE $0.75', 'TOTAL $50.75', 'APPROVED', 'REF 0002', 'CUSTOMER COPY'],
    ['SQUARE', 'TOTAL AUD $75.00', 'APPROVED 00', 'REF 0003'],
  ] });
  assert.deepEqual(r.receipts.map((x) => x.amount_cents), [2500, 5075, 7500]);
  assert.equal(r.amount_cents, 15075);
  assert.equal(r.uncertain, false);
});

test('receipts stacked in one block are split at APPROVED / copy lines', () => {
  const r = parseReceiptsPhoto({ text: 'TOTAL $25.00\nAPPROVED\nCUSTOMER COPY\nTOTAL $40.00\nAPPROVED\nTOTAL $25.00\nAPPROVED\nTHANK YOU' });
  assert.deepEqual(r.receipts.map((x) => x.amount_cents), [2500, 4000, 2500]);
  assert.equal(r.amount_cents, 9000);
});

test('the same receipt photographed twice (same reference) counts once; declined ones are left out', () => {
  const r = parseReceiptsPhoto({ blocks: [['TOTAL $30.00', 'APPROVED', 'REF 7788'], ['TOTAL $30.00', 'APPROVED', 'REF 7788'], ['TOTAL $20.00', 'DECLINED', 'REF 9900']] });
  assert.equal(r.amount_cents, 3000);
  assert.ok(r.notes.some((n) => /declined/i.test(n)));
});

test('a receipt with no clear total makes the photo need a check (nothing guessed)', () => {
  const r = parseReceiptsPhoto({ blocks: [['TOTAL $25.00', 'APPROVED'], ['PURCHASE $10.00', 'PURCHASE $12.00']] });
  assert.equal(r.uncertain, true);
  const none = parseReceiptsPhoto({ text: 'blurry nothing here' });
  assert.equal(none.amount_cents, null);
  assert.equal(none.uncertain, true);
});

import { receiptColumns } from '../web/js/receipts.js';

test('PURCHASE and TOTAL disagree: keep PURCHASE and ask for a check (TOTAL print is the usual misread)', () => {
  const r = parseReceiptsPhoto({ blocks: [['PURCHASE $100.00', 'TOTAL AUD $100.60', 'APPROVED']] });
  assert.equal(r.receipts[0].amount_cents, 10000);
  assert.equal(r.receipts[0].clear, false);
  assert.equal(r.uncertain, true);
});

test('finds four receipts laid side by side from the brightness profile', () => {
  // profile measured on a real photo of four Smartpay receipts on a table (sampled every 8px of 800)
  const samples = [0, 0, 0, .34, .66, .69, .8, .69, .67, .73, .72, .68, .62, .74, .74, .74, .72, .68, .74, .8, .75, .76, .74, .76, .75, .84, .82, .28, .4, .72, .63, .68, .62, .66, .66, .67, .66, .64, .64, .65, .66, .68, .69, .7, .69, .68, .66, .72, .63, .74, .73, .65, .44, .62, .55, .6, .59, .58, .58, .64, .61, .6, .63, .68, .66, .65, .62, .59, .67, .63, .6, .6, .57, .59, .56, .54, .36, .3, .45, .47, .57, .58, .58, .59, .6, .64, .64, .6, .59, .64, .61, .61, .56, .52, .43, .34, .29, .2, .1, .01];
  const prof = samples.flatMap((v) => Array(8).fill(v));
  const cols = receiptColumns(prof);
  assert.equal(cols.length, 4);
});

import { readFileSync } from 'node:fs';

test('real photo of four Smartpay receipts (PaddleOCR lines per strip) totals $230.00', () => {
  // lines PaddleOCR read from each receipt strip of a real photo ($100 + $60 + $35 + $35), personal details removed
  const blocks = JSON.parse(readFileSync(new URL('./fixtures/smartpay-4-receipts.lines.json', import.meta.url), 'utf8'));
  const r = parseReceiptsPhoto({ blocks });
  assert.deepEqual(r.receipts.map((x) => x.amount_cents), [10000, 6000, 3500, 3500]);
  assert.equal(r.amount_cents, 23000);
  assert.equal(r.uncertain, false);
});

test('"BATCH NO" on an ordinary Smartpay receipt does not make it a settlement report', () => {
  const r = parseReceiptText('SMARTPAY\nPURCHASE $35.00\nTOTAL AUD $35.00\nSTAN: 005131 TXN REF: 000663\nBATCH NO 000052\nAPPROVED');
  assert.equal(r.kind, 'transaction');
  assert.equal(r.amount_cents, 3500);
  assert.equal(parseReceiptText('SETTLEMENT REPORT\nBATCH TOTALS\nTOTAL $230.00').kind, 'settlement');
});
