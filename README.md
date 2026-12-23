# Osek Patur Receipts

A Windows desktop app for an Israeli self-employed business (עוסק פטור): it issues receipts, keeps customers and logs work hours. The interface is in Hebrew. Everything stays on your computer, with no account and no cloud.

![The dashboard in demo mode, with fictional data](docs/dashboard.png)

## Why I built it

I needed receipts, customers and work hours in one simple place, without handing business data to an online service. Receipts are records you can't afford to lose, so most of the work went into integrity: numbers are never skipped, receipts are cancelled but never edited, and every backup is verified.

## Highlights

- Issues numbered PDF receipts and separate cancellation documents
- Turns logged hours into a receipt
- Shows income by month, and hours not yet billed
- Makes verified daily backups and restores them
- Has a demo mode with fictional data, kept apart from real data

**Stack:** Electron, React, TypeScript, Node.js, SQLite, Vite, Vitest

**Try it:** `npm install`, then `npm run demo`, and open http://127.0.0.1:4400

> This is a personal tool. It hasn't been certified as accounting software: check the requirements with an accountant before relying on it.

The build plan and integrity rules are in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md), and the release checklist is in [RELEASE_PLAN.md](RELEASE_PLAN.md).

## Windows desktop app

### Install and launch

1. Run `release\Receipt-App-Setup-<version>.exe` (built with `npm run desktop:build`). It installs for the current user only, needs no administrator rights, and lets you choose the folder and whether to add a desktop shortcut. Windows SmartScreen may warn on first run because the installer isn't code-signed: **More info → Run anyway**.
2. Start **Receipt App** from the Start Menu (or the desktop shortcut). There is no terminal and no server to start: the app starts its own local server on a random 127.0.0.1 port, reachable only from its own window.
3. On first start, fill in **הגדרות** (business details) before issuing the first receipt.

**Receipt App (הדגמה)** in the Start Menu opens the same app in demo mode: fictional data, in a separate folder, marked DEMO everywhere.

Only one copy runs at a time; opening it again brings the running window forward.

### Where the data lives

| Folder | Contents |
|---|---|
| `%APPDATA%\Receipt App\data\` | The business data: database, receipt PDFs, logo and signature, backups (layout below) |
| `%APPDATA%\Receipt App\logs\main.log` | The app's log |
| `%APPDATA%\Receipt App Demo\` | Demo mode, kept apart |

The data folder is outside the installation folder. **Updating, reinstalling or uninstalling the app never changes or deletes it.** The **נתונים וגיבוי** page shows the exact path and has a button that opens it.

### Backup and restore

- **Automatic:** on the first start of each day the app writes a full backup (database + every receipt and cancellation PDF + logo and signature + a manifest with SHA-256 hashes) to `data\backups\full\` and verifies it. The newest 10 automatic backups are kept; manual ones are never removed.
- **Manual:** **נתונים וגיבוי → גיבוי עכשיו**, or **גיבוי לתיקייה אחרת…** to write one to an external drive or a synced folder. The automatic backups sit on the same disk, so copy one off the computer regularly.
- **Verify:** **בדיקה** next to any backup re-checks every file against its hash and the database against its PDFs.
- **Restore:** **שחזור…** next to a backup, or **שחזור מתיקייה אחרת…** for one on an external drive. The backup is verified, you confirm the receipt counts in a native dialog, the current data folder is kept aside as `data-before-restore-<time>` (never deleted), and the app restarts on the restored data.

Details and the manual procedure: [RECOVERY.md](RECOVERY.md).

### Moving data from the browser setup

If you used the browser version (`npm run dev` / `npm start`, data in the project's `data/` folder), move that data into the desktop app with:

```bash
npm run desktop:migrate              # dry run: checks and reports, changes nothing
npm run desktop:migrate -- --apply   # performs it (close Receipt App first)
```

The source folder is never opened or modified: it is hashed, copied, and hashed again. The copy is brought up to date, backed up and verified, then restored into `%APPDATA%\Receipt App\data`. Afterwards the record counts, every PDF's hash and the receipt numbering are compared with the source. A target that already holds business data is refused (nothing is ever merged); an empty target from a first start is kept aside, not deleted. The verified backup stays in `%APPDATA%\Receipt App\migration-<time>\`. `--from=<dir>` and `--to=<dir>` override the folders.

### Uninstall

**Settings → Apps → Receipt App → Uninstall** (or the uninstaller in the install folder). It removes the program and its shortcuts only; `%APPDATA%\Receipt App` stays. Delete that folder yourself only after keeping a backup elsewhere.

## Development

```bash
npm install
npm run dev           # UI at http://127.0.0.1:5173 (API on 127.0.0.1:4317)
npm test              # integrity and flow tests
npm run typecheck
npm run pdf:samples   # renders synthetic receipts to data/tmp/receipt-samples for a visual check
npm run demo          # isolated demo with fictional data on http://127.0.0.1:4400
npm run demo:recovery # four isolated, deliberately inconsistent demos on ports 4501-4504 (see RECOVERY.md §4.5)

npm run desktop:dev   # builds the app into build/desktop/app and opens it in Electron (data: %APPDATA%\Receipt App (development))
npm run desktop:build # the same, plus the installer in release/
npm run test:desktop  # Electron PDF output vs Chrome, and a smoke test of release/win-unpacked/ReceiptApp.exe
```

In the browser setup, PDFs are rendered by the locally installed Chrome or Edge (found automatically; set `CHROME_PATH` to override). The desktop app uses its own bundled Chromium and needs no browser. Nothing is sent to an external service.

Production-style browser run: `npm run build && npm start`, then open http://127.0.0.1:4317.

The desktop build (`scripts/build-desktop.ts`) stages only what the app runs (the bundled main process, the built UI, migrations, better-sqlite3 and the Heebo font files) and refuses to package databases, PDFs, `.env` files or research documents. `--data-root=<dir>` puts all of a desktop run's data under `<dir>` (used by the tests).

## Data layout

The browser setup keeps everything in the project's `data/` (or `DATA_DIR`); the desktop app in `%APPDATA%\Receipt App\data\`. Neither is ever committed.

| Path | Contents |
|---|---|
| `app.db` | SQLite database |
| `archive/YYYY/MM/` | Issued PDFs, filed by payment month; cancellation documents next to them (`…_cancel.pdf`); recorded earlier receipts with their original PDFs |
| `assets/` | Logo and signature, stored by content hash |
| `backups/` | A daily database snapshot, plus one before each migration |
| `backups/full/` | Full backups (database + archive + assets + manifest) |
| `tmp/issuing/`, `tmp/cancelling/`, `tmp/importing/` | A document while it is being issued, cancelled or recorded; moved into `archive/` after the commit |
| `quarantine/` | Files of operations interrupted before they committed, moved aside at startup (`NOT-ISSUED_…`, `NOT-CANCELLED_…`, `NOT-IMPORTED_…`). They never took effect; keep them for inspection or delete them |

Restore `app.db` and `archive/` together, always from the same moment; a full backup holds both.

If a restore leaves the two apart (receipt files with no record, records with no file, or a backup newer than the live database), the app says exactly which receipts are affected, leaves every file where it is, and blocks issuing until the data is restored. It never skips numbers or accepts missing records on its own; a gap that truly cannot be restored must be acknowledged explicitly, with a reason, and that acknowledgement is recorded permanently. The procedure is in [RECOVERY.md](RECOVERY.md) and, in Hebrew, on the app's **שלמות הנתונים** page.

Issued receipts can't be edited or deleted. The database itself enforces this (see `server/db/migrations/001_init.sql`).
