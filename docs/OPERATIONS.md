# WakaWax — operations guide

Production app: https://salesdashboard-two-self.vercel.app
Database, auth and files: Supabase project `xmtqzrpdyamzghjrxmkq` (region ap-southeast-1, Singapore)

## How it fits together

| Part | What it does | Where |
|---|---|---|
| Employee app | Installable mobile web app: shifts, sales, receipts, close-out, paperwork, invoices, team, admin | `web/` → Vercel (static) |
| Business rules | Prices, commission, reconciliation, invoices, permissions | Postgres functions in `supabase/migrations/` |
| Security | Row-level security on every table; writes only through checked functions | Supabase Postgres |
| Files | Receipt photos and invoice PDFs, private buckets, short-lived signed links | Supabase Storage |
| Schedule | Daily at 20:05 Sydney: missing-day reminders, paperwork reminders, weekly invoice drafts, overdue invoices, variance and low-stock alerts | `pg_cron` job `wakawax-daily-jobs` |

There is no separate server to run or patch. Day-to-day operation needs no code changes, database edits, deployments or AI prompts.

## One-time setup (owner)

1. **Supabase → Authentication → URL Configuration.** Set **Site URL** to `https://salesdashboard-two-self.vercel.app`, and add the same address to the **Redirect URLs** list. Without this, confirmation and password-reset emails link to `localhost`.
2. **Supabase → Authentication → Providers → Email.** Leave "Confirm email" on.
3. **Create your account.** Open the app, choose *First time? Create your account*, and use **shanzee60@gmail.com**. That email is already set up as the administrator and is linked to the 24 imported days.
4. **Settings → Invoice details.** Check the details, and set **Next invoice #** to your real next number. The last one on record is #23 (1 Nov 2026).
5. **Admin → Petrol stations.** Add your stations.
6. **Admin → Prices & commission.** The rates on record are $25/$15 retail and $7/$3 commission, effective from 1 Oct 2026. If the rates have changed (for example microfibre $10, commission $8/$2), add the new rate **with the date it started**. Past days keep their old rates.
7. **Google Form** (see below).
8. **Supabase → Authentication → Emails → SMTP** *(recommended)*. Supabase's built-in email sender only allows a few emails per hour. Connect a real SMTP provider before inviting several staff.

## Adding staff

**Admin → Staff → Invite or update someone:** enter their email, name and role (sales rep, manager or administrator), and pick a manager if they have one. Then tell them to open the app and choose *Create your account* with that email.

Accounts are **invite-only**. Anyone else who signs up can see and do nothing.

| Role | Can |
|---|---|
| Sales rep | Run their own shifts, sales, receipts, cash, paperwork and invoices; see their own history; request corrections |
| Manager | Everything for the reps assigned to them; reopen shifts; approve corrections; team dashboard; stations |
| Administrator | Everything: staff, prices and commission, company settings, form mapping, audit log |

These rules are enforced inside the database, not just hidden in the app.

## Daily use (employees)

1. **Home → Start shift.** Pick the station and enter the cash float (0 if none).
2. **Sell.** Tap a product to add one; use − / + or tap the number for bulk quantities. Choose Cash, Card or Split, then press **Record sale**. **Undo** asks for a reason.
   - With no signal, sales are kept on the phone (the top bar shows "Offline · n waiting") and sent automatically when you reconnect. Don't close the shift while anything is waiting.
   - **Day total** is only for days you didn't record sale by sale. The app refuses to mix the two methods, so nothing is counted twice.
3. **Receipts.** Photograph each EFTPOS receipt, or the settlement report.
   - Amounts are read on the phone, but **nothing counts until you press Confirm**. Uncertain amounts are highlighted.
   - A settlement report is a cross-check only: it never adds to your card total.
   - The same photo uploaded twice is ignored.
   - No receipt? Use *Card payment without a receipt*, with a reason.
4. **Close.** Count the cash in hand and record any cash you handed over or paid out. The app shows sales, verified card, cash taken and over/short, then **Close shift**.
5. **Paperwork.** *Open the filled-in form*, check it, press Submit in Google Forms, then come back and press *I submitted it…*. The app only marks paperwork as submitted after you confirm Google showed "Your response has been recorded".
6. **Day off?** Home → *Mark a day off*, or mark it from History.

Weekly, on **Invoices**: a draft appears the day after the week ends. Enter the incentive ($0 if none), check it, **Issue invoice**, then **Download PDF**, or share it straight from the phone.

## Google Form paperwork

**Status: built, but not switched on.** This setup session couldn't open the form: Google is outside its network, and the link supplied looked mangled (it contained a long dash). So no question or field id was guessed.

To switch it on (about 5 minutes):

