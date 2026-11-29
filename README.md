# Wakawax Sales

A mobile-first app for logging Wakawax daily sales, checking each day reconciles, tracking weekly commission and producing the weekly invoice to A&N Universal.

It is plain HTML, CSS and ES modules, with no build step and no dependencies. Data stays in the browser on your device.

```bash
npm start        # http://localhost:5173
npm test         # unit tests (node:test)
npm run e2e      # browser tests at 360px and 1280px (needs Playwright + Chromium)
```

## Daily use

- **Log day:** enter Wakawax and microfibre counts (with − / + steppers), card receipts and cash. Type each receipt as you read it off the photo (`45 + 60.50 + 25`), and the **+ receipt** button adds the `+` that the phone's number keypad lacks. While you type, a live preview shows product value, total, extras and commission, with flags.
- **Paste daily summaries:** paste one or more lines in your usual format and the app checks every line before importing:
  `Monday 26/10 / Total: 35ww/0MF / Cc: 605 / Cash: 300 / Total retail: 905 / Extra: 30`
- **Invoice:** pick the week, enter that week's incentive, check the lines, then **Print / PDF** and **Mark invoiced**.

## Calculations

| | Formula |
|---|---|
| Product value | WW × $25 + MF × $15 |
| Total | Card + Cash |
| Extras | Total − Product value (derived, never typed in) |
| Commission | WW × $7 + MF × $3 + Extras |
| Invoice | Wakawax, Microfiber, Extras and Incentive lines, in that fixed order |

- The week runs Monday to Sunday. The invoice is dated the Sunday ("Nov 22, 2026") and the number is the last invoice number + 1.
- **The incentive is entered fresh every week and is never carried over.** $0 is a valid answer, but blank is not.

## Built-in checks

- **Reconciliation.** In pasted lines, Cc + Cash must equal "Total retail", and units × price + Extra must equal it too. The weekday name must match the date (e.g. "Friday 28/10" is flagged when 28/10 is a Wednesday).
- **Per-day flags:**
  - negative extras (a shortfall)
  - extras above a threshold you set ($100 by default)
  - money but no units, or units but no money
- **No duplicate days.** Each date can be logged once. Re-pasting or re-importing the same days adds nothing. A day whose numbers differ from what's already logged is shown as a conflict and only replaced if you tick "replace".
- **Invoice gating.** An invoice can't be marked until:
  - every day of the week is logged or marked as a day off
  - the incentive has been entered
  - the invoice number hasn't already been used

  Negative weekly extras need an explicit confirmation. Editing a week that has already been invoiced warns you that the invoice will no longer match.
- **Rates are stored with each day.** If a price or commission rate changes in Settings, days already logged keep their old rates, so past extras and commission never change silently.
- **Fair comparisons.** While a week is in progress, it is compared with the same logged days of last week (Mon–Thu against Mon–Thu, for example). Unit counts show absolute changes (+2) rather than percentages (+200% from 1 to 3). Weekday patterns use full weeks only, show how many days each average is based on, and leave days off out of the average rather than counting them as zeros.
- **"Today" follows your time zone** (Australia/Sydney by default). Dates are calendar days, so a sale can never drift into the next or previous day.

## Data

- Export CSV uses the same column names as the Notion "Wakawax Daily Sales" database: Day, Date, Wakawax, Microfibre, Card, Cash, Total, Extras, Commission.
- Import CSV needs a `Date` column (YYYY-MM-DD).
- Your name, ABN and bill-to details are entered in Settings and **stored only on the device**, never in this repository.
- Demo data only loads into an empty app, so it can never mix with real days.

## Known limits

- One device and one browser: there is no sync, and clearing browser data deletes the log. **Export a CSV regularly** as a backup.
- The app doesn't read receipt photos. You type the amounts in.
