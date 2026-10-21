# Release plan: Windows desktop app (v1.0)

Goal: a finished, installable Windows app for daily personal use, with no terminal, no dev server and no VS Code. The current architecture stays as it is (React UI, Fastify server, SQLite, integrity rules I1–I16). This plan only adds to it.

## Findings from the inspection (2026-10-21)

- **State:**
  - Steps 0–9 of `IMPLEMENTATION_PLAN.md` are done and committed.
  - The test suite (345 tests) passes and typecheck is clean.
- **Unfinished plan steps:**
  - **Step 10:** importing historical receipts and the duplicate review UI. The schema already supports both (`source_system`, `duplicate_reviews`); there is no API or UI yet.
  - **Step 11:** hardening (startup checks, end-to-end flow).
- **Placeholders and broken paths:**
  - The catch-all route renders `Placeholder` ("ייבנה בשלב 0"), which is a dead end.
  - The integrity page can only be reached from a banner.
- **Backup gap:** the only backup is a daily `VACUUM INTO` of the database.
  - Nothing copies the archive PDFs, the cancellation documents or the logo and signature.
  - There is no backup control in the UI.
  - The guidance talks about `data/` and `RECOVERY.md`, which a desktop user can't act on.
- **Desktop blockers:**
  - Paths are tied to the source tree: `config.projectRoot`, `data/` inside the project, and migrations and fonts resolved next to the `.ts` files.
  - The server can only be started with `tsx`.
  - Nothing stops a second process from opening the same database.
  - PDFs need an installed Chrome or Edge.
- **Real project data (`data/`)** was inspected through a copy:
  - schema v1, 0 receipts, 0 customers, empty settings, counter 800005.
  - Nothing of value needs migrating. It stays untouched.

## Checklist

### P0: desktop app and data safety
- [x] Reusable server start (`server/start.ts`): explicit web/migrations/fonts paths, clean shutdown, and an exclusive SQLite lock so only one process can open a data directory.
- [x] Electron shell (`desktop/`):
  - single-instance lock; the server runs in-process on 127.0.0.1 with a random port and a per-launch session token;
  - `contextIsolation` and `sandbox` on, no Node in pages, four validated IPC calls;
  - navigation and window-open restrictions, all permissions denied, fuses (no run-as-node, asar integrity);
  - PDF windows, downloads through a save dialog, clean exit.
- [x] Data in the Windows user profile (`%APPDATA%\Receipt App\data`), never in the install folder. Demo mode gets its own directory (`--demo`). Chromium's state is kept apart from business data.
- [x] PDF rendering with Electron's bundled Chromium (`printToPDF` in a hidden, offline window), checked against the approved Chrome output: fonts, A4, RTL text layer, watermark, multi-page, cancellation.
- [x] Full backup: database + archive + assets + manifest with sha256, verified after writing; daily and on request, to `backups/full/` or a folder the user picks. A "נתונים וגיבוי" page with verify and restore.
- [x] Packaging:
  - esbuild bundle, staging directory, electron-builder NSIS;
  - per-user install, Start Menu (app + demo), optional desktop shortcut, icon;
  - the uninstaller keeps the data;
  - no source receipts, databases or secrets in the package (checked at staging and in the packaged-app test).
- [x] Migration from the project `data/` folder: `npm run desktop:migrate`, a dry run by default; never automatic, never opens or writes the source, never merges into existing data; verifies counts, hashes and numbering.

### P1: completeness
- [x] Step 10: record a receipt issued elsewhere (ypay / YeshInvoice / Invoice4U) with its original PDF (stored read-only with its hash), plus a duplicate review (append-only, D4), with UI.
- [x] A proper 404 page; a navigation entry for data and backup (which links to integrity).
- [x] Startup checks (Step 11): data directory writable, database lock. Failures are shown as a clear Hebrew dialog, not a crash. (The PDF engine is bundled, so there is nothing to find.)

### P2: polish
- [x] Desktop wording: real paths instead of `data/`; restore through the app instead of copying folders.
- [ ] ~~Settings for a custom desktop data folder~~: dropped. The location is fixed (`%APPDATA%\Receipt App\data`) so updates, backups and the migration always find it; `--data-root` exists for tests.
- [x] Window: minimum size, remembered size and position, Hebrew title, hidden menu bar (Alt shows edit and zoom).
- [x] Docs: README (desktop install and run, data location, backup, migration, uninstall), RECOVERY.md for the desktop paths and full backups.

### Validation (2026-10-21, all on synthetic data in throwaway folders)
- [x] `npm run typecheck` clean; `npm test`: 379 tests in 20 files pass; production build (vite + esbuild) passes.
- [x] `npm run test:desktop`, 16 tests:
  - Electron PDF output vs the installed Chrome for 8 documents (ordinary, draft, minimal, long, overflow, three-page original and draft, cancellation): same page count, A4 boxes, fonts and extracted text; Heebo embedded with ToUnicode, `lang he`, tagged, titled, never signed; page numbering and the draft watermark on every page;
  - the packaged `ReceiptApp.exe` (launched with `ELECTRON_RUN_AS_NODE=1` to prove the fuse): startup and data initialization with a verified automatic backup, no Node in the page and 401 for requests without the session, preview (no number used), issue (a retry is a replay), the downloaded PDF equals the stored file and its recorded hash, cancellation with a separate document and the original byte for byte, full backup and verify, second instance hands over and exits, clean exit releases the database lock, everything persists across a restart, demo mode in its own folder, package contents free of data.
- [x] Restore from the desktop UI, driven through the native dialogs: verification, the count comparison with the "fewer receipts" warning, the current data kept as `data-before-restore-<time>`, the app restarting on the restored data.
- [x] Import form and duplicate review clicked through in the app: a real file upload is stored byte for byte; confirm duplicate, then distinct, all logged; recording the same number or file again is refused with field messages.
- [x] Silent install into a temporary folder: Start Menu shortcuts (app, demo) and the uninstall entry created; the installed copy launches and exits cleanly; silent uninstall removes the program, shortcuts and entry, and keeps `%APPDATA%\Receipt App`.
- [x] The real `data/` folder: same SHA-256 for `app.db`, `app.db-wal` and the backup as at the start; nothing migrated.

## Open legal and accounting questions (need an accountant before real use)

These are assumptions in the app, not verified facts:

1. **Software registration.** Does an עוסק פטור issuing receipts from self-built software need registered software ("תוכנה רשומה") or any notice to the Tax Authority? Does the document need a software registration number or other wording?
2. **Cancellation.** The current method:
   - an append-only cancellation record;
   - a separate "מבוטלת" document;
   - the number stays used.

   Open points: whether this is acceptable, whether a receipt already reported can be cancelled this way, and whether a credit or refund document is required instead.
3. **Electronic delivery.** Is a PDF without a digital signature acceptable as the original when sent by email? The app never claims a signature (D6).
4. **Numbering.** Is continuing the ypay series from 800005, with app receipts and the imported ypay receipts in one series, acceptable?
5. **Required receipt content.** The printed fields and labels: "עוסק פטור", ID, "מסמך ממוחשב", the original/copy marking, and whether an address is required.
6. **Duplicate 30001 / 800002 (D4).** Which record is valid, and how it should appear in income figures.
7. **Retention and backups.** The required retention period and backup frequency for a computerised system, and whether backups must be stored off the computer.
8. **Date rules.** Payment date ≤ issue date, except a post-dated cheque. One payment method per receipt.
