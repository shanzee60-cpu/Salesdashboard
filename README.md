# Sales Dashboard

A mobile-first sales dashboard covering revenue, pipeline and conversion. It is plain HTML, CSS and ES modules: no build step and no runtime dependencies. Data is stored in the browser (`localStorage`).

```bash
npm start        # http://localhost:5173
npm test         # unit tests (node:test)
npm run e2e      # browser tests at 360px and 1280px (needs Playwright + Chromium)
```

## How the numbers are defined

Sales dashboards most often mislead by quietly mixing bases. Here each metric states which one it uses.

| Metric | Basis | Definition |
|---|---|---|
| Revenue | **close date** | Sum of `value` for deals **won** with a close date inside the period |
| Deals won | close date | Count of those deals |
| Avg deal size | close date | Revenue ÷ deals won (shows — when there are none) |
| New leads | **created date** | Leads created inside the period (the *cohort*) |
| Lead conversion | created date | Cohort won ÷ all cohort leads |
| Win rate | created date | Cohort won ÷ (cohort won + cohort lost), ignoring leads that are still open |

- **Conversion never divides "won this period" by "leads this period".** Those are different populations, and that ratio can go above 100%.
- **Comparisons** are against the immediately preceding period of the same length. Money and counts show a % change; rates show **percentage-point** change (30% → 33% is +3 pts, not +10%). When the previous value is zero, the dashboard shows "no comparison" rather than ∞%.
- **Immature cohorts.** Recent leads haven't had time to close, so recent conversion always looks worse. The dashboard shows how many cohort leads are still open. If the current cohort has noticeably more open leads than the comparison cohort (more than 10 points), conversion deltas are shown without good/bad colouring and marked with `*`.
- **Small samples.** Rates based on fewer than 20 leads are flagged, because at that size the differences between reps or sources are mostly noise.

## Time zones

- Timestamps are stored as UTC ISO strings.
- Every calendar question ("which day?", "this month?") is answered in the **reporting time zone** chosen in Settings. It defaults to the device's zone, and the choice is remembered. For example, a sale at 23:30 UTC on 31 March counts as April in London.
- Dates in imported CSVs that carry no offset (`2026-03-01 14:00`) are read in the reporting zone, not the browser's. Ambiguous formats like `03/04/2026` are rejected rather than guessed.
- DST is handled: a time that doesn't exist because the clocks went forward moves forward, and a time that happens twice when the clocks go back resolves to the earlier one. Day arithmetic is pure calendar maths.

## Data integrity

- Money is stored as integer pence/cents, so there is no floating-point drift.
- Validation runs on every entry path (the form, CSV import, and data reloaded from storage):
  - won/lost deals require a close date, and open deals can't have one
  - a deal can't close before it was created
  - no future dates
  - values can't be negative
- **Duplicates.** Records are de-duplicated by `id`. Rows without an id get a content fingerprint, so re-importing the same file adds nothing. A row with an existing id replaces the stored one only if its `updated_at` is newer, so stale data never overwrites fresh data. Likely double-entries with different ids (same customer, rep, value and status within 10 minutes) are flagged for review, not deleted automatically.
- Rep and source names are grouped regardless of case and spacing ("amy " = "Amy").
- CSV export guards against formula injection (`=`, `+`, `@`).
- Corrupt stored data is backed up rather than wiped.
- Changes made in one browser tab are picked up by other open tabs.

## Known limits

- **Storage ceiling.** `localStorage` holds about 5 MB, which is roughly 20,000 records. Past that, saving fails with a visible "storage full — export" message rather than silently. The next step would be moving to IndexedDB or a backend.
- **Single user, single device.** There is no sync or authentication yet.
- **Currencies.** Only GBP, USD and EUR are supported (all two-decimal currencies). The currency is a display setting: records are not converted between currencies.
