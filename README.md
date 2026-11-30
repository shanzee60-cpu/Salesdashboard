# WakaWax

Sales, shifts, receipts, reconciliation and weekly commission invoices for WakaWax sales reps.

- **App:** https://salesdashboard-two-self.vercel.app (install to the home screen from the browser's Share / menu)
- **How to run the business with it:** [docs/OPERATIONS.md](docs/OPERATIONS.md)
- **Build status and open items:** [docs/PROGRESS.md](docs/PROGRESS.md)

```bash
npm test                 # unit tests
npm run test:web         # browser tests (needs SUPABASE_URL + SUPABASE_PUBLISHABLE_KEY env, Playwright)
npm run build            # builds web/ into dist/web
```

Database: `supabase/migrations/` (apply in order) · tests: `supabase/tests/ledger_suite.sql`.

---

## Earlier single-user version

The sections below describe the first, single-user version (repo root `index.html` + `src/`), kept for reference.


A mobile-first app for logging Wakawax daily sales, checking each day reconciles, tracking weekly commission and producing the weekly invoice to A&N Universal.

It is plain HTML, CSS and ES modules, with no runtime dependencies apart from jsPDF for the invoice PDF. See [Where the data lives](#where-the-data-lives).

```bash
npm start        # http://localhost:5173
npm test         # unit tests (node:test)
npm run e2e      # browser tests at 360px and 1280px (needs Playwright + Chromium)
node scripts/build-artifact.mjs   # build the single-file page for claude.ai -> dist/wakawax.html
```

## Daily use

- **Log day:** enter Wakawax and microfibre counts (with − / + steppers), card receipts and cash. Type each receipt as you read it off the photo (`45 + 60.50 + 25`), and the **+ receipt** button adds the `+` that the phone's number keypad lacks. While you type, a live preview shows product value, total, extras and commission, with flags.
- **Paste daily summaries:** paste one or more lines in your usual format and the app checks every line before importing:
  `Monday 26/10 / Total: 35ww/0MF / Cc: 605 / Cash: 300 / Total retail: 905 / Extra: 30`
- **Invoice:** pick the week, enter that week's incentive, check the lines, then **Download PDF** (the same fixed layout as before) and **Mark invoiced**.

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
- Your name, ABN and bill-to details are entered in Settings and stored with the app's data (the device, or the private page's database), never in this repository.
- Demo data only loads into an empty app, so it can never mix with real days.

## Where the data lives

The app runs in two places:

- **As a private claude.ai page (the version in daily use).** `node scripts/build-artifact.mjs` builds one self-contained page, published privately on claude.ai. Its data sits in that page's own private database, so it's the same on every device, and Claude can add each day's figures directly. Only the owner (and anyone they make an editor) can read or write it. Layout:
  - `days/<YYYY-MM-DD>`: `{ date, ww, mf, card, cash, off, note, rates, updatedAt }` (money in **cents**, `rates` in cents: `{ priceWW: 2500, priceMF: 1500, commWW: 700, commMF: 300 }`)
  - `weeks/<Sunday YYYY-MM-DD>`: `{ incentive, invoiceNumber, invoicedAt }`
  - `config/settings`: rates, time zone, extras alert, last invoice number, invoice details
- **Opened straight from this repo** (`npm start`). Data stays in that browser's local storage. Useful for development.

**No sales figures are ever committed to this repository.** The repository is public; the numbers live only in the private page's database.

## Known limits

- In the claude.ai page, data is synced through the page's database. When opened from the repo, it stays in one browser. Either way, **export a CSV now and then** as a backup.
- The app doesn't read receipt photos. You type the amounts in.
