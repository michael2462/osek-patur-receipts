# Implementation plan — personal receipts app (עוסק פטור)

Inputs:
- the YeshInvoice research
- `receipt-analysis.md` (decisions D1–D6)
- `receipt-template-spec.md`
- `receipt-data-model.md`
- `receipt-field-matrix.csv`

Priorities, in order: reliability → simplicity → correct Hebrew RTL → receipt generation → easy monthly workflow.

---

## 1. Architecture

```
Browser (React SPA, RTL)  ──HTTP/JSON──▶  Local server (Node + Fastify)
                                            ├── domain/   business rules (issue, cancel, hours, totals)
                                            ├── db/       SQLite (better-sqlite3) + migrations + triggers
                                            ├── pdf/      HTML template → PDF via installed Chrome/Edge
                                            └── storage/  file store (archive, assets) behind an interface
                                          data/ (outside git)
                                            ├── app.db
                                            ├── archive/YYYY/MM/…pdf   (by payment date, D2)
                                            ├── assets/<sha256>.png    (logo, signature; never overwritten)
                                            ├── backups/
                                            └── tmp/
```

| Area | Choice | Why |
|---|---|---|
| Runtime | Node 24 + TypeScript (run with `tsx`) | Already installed. One language for server and UI |
| Server | Fastify on `127.0.0.1` only | Small and typed. No auth needed while local-only |
| Database | SQLite via `better-sqlite3` (WAL, foreign keys, `STRICT` tables) | Mature and synchronous, so transactions are simple. `node:sqlite` is still experimental in Node 24 |
| UI | React + Vite + react-router, plain CSS tokens | Lightweight. No component framework to fight RTL |
| Fonts | Heebo, bundled locally (`@fontsource`) | Hebrew glyphs, works offline. The same font is embedded in the PDF |
| PDF | `puppeteer-core` driving the installed Chrome or Edge, HTML/CSS → A4 PDF | Chromium shapes Hebrew and bidi correctly and writes a logical-order text layer. pdfkit/pdf-lib cannot do bidi reliably |
| Validation | `zod`, shared by the API and forms | — |
| Tests | `vitest`. DB-level integrity tests, plus API flow tests via `fastify.inject` | — |

### Ready for the cloud later, not built now

- DB access goes through one module. The domain code never touches files directly; it uses a `FileStore` interface (local disk now; S3/R2 later).
- Config comes from environment variables (`DATA_DIR`, `PORT`, `CHROME_PATH`).
- Adding auth means adding one Fastify hook. The PDF renderer runs in any container that has Chromium.

---

## 2. Data integrity rules (designed before any issuing code)

These rules are enforced **in the database** with constraints and triggers, so a bug in the app layer cannot break them. The app layer adds friendlier checks on top.

