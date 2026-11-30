import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePrefilledLink, sourceFor } from '../web/js/formlink.js';

test('pre-filled link: keywords become mapped sources, other answers become fixed text', () => {
  const link = 'https://docs.google.com/forms/d/e/1FAIpQLSexample_-AbC/viewform?usp=pp_url&entry.111=2026-11-30&entry.222=STATION&entry.333=ww'
    + '&entry.444=MF&entry.555=Card&entry.666=CASH&entry.777=Yes&entry.888=Zeeshan+Test';
  const r = parsePrefilledLink(link);
  assert.equal(r.formUrl, 'https://docs.google.com/forms/d/e/1FAIpQLSexample_-AbC/viewform');
  assert.deepEqual(r.fields.map((f) => [f.entry, f.source]), [
    ['entry.111', 'business_date'], ['entry.222', 'station_name'], ['entry.333', 'ww_units'], ['entry.444', 'mf_units'],
    ['entry.555', 'card_total'], ['entry.666', 'cash_total'], ['entry.777', 'const:Yes'], ['entry.888', 'const:Zeeshan Test'],
  ]);
});

test('pre-filled link from a /u/1/ account URL and with checkbox sentinels', () => {
  const r = parsePrefilledLink('https://docs.google.com/forms/u/1/d/e/ABC123/viewform?usp=pp_url&entry.1=NAME&entry.2=A&entry.2=B&entry.2_sentinel=');
  assert.equal(r.formUrl, 'https://docs.google.com/forms/d/e/ABC123/viewform');
  assert.deepEqual(r.fields.map((f) => f.source), ['employee_name', 'const:A, B']);
});

test('rejects links that are not Google Forms pre-filled links', () => {
  assert.equal(parsePrefilledLink('https://example.com/forms/d/e/x/viewform?entry.1=DATE'), null);
  assert.equal(parsePrefilledLink('https://docs.google.com/forms/d/e/x/viewform'), null);
  assert.equal(parsePrefilledLink('not a link'), null);
});

test('keyword matching is case-insensitive and exact', () => {
  assert.equal(sourceFor('wakawax'), 'ww_units');
  assert.equal(sourceFor('Total'), 'actual_total');
  assert.equal(sourceFor('over'), 'variance');
  assert.equal(sourceFor('Cash handed over today?'), 'const:Cash handed over today?');
});