1. In Google Forms, make a **copy** of the official form for testing.
2. In the copy, open ⋮ → *Get pre-filled link*. In each question, type a keyword:
   - `DATE`, or pick any date for a date question
   - `NAME`, `EMAIL`, `STATION`
   - `WW`, `MF`, `CARD`, `CASH`, `TOTAL`, `EXPECTED`, `OVER`, `COMMISSION`, `HANDOVER`, `NOTES`

   For a question that always has the same answer, just give that answer. Then *Get link* → *Copy link*.
3. Go to **Admin → Google Form paperwork → Quick setup from a pre-filled link**:
   1. Paste the link and press *Fill in the questions below*. The app reads every field id from the link.
   2. Check the rows, tick "test copy", and *Save mapping*.
4. Close a shift and press *Open the filled-in form*. Check the answers in the copy's **Responses** tab. Then press **I checked it: mark verified**.
5. Repeat with the **official** form, untick "test copy", and verify again.

Things to know:

- Each submission is opened by the employee and submitted by them, under their own Google account if the form requires sign-in. It reaches the official form's responses, linked Sheet and email notifications exactly as a normal submission does.
- File-upload questions can't be pre-filled. Employees attach receipt photos on the form itself, if the form asks for them.
- **Fully automatic, phone-free submission is not enabled.** It needs the company's authorisation for an Apps Script (Approach A) or for browser automation (Approach B). The job queue, locking, retry with back-off and the "uncertain, never auto-retried" status are already in the database (`app.claim_submission_jobs`, `app.record_submission_result`). Only the worker that talks to Google is missing, and it can't be written or tested without that authorisation and access to the form.

## Reconciliation rules

- **Expected** = Σ (quantity × price) − discounts − refunds, using the price recorded on each sale.
- **Card** = confirmed card receipts plus card payments entered by hand with a note. Settlement reports only cross-check.
- **Cash taken** = closing count − float − extra float added + cash handed over + cash paid out − cash put in that wasn't from sales.
- **Over/short** = card + cash + other − expected. Handing cash to a manager moves it; it never changes revenue.
- Nothing is adjusted automatically to make a shift balance.
- **Invoices:** shift overs and shortages appear as **Extras**, paid or deducted in full, which is the existing A&N practice. This is changeable in Admin → Company settings. Incentives and bonuses are never inferred.

## Costs

| Service | Plan | Cost |
|---|---|---|
| Supabase | Free tier (500 MB database, 1 GB file storage, 50k monthly users) | $0. Pro is US$25/month if you outgrow it or want daily backups and no pausing |
| Vercel | Hobby | $0 |
| OCR | Runs on the phone (tesseract.js) | $0 |
| Email | Supabase built-in (rate-limited) | $0. A real SMTP provider is often free at this volume |

Note: Supabase **pauses free projects after a week with no activity**. Daily use prevents this. Upgrading to Pro removes the risk.

## Backups and restore

- **Free tier:** no automatic downloadable backups. Once a week, export a copy with **Supabase → Database → Backups**, or download each table as CSV from the Table Editor. Invoice PDFs are in the `invoices` storage bucket.
- **Pro:** daily backups kept 7 days. Point-in-time restore is available as an add-on.
- The whole schema is reproducible from `supabase/migrations/` in order.

## Releases and rollback

- **Database changes:** add a new numbered file in `supabase/migrations/` and apply it. Never edit tables by hand.
- **Run the database test suite** after any database change: apply `supabase/tests/ledger_suite.sql`, then `select tests.ledger_suite();`. It runs inside a block that is always rolled back.
- **App rollback:** Vercel → Deployments → pick the previous production deployment → *Promote to production* (instant, no rebuild).
- **Database rollback:** write a new migration that reverses the change. For data mistakes, use a correction request or a manager reopen, so the audit log stays complete.

## Security summary

- Row-level security is forced on every table. Reads are filtered per employee, and writes only happen through functions that check the caller.
- Receipts and invoice PDFs are in private buckets. Files are opened with signed links that expire after 2 minutes.
- No service-role key exists in the app or the repository. The app only holds the publishable key.
- Every change to financial tables is written to `audit_log`, with who made it and the before and after.
- Security headers are set on the site: CSP, HSTS, `frame-ancestors none`, `nosniff`, and a referrer policy.
- No card numbers are stored. OCR text stays with the receipt for checking. The parser keeps only the amount, the reference, and the date and time.
- **Known exposure:** earlier Vercel deployments that included `data/sales.json` (the snapshot you chose to make public) can still be reached at their own deployment addresses. Delete those deployments in Vercel if you want them gone, and remove the `SALES_JSON` environment variable, which the new app doesn't use.