| # | Rule | Enforcement |
|---|---|---|
| I1 | A receipt number is never reused, and two receipts never share a number | `UNIQUE(series, number)` |
| I2 | App numbers are strictly sequential, starting at 800005 (D1) | `receipt_counters` row. A `BEFORE INSERT` trigger requires `number = next_number`. An `AFTER INSERT` trigger increments it in the same transaction |
| I3 | The counter never goes down, and never at or below an existing number | `BEFORE UPDATE` trigger on `receipt_counters`. Settings may only move it forward |
| I4 | Issued receipts are never edited | `BEFORE UPDATE ON receipts` → `RAISE(ABORT)` (all columns, no exceptions) |
| I5 | Issued receipts are never deleted | `BEFORE DELETE ON receipts` → `RAISE(ABORT)` |
| I6 | Cancellation never modifies the original | A separate append-only `cancellations` row (one per receipt, `UNIQUE(receipt_id)`) with its own PDF. "Status" is derived, not stored |
| I7 | Duplicate flags (D4) don't touch receipts | An append-only `duplicate_reviews` table. The latest row wins |
| I8 | A double-click or retry never issues twice | `issue_token` (client UUID) is `UNIQUE`. A replay returns the existing receipt |
| I9 | Files are never silently overwritten | Archive files are written with exclusive-create (`wx`), then marked read-only. The path contains the unique number. The sha256 is stored and checked on every download |
| I10 | Issuing is all-or-nothing | 1. Render the PDF in memory with the peeked number.<br>2. In one `BEGIN IMMEDIATE` transaction: re-check the number, insert the row (the trigger bumps the counter), write the file to `tmp/issuing/` (exclusive create, fsync, hash read-back).<br>3. Commit, then move the file into the archive. Any failure before commit rolls back and deletes the pending file, so no number is consumed. A process-level mutex serialises issues. A file in the archive therefore always means a committed receipt |
| I11 | Issued documents never change when the logo, settings, customers, template or app version change | The final PDF is generated **once**, at issue, and kept permanently; its path and sha256 live on the receipt row. Every "Download PDF" returns **that exact file**, and an issued receipt is never re-rendered. Business details are also snapshotted into the row (`business_snapshot`), and so are the customer's identity fields (`customer_snapshot`: name, ID, address, email, phone). A trigger rejects a receipt without a customer snapshot whose name matches the printed name. Editing a customer later never touches either |
| I12 | Hours are billed at most once | A `receipt_work_entries` link stores a snapshot of minutes, rate and amount. A trigger blocks linking an entry that is already on a non-cancelled receipt, and blocks editing or deleting billed entries |
| I13 | Customers with documents or hours are never deleted | `ON DELETE RESTRICT`, plus a `BEFORE DELETE` trigger with a clear message. They can be archived instead (hidden from pickers, kept in history). A customer nothing refers to may be hard-deleted after confirmation |
| I14 | Business date rules hold for app receipts | Payment date ≤ issue date, except a post-dated cheque. Issue date is not in the future and not before the last issued receipt. Checked in the domain layer, with the ordering rule also enforced by a trigger |
| I15 | Every state change is auditable | An append-only `audit_events` table (issued, downloaded, cancelled, duplicate_reviewed, settings_changed, counter_changed; customers: created, updated (changed field names only), archived, restored, deleted) |
| I16 | Data survives mistakes | `VACUUM INTO data/backups/app-YYYY-MM-DD.db` on startup (daily), plus before every migration |

Money is stored as integer agorot. Hours are stored as integer minutes (so 169.5 h is exact). An hours line amount is `round(minutes × rate / 60)`; for example, 32 h × ₪60 = ₪1,920.00.

---

## 3. Product decisions (confirmed)

- **Description vs note:**
  - The **description** prints on the receipt in the "הערות:" row.
  - The **internal note** is private and never appears on the PDF.
- **Payment methods:** העברה בנקאית (default), צ'ק, מזומן, ביט, פייבוקס, כרטיס אשראי, אחר. Fields are **conditional** on the method; the definitions are in `shared/payment-methods.ts`, and the DB enforces them.

  | Method | Fields (all optional) |
  |---|---|
  | Bank transfer | בנק, סניף, חשבון, אסמכתא |
  | Cheque | בנק, סניף, חשבון, מספר צ'ק |
  | Bit / PayBox / Credit card | אסמכתא |
  | Other | פרטים (free text) |
  | Cash | none |

