# WakaWax platform — progress log

Last updated 30 Nov 2026 (evening). "Verified" below means it was tested; "built" means implemented but not exercised against the live service.

## Decisions

- **Stack kept light rather than rebuilt in Next.js.** The existing static app on Vercel became `web/`, a plain-JavaScript installable app. All business logic and permission checks live in Supabase Postgres functions, protected by row-level security. Reasons: rules can't be bypassed by a client, there are no servers to run, it costs $0 at this scale, and nothing needs building.
- **Money is integer cents everywhere.** Each sale line stores the price and commission rate in force when it was recorded, so history never changes when rates do.
- **Historical rates were imported as $25/$15 retail and $7/$3 commission** (effective 1 Oct 2026). These are the rates in the daily-sales log and on invoice #23. The brief's $10 / $8 / $2 figures were described as examples, so they were **not** applied. An admin sets new rates in the app with an effective date.
- **Overs and shortages reach invoices as "Extras", in full.** That matches the existing A&N invoices. It's configurable.
- **Google Form submission uses Approach C** (prefilled link plus confirmation by the employee). Approaches A and B need company authorisation and access to the form; neither was available. See the blockers below.
- **Sales figures stay out of the public repo.** Real data (24 days, invoice profile) was loaded directly into the database. Migrations contain only the schema.

## Done

| Area | Status |
|---|---|
| Schema (25 tables, enums, constraints, indexes), 6 migrations | Applied to production; verified |
| Row-level security forced on every table; writes only via checked functions | Verified (database suite) |
| Invite-only accounts linked by email; roles: rep / manager / admin | Verified (database suite) |
| Shifts: one per person per day, station switch, day off, close, reopen (managers), correction requests | Verified (database suite) |
| Sales ledger: idempotent ids, voids with a reason, refunds, discounts with a reason, split payments, day totals that never mix with individual sales | Verified (database suite plus browser test) |
| Reconciliation: expected vs verified card plus counted cash; handovers never change revenue; flags | Verified, including the brief's $730 / $680 + $50 / $230 example |
| Receipts: private storage, hash and reference duplicate detection, on-device OCR, mandatory review, settlement cross-check only | Database rules verified; OCR parser unit tested; live camera and upload not tested here |
| Weekly invoices: draft, incentive, blocking checks, issue with numbering, revision, PDF in the fixed layout | Verified: week ending 1 Nov rebuilds exactly as invoice #23 |
| Daily scheduled job (reminders, weekly drafts, overdue, variance, low stock) | Built and scheduled; not yet run on a real day |
| Offline outbox for sales and payments; receipt upload queue | Browser-tested: offline sale replayed exactly once |
| Team dashboard, leaderboard toggle, corrections queue | Built; browser smoke test only |
| Admin: staff, stations and assignments, prices and commission with dates, products, settings, form mapping, audit log | Built; browser smoke test only |
| Optional inventory (movements ledger, stock levels, low-stock alerts) | Built; off by default |
| PWA: manifest, icons, service worker, iPhone home-screen support | Built |
| Production deploy on Vercel (`dist/web`), security headers, environment variables | Deployed; config verified |
| Import of 24 historical days from Notion | Done; totals verified (512 WW, $13,904) |

## 30 Nov 2026: production audit pass

- Audited against the full production brief. Already live and working: ledger, reconciliation, roles and permissions, offline outbox, receipts, invoices, daily scheduled job and admin settings. The first real day ran end to end in the live app (shift, 4-receipt photo, close).
- **Receipt reading is free and on the phone**: PaddleOCR in a sandboxed worker. On the real 4-receipt photo it reads $100 + $60 + $35 + $35 = $230. The paid server reader is switched off (edge function returns 410).
- **Re-adding a receipt photo from a deleted shift** used to be silently ignored as a duplicate. It now moves to the open shift and is read again.
- **Extras (overs and unders) count as earnings.** "You earned" = commission + extras, following the org's overs/shortages rule (same as invoices). The reconciliation flag now explains this instead of reading like an error.
- **Google Form quick setup**: an admin pastes one pre-filled link (keywords typed into each question). The app reads every field id and maps it, with no guessing. Unit- and browser-tested.
- docs.google.com was added to the build environment's network. Reading the company form from here was still blocked, so the mapping must be done by the owner (about 5 minutes, see OPERATIONS.md).

## Tests

- Database suite: `supabase/tests/ledger_suite.sql`, 40/40 passing (30 Nov) against production Postgres, inside a block that is always rolled back.
- Unit tests: `npm test`, 54/54 passing (receipt parsing, money, weeks, plus the earlier app's tests).
- Browser tests: `npm run test:web`, 21/21 passing at phone size, using a stand-in Supabase client (this build environment can't reach Supabase).

## Blockers needing the owner

1. **Supabase auth URLs.** Set the Site URL and Redirect URLs to the Vercel address, so confirmation and reset emails work (OPERATIONS.md, setup step 1).
2. **Google Form mapping.** Admin → Google Form paperwork → *Quick setup from a pre-filled link* (about 5 minutes). Do it on a test copy first, then the live form.
3. **Fully automatic form submission** needs the company to authorise an Apps Script, or browser automation on its form. The queue is ready; the worker is not built.
4. **Invoice numbering.** Confirm your real next invoice number (#24 is set; the last one known is #23).
5. **11 unrecorded days** (1–2 Nov, 12–17 Nov, 19–20 Nov, 24 Nov). Log them or mark them as days off before invoicing those weeks.
6. **Email sending.** Configure SMTP before inviting more than a couple of people (the built-in sender is rate-limited).
7. ~~First real sign-in~~ Done: the owner signed in and ran a real day on 30 Nov.

## Not done / next

- Push notifications and email notifications (in-app notifications only for now).
- Image cropping UI (rotation is supported in code; not exposed).
- Separate Supabase project for development. A preview environment needs Supabase Pro branching, or a second free project.