- **Customer ID/company number:** optional free text (foreign and non-standard identifiers allowed). Exactly 9 digits that fail the Israeli check digit show a warning; saving is never blocked. Stored, not printed. A print toggle may come later; it would read the receipt's snapshot, never the current customer row.
- **Customers:** only the name is required. Same/similar names (after normalising niqqud, final letters, quotes and בע"מ) show a warning; customers are never merged or blocked automatically.
- **Hourly rate:** the customer's rate is only a default. Each work entry stores its own rate when it's logged, so changing the default never changes past entries.
- **Issued PDF:** generated once and stored permanently. "Download PDF" always returns that exact file (I11).
  - A "נאמן למקור" copy is **not** built now. It may be added later as a derived copy of the immutable original.
- **Hours:** one entry = one work day (max 24 h). Larger amounts come from selecting several daily entries.
  - Stored as integer minutes; typed as hours ("8", "7.5", "7:30"). Decimal input must be a whole minute (steps of 0.05 h); other values are typed as H:MM. Always displayed as H:MM (20 min → 0:20, 210 min → 3:30).
  - Several entries for the same customer and day are allowed (separate sessions); the form shows a note, never a block, and never merges.
  - The entry's rate is a copy, prefilled from the customer's default and editable per entry. Line amount = round half-up(minutes × rate / 60) in agorot; totals are sums of line amounts.
  - New entries need an active customer (domain + trigger). An archived customer's existing entries stay visible and correctable.
  - Unbilled entries can be edited or deleted (with confirmation). Billed entries are locked. Cancelling the receipt makes them editable again, but an entry that was ever on a receipt is kept for the record and can't be deleted.
  - Work dates can't be in the future.
- **Receipt PDF (Step 4):** `server/pdf/` renders the template (HTML) through the installed Chrome/Edge with `puppeteer-core`.
  - Heebo Regular/Bold is bundled and embedded; a render fails rather than fall back to a system font. Pages load only `data:` URLs (CSP + request blocking).
  - The text layer is tagged (`/Lang he`); Chrome marks RTL runs `/ReversedChars` and mirrored brackets with `/ActualText`. Title, Author (business name) and CreationDate are set by an incremental update.
  - Drafts show 000000 and "(טיוטה)", a watermark on every page and "טיוטה לבדיקה בלבד · אינה קבלה" in the footer. The watermark is drawn from Chrome's footer template (painted whole, at the same place, on every page), translucent on top of the content so it stays visible over dense text while the text stays readable. Settings has a template preview (draft, sample customer/payment, nothing stored).
  - Pages 2+ carry a small continuation header ("קבלה {number} ({copy}) · {business}") in an `@page` margin box, so it can't overlap content; page 1 has none. Those pages get a 40pt top margin (page 1 keeps 25pt) so the header stays inside the printable area.
  - Deviations from the spec: the method column is 100pt (Heebo is wider than FreeSans); the page box is 595.92 × 841.92 pt (Chrome rounds A4 by 0.23 mm); business values start after the longest label, since "עוסק פטור:" is wider than ypay's "ע.פ.:".
- **Issuing (Step 5):** `server/domain/receipts.ts`.
  - The form sends a UUID `issueToken` made once per form session. A repeated token returns the receipt it already produced (`replayed: true`); the same token with any stored field different is refused (409). Tokens are compared in lower case.
  - The issue date comes from the server clock (Israel time), never from the form. Payment date ≤ issue date, except a post-dated cheque (up to 366 days ahead). Amount: whole agorot, ₪0.01–₪10,000,000. Fields a payment method doesn't use are dropped.
  - Order: lock (one issue at a time) → render the original in memory (a failure changes nothing) → one `BEGIN IMMEDIATE` transaction: re-check the number, insert (trigger bumps the counter), write the file to `tmp/issuing/<token>.pdf` (exclusive create, fsync), read it back and compare hashes → commit → move the file into `archive/` (read-only). On rollback the pending file is deleted, so no number is used and nothing stays behind. A failed write removes its partial file.
  - So a receipt file in `archive/` always belongs to a committed receipt. At startup (`issue-recovery.ts`, run by `buildApp` before serving):
    - a pending file with no row (crash before commit) moves to `quarantine/NOT-ISSUED_…`;
    - a pending file whose row committed (crash before the move) is moved into the archive after a hash check (a download does the same);
    - an archive file with no row means the database is older than the archive (e.g. restored from an older backup): historical records are missing. It is never moved. Issuing, `/check` and the counter jump in Settings are all refused (`409 data_inconsistent`) whatever the file's number, until the matching database is restored or the exact set of gaps is acknowledged (`POST /api/integrity/acknowledge`, with a reason, append-only tables + audit; it moves the counter past the highest file). The counter is never moved over a gap on its own. Numbers with neither a row nor a file are listed as missing; a database in `backups/` with more receipts than the live one is reported by name and blocks acknowledging. See `RECOVERY.md`.
    - Every committed original is checked against its hash; problems show in `/api/health` and as a banner, block issuing until restored or acknowledged, and their download is refused.
  - Before confirming, `/api/receipts/check` returns the summary and warnings (same customer + amount within ±7 days, same reference on the same account, payment > 30 days old, post-dated cheque). Warnings never block.
  - The preview is the same template as a draft (000000, watermark), rendered on demand; nothing is stored.
- **Archive (Step 6):** `server/domain/receipt-archive.ts`, `GET /api/receipts/archive`.
  - Year (default: the current year in Israel) → 12 months by payment date (D2), each with income and count; empty months shown. Search matches the number (digits), an exact amount, or the customer name (printed or current). Filters: payment-date range, customer, status, payment method. All state is in the URL.
  - Totals: income counts only `counts_in_income = 1` (not cancelled, not the second record of a possible/confirmed duplicate, D4). Cancelled and duplicate receipts stay listed, struck through, with their own count and sum. Draft previews are never stored, and quarantined files are not receipts, so neither can reach a total.
  - Customer pages show the receipt history and income/counted/cancelled totals; the customers list shows income per customer.
- **Create receipt from hours (Step 7):** `server/domain/hours-billing.ts`, `GET /api/receipts/hours-draft`, `ReceiptInput.workEntryIds`.
  - The Hours page (and the customer card) opens a selection mode for one customer and one month: eligible entries (unbilled, with a rate) are pre-selected, each can be toggled, the sticky summary shows entries, H:MM and the amount. Entries without a rate are listed but cannot be selected. "יצירת קבלה מהשעות" opens `/receipts/new?customer=<id>&hours=<ids>`.
  - The form locks the customer, prefills the amount (sum of per-entry amounts, `floor((minutes×rate+30)/60)` agorot) and a Hebrew description ("<description>, <month> <year>, <H:MM> שעות"), and shows the selected lines. Nothing is issued until the confirmation dialog. The amount is fixed to the hours value in agorot (the field is read-only while hours are attached); any other amount is refused on check, preview and issue (`400 hours_amount_mismatch`) with Hebrew guidance: bill only the entries that were paid in full, or detach the hours and issue a plain receipt for the amount received. Partial allocation is out of scope, and a partial payment never marks hours as billed.
  - Issue links the hours in the same transaction as the receipt row (`receipt_work_entries`, I12: no double billing, same customer, snapshot immutable). Migration 005 adds that a link must match the entry's date, minutes and rate and its computed amount, and may only target receipts issued by this app. Concurrent or repeated issues of the same hours are refused (`409 hours_already_billed`); a replayed `issueToken` must carry the same hours set. A failed issue leaves the hours unbilled; a cancelled receipt releases them (`work_entries_view.billed_receipt_id` ignores cancelled links). The receipt page lists the billed hours as stored at issue.
- **Cancellation (Step 8):** `server/domain/cancellations.ts`, `POST /api/receipts/:id/cancel`, `GET /api/receipts/:id/cancellation.pdf`.
  - A receipt is cancelled, never edited or deleted (I6): one append-only `cancellations` row (UNIQUE per receipt, app-issued receipts only) and one separate document, "קבלה N (מבוטלת)", rendered from the snapshots stored at issue with a "מבוטל" watermark, the cancellation date (server clock, Israel) and the written reason; stored read-only next to the original as `…_cancel.pdf`. The original row and file are byte-identical afterwards (tested); the number stays used.
  - Same safety pattern as issuing: the per-database lock, render in memory, one `BEGIN IMMEDIATE` transaction (re-check, insert, audit `cancelled` with the released work-entry ids, write `tmp/cancelling/<token>.pdf`, verify), commit, then move. A failure before the commit leaves the receipt issued and nothing behind; an interruption after it is finished by the startup pass or the first download (RECOVERY.md §5.1). A repeated request with the same `cancelToken` returns the existing cancellation (`replayed: true`); another token is refused (`409 already_cancelled`). Refused while the data directory is inconsistent.
  - Effects are derived, not stored: `receipts_view.status`, `counts_in_income = 0` (archive, customer and dashboard totals), `work_entries_view.billed_receipt_id` (the billed hours are released; their link snapshot stays).
  - UI: a secondary "ביטול קבלה" on the receipt page (app receipts only) opens a dialog that explains what happens, requires a written reason and a ticked confirmation, and focuses "חזרה בלי לבטל" by default; the receipt page then shows the record and the document, and the archive shows "מבוטלת".
  - **Open regulatory point for an accountant before real-world use:** the data model's cancellation rules are proposed, not confirmed (receipt-data-model.md §Cancellation): whether a receipt that was already reported may be cancelled this way, whether a credit/refund document is required instead, and the required wording of the cancellation document.
- **Dashboard (Step 9):** `server/domain/dashboard.ts`, `GET /api/dashboard?year=`, `web/src/pages/DashboardPage.tsx`. Read-only: it never writes, and every action on it is a link to the page that does the work.
  - Three questions in order: money received, hours worked, what needs attention. Income this month and this year, receipts issued this month (a count by issue date, labelled as such; cancelled ones reported apart), a 12-month bar chart for a selectable year, this month's hours and their calculated value, hours not yet on a receipt (overall and per customer, with the months involved and a shortcut into the Hours page's selection mode for the newest month with rated entries), the five most recently issued receipts, and the quick actions (יצירת קבלה, רישום שעות, צפייה בקבלות).
  - Money figures are the archive's own: `getReceiptArchive` for the current month, the current year and the chart's year (payment date, D2; `counts_in_income` only, D4), so the dashboard can never disagree with the archive. Hours figures are `listWorkEntries` totals (this month; status `unbilled` for the rest). Nothing is summed a second way; the tests compare the dashboard with the archive and the work-entries listing directly (`tests/dashboard.test.ts`).
  - Wording keeps recorded income apart from calculated work value: unbilled hours are "שעות שטרם נכללו בקבלה" with a "שווי מחושב", explicitly not a debt or an unpaid invoice. A footnote states what the archive covers (how many receipts, since when, how many imported), so receipts never imported are not implied.
  - Chart: plain HTML bars (no library), right-to-left by document direction, month numbers instead of names on narrow screens, current month in the accent colour, future months faded, values on hover.
- **Local-only server:** requests must be addressed to `localhost`/`127.0.0.1`/`[::1]` (421 otherwise, against DNS rebinding); POST/PUT/DELETE with another site's `Origin` get 403; responses carry `X-Frame-Options: DENY`, and the UI a CSP with `frame-ancestors 'none'`.
- **Demo mode** refuses the real data directory under any spelling (case, short names, junctions) and any directory with a database it did not create (`DEMO-DATA.txt` marker).
- **Personal data stays out of git.** Business details start empty and are filled in on the Settings page. Research documents, receipt examples, `data/` and `.env` are git-ignored.
- **Historical receipts and duplicate review (Step 10):** `server/domain/imports.ts`, `POST /api/receipts/import`, `POST /api/receipts/:id/duplicate-review`, `web/src/pages/ImportReceiptPage.tsx` (**רישום קבלה קודמת**, from the receipts page), the duplicate card on the receipt page.
  - A receipt issued in ypay, YeshInvoice or Invoice4U is recorded with its original PDF, stored byte for byte (read-only, SHA-256, never re-rendered) and filed by payment month; ypay numbers share the main series and must be below the app's counter (D1), the other systems keep their own series. Number/issue-date order is kept within the main series (I14); the same file or number can't be recorded twice. Same safety pattern as issuing: `tmp/importing/<sha256>.pdf`, one immediate transaction with an `imported` audit event, then the move (RECOVERY.md §5.2). Recorded receipts can't be cancelled here; they belong to the system that issued them.
  - Duplicate review (D4, I7): an append-only log per receipt, the latest entry wins. "Possible" and "confirmed duplicate" take the receipt out of income while the other one keeps counting, so the pair counts once; "confirmed distinct" makes both count. A receipt can only be flagged against one that counts (not cancelled, not itself flagged), when recording it or later.
  - The tooling is complete; recording the actual past receipts is the owner's data entry, from their original PDFs.
- **Windows desktop app (Step 11):** `desktop/` (Electron main process, preload, Electron PDF renderer, installer script), `server/start.ts`, `scripts/build-desktop.ts`, `electron-builder.config.cjs`. See `RELEASE_PLAN.md` and the README.
  - The existing server runs in-process on a random 127.0.0.1 port; every request needs the per-launch session cookie (401 otherwise), on top of the Host/Origin checks. The window is sandboxed (context isolation, no Node), may only navigate within the app, opens only the app's own PDFs, and denies every permission; four IPC calls exist, all validated. Fuses: no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`/inspect, asar integrity, app only from the asar.
  - One process per data directory: Electron's single-instance lock, plus SQLite's exclusive lock held by the server (a dev server on the same folder is refused too). Quitting waits for a running issue or backup, then closes the database.
  - Data in `%APPDATA%\Receipt App\data`, outside the install folder; demo in its own folder. PDFs from Electron's Chromium in a hidden offline window, checked against the Chrome output (`tests/desktop/electron-pdf.test.ts`).
  - Full backups (database + archive + assets + manifest), daily and on request, verified after writing; restore from the **נתונים וגיבוי** page keeps the current data aside. `npm run desktop:migrate` moves the browser setup's data, never touching the source.

---

## 4. Build order

Each step ends with tests or a manual check before the next one starts.

| Step | Scope | Done when |
|---|---|---|
| 0 | **Setup + schema** (this step): project scaffold, migrations, integrity triggers, seed settings and counter 800005 | `npm test` proves I1–I8, I12 and I13 at the DB level; `npm run dev` serves a page and `/api/health` |
| 1 | UI shell: RTL layout, navigation, design tokens, fonts, Settings page (business details, logo, counter forward-only) | Settings save and reload. Hebrew renders RTL |
| 2 | Customers: list, create, edit, archive, detail page | CRUD tests pass. A customer with documents can't be deleted |
| 3 | Work hours: entries, month and customer filters, monthly totals | Totals are exact in minutes and agorot |
| 4 | Receipt PDF template + preview (draft, number 000000, watermark) | The PDF matches the spec. Hebrew text copies out in logical order (pdftotext check). A4 |
| 5 | **Issue flow**: form → preview → issue → archive file | Flow tests: sequential numbers, idempotent replay, no number consumed on failure, file read-only, sha verified |
| 6 | Receipts archive: Year → Month by payment date, search, filters, totals, customer history, download of the stored original | The downloaded bytes match the stored sha256. Totals follow D2 and D4 |
| 7 | **Create receipt from hours**: select entries → prefilled form → issue links the hours | Hours lock after issue and unlock if the receipt is cancelled |
| 8 | Cancellation: linked record + "מבוטל" PDF | The original row and file are byte-identical afterwards. Totals exclude it |
| 9 | Dashboard: month/year income, hours this month, recent receipts, monthly chart, "New receipt" | Totals follow D2 and D4 |
| 10 | Import historical receipts + duplicate review UI | The flagged pair counts once in totals (done; the owner records the past receipts) |
| 11 | Hardening and the Windows desktop app: full backups, startup checks (data dir writable, database lock), installer, end-to-end tests of the packaged app | `npm run test:desktop` passes against the built `.exe` |

---

## 5. Project layout

```
receipt-app/
  IMPLEMENTATION_PLAN.md, receipt-*.md, receipt-field-matrix.csv   (specs, unchanged)
  receipts/, receipt-candidates/                                   (source PDFs, never modified)
  package.json, tsconfig.json, vite.config.ts
  server/
    index.ts            start the server (and serve web/dist in production)
    app.ts              build the Fastify instance (used by tests)
    config.ts
    db/                 connection.ts, migrate.ts, migrations/001_init.sql
    domain/             money.ts, dates.ts, issue.ts, …
    pdf/                template + renderer
    storage/            FileStore interface + local implementation
    routes/
  shared/               types and formatters used by server and web
  web/                  index.html, src/ (pages, components, styles)
  tests/
  data/                 runtime data (gitignored)
```
