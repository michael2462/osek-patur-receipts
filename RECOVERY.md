# Recovery procedure

How to restore the data directory safely, and what the app does when the restored data is inconsistent.
The UI mirrors this page in Hebrew under **שלמות הנתונים** (`/integrity`), which the red banner links to.

## 1. What must stay together

Everything lives in the data directory: `%APPDATA%\Receipt App\data\` in the desktop app, the project's
`data/` (or `DATA_DIR`) in the browser setup.

| Path | Contents | Can it be rebuilt? |
|---|---|---|
| `app.db` (+ `app.db-wal`, `app.db-shm` while running) | Every receipt record, customer, work entry, the receipt counter, the audit log | **No** |
| `archive/YYYY/MM/<number>_<customer>.pdf` | The original PDF of every issued receipt, written once, read-only; cancellation documents (`…_cancel.pdf`) next to them | **No** (a receipt is never re-rendered, I11) |
| `assets/` | Logo and signature, by content hash | Only by uploading the same images again |
| `backups/full/receipt-app-backup-<time>/` | Full backups: `app.db`, `archive/`, `assets/` and `manifest.json` (SHA-256 of every file). One automatic backup per day (the newest 10 are kept), plus manual ones | Automatic / on request |
| `backups/app-YYYY-MM-DD.db` | A snapshot of `app.db` alone, taken at the first start of each day, plus one before every migration | Automatic |
| `tmp/issuing/`, `tmp/cancelling/`, `tmp/importing/`, `quarantine/` | Working files of interrupted operations (see §5) | Not needed |

`app.db` and `archive/` describe the same receipts from two sides: every row has the path and SHA-256 of
its PDF, and every receipt-shaped file in the archive must belong to a row. **They must always be
restored together, from the same moment.** A full backup holds both; the `app-YYYY-MM-DD.db` snapshots
hold the database only.

The automatic full backups are on the same disk as the data. Copy one regularly off the computer
(**נתונים וגיבוי → גיבוי לתיקייה אחרת…** to an external disk or a synced folder). Restoring part of a
backup is what creates the situations in §3 and §4.

## 2. Normal restore

**Desktop app:** **נתונים וגיבוי**, then **שחזור…** next to a backup (or **שחזור מתיקייה אחרת…** for
one elsewhere). The app verifies every file of the backup against its manifest, shows the receipt counts
of the backup and of the current data for confirmation, stops its server, renames the current data
directory to `data-before-restore-<time>` (nothing is deleted), copies the backup in, verifies the copy,
and starts again. If anything fails, the original directory is put back.

**By hand** (browser setup, or a backup made by copying the folder):

1. Close the app.
2. Copy the current data directory somewhere safe, as it is. Nothing is deleted in this procedure.
3. Copy the backup into place: `app.db`, `archive/` and `assets/` from the same backup folder. Delete
   stale `app.db-wal` and `app.db-shm` files if the backup did not include them.
4. Start the app and open **שלמות הנתונים**. It should say the data is consistent.

## 3. What the app checks at every start

Before serving anything, `server/domain/issue-recovery.ts` (`IntegrityMonitor.start`):

- settles files of interrupted issues (§5);
- verifies that every committed receipt's original exists and matches its recorded hash;
- lists every receipt file in `archive/` that no row refers to (**unrecorded files**: the database is
  older than the archive, so historical records are missing);
- computes **missing numbers**: numbers from the next receipt number up to the highest unrecorded file
  that have neither a row nor a file (both the record and the original are gone);
- scans `backups/*.db` for a database that holds more receipts than the live one (**newer backup**:
  the live database is older than a backup, and that backup is the file to restore).

The result is on `GET /api/health` and `GET /api/integrity`, logged at startup, and shown as a banner.

While any of these stands, the app **blocks**:

- issuing a receipt (`POST /api/receipts`) and the pre-issue check: `409 data_inconsistent`;
- moving the receipt counter in Settings: `409 data_inconsistent`;
- downloading an original that is missing or changed: `500 pdf_integrity`.

It never moves, renames, deletes or rewrites a file in `archive/`, never moves the counter on its own,
and never re-renders an issued receipt. Unrecorded files stay where they are: they may already be with a
customer, and their number must never be reused.

The unrecorded-file check runs again on every issue (a file that appears while the app runs blocks the
next issue). The hash check of all originals runs at startup; afterwards only the files it flagged are
re-checked, so a file restored while the app runs clears its entry without a restart.

## 4. When the restored data is inconsistent

### 4.1 The database is older than the archive (unrecorded files, or a newer backup)

Typical cause: `app.db` was restored from an older backup, or the folder was copied while the archive
kept growing. The receipts whose files have no row were issued and probably delivered.

1. Close the app and copy `data/` aside (§2, steps 1–2).
2. Find the newest database that knows every unrecorded number:
   - if the page lists a **newer backup**, that file in `data/backups/` is it;
   - otherwise look in your external backups of `data/`.
3. Copy it over `data/app.db` and remove stale `app.db-wal` / `app.db-shm`.
4. Start the app. The unrecorded files should now be recorded and the status consistent.

If a database with those records exists anywhere, restore it. Acknowledging (§4.3) is for the case
where it does not.

### 4.2 The archive is older than the database (missing or changed originals)

Typical cause: `archive/` was restored from an older backup, a file was deleted, or a file was edited.

1. Close the app and copy `data/` aside.
2. Restore the missing files from a backup of `archive/`, to exactly the same path. The app accepts a
   restored file only if its SHA-256 matches the one recorded at issue, so only the true original works.
3. Start the app, or just reopen **שלמות הנתונים**: restored files clear their entries at once.

### 4.3 Acknowledging a gap that cannot be restored

This is the last resort, never the default, and it is **not a repair**: acknowledging a missing record
is not the same as restoring it. It records, permanently, that the owner has reviewed exactly the
problems shown and that no backup completes them, and it moves the receipt counter past the highest
number that has a file so that no number is ever used twice. Nothing else changes.

Take it only after a professional review: go over the gap with the accountant or tax adviser, and keep
evidence of the missing receipts outside the app (the e-mails they were sent in, copies at the
accountant's). The UI keeps this option folded at the bottom of the page, under "אפשרות חריגה", and
requires a written reason plus three explicit confirmations (all backups checked, reviewed with a
professional, consequences understood) before the final dialog, whose default button is cancel.

Rules enforced by the server (`POST /api/integrity/acknowledge`):

- refused while a newer backup exists (`409 newer_backup_exists`): restore it instead;
- the request must list exactly the pending unrecorded files, missing numbers and originals
  (`409 state_changed` otherwise), so nothing is acknowledged unseen;
- a reason of at least 5 characters is required;
- it runs under the issue lock and in one transaction: acknowledgement rows
  (`integrity_acknowledgements`, `integrity_acknowledged_items`, append-only), the counter move and the
  audit events (`integrity_acknowledged`, `counter_changed` with reason `integrity_acknowledged`)
  all commit together or not at all;
- files are untouched; acknowledged unrecorded files keep appearing on the page as acknowledged gaps.
  They are not in the receipts list or in the totals, because their records do not exist.

An acknowledged item is matched by its content: an unrecorded file that is changed afterwards, or an
acknowledged changed original that changes again, blocks again as a new problem. A new unrecorded file
always blocks until it is restored or acknowledged in turn.

What acknowledging does **not** do: it cannot recreate receipt records from PDFs (the amount, customer
and payment details are not reliably recoverable from a file), so acknowledged receipts stay outside
the archive and the income totals. Keep their PDFs; the acknowledgement and the audit log record where
they are and why their records are missing.

### 4.4 Deliberately bypassing a "newer backup" block

Only if you are certain the backup is wrong (for example, it belongs to another installation): move the
file out of `data/backups/` to a folder of your own. Do not delete it. The block lifts on the next
check; any unrecorded files still have to be restored or acknowledged.

### 4.5 Trying the procedure safely (recovery demo)

`npm run demo:recovery` builds four throwaway data directories under `../receipt-app-recovery-demo/`
with fictional receipts, each left in one inconsistent state, and serves them in demo mode on ports
4501 (unrecorded files and a lost number), 4502 (a missing original), 4503 (a newer backup) and 4504
(a gap already acknowledged). Each directory keeps the "lost" pieces under `_simulation/` with a
README, so the restore steps above can be exercised by hand. `-- --reset` rebuilds them. Nothing in
these directories is real, and demo mode refuses to open the real data directory.

## 5. Interrupted issues (automatic)

Issuing writes the PDF to `tmp/issuing/<token>.pdf` inside the database transaction and moves it into
`archive/` after the commit. At startup:

- a pending file with no committed row (crash before commit) is moved to
  `quarantine/NOT-ISSUED_<timestamp>_<token>.pdf`. It was never issued, its number was never used.
  Keep it for inspection or delete it;
- a pending file whose row committed (crash before the move) is moved into the archive after a hash check.

No action is needed; the banner reports what happened.

### 5.1 Interrupted cancellations

Cancelling a receipt (Step 8) works the same way with its own document: the cancellation row is
committed together with `tmp/cancelling/<token>.pdf`, and the file is then moved next to the original
as `…_cancel.pdf`. At startup:

- a file in `tmp/cancelling/` whose cancellation row exists is moved into the archive (the receipt *is*
  cancelled; only the move was interrupted);
- a file with no row goes to `quarantine/NOT-CANCELLED_<timestamp>_<token>.pdf`: the cancellation never
  happened and the receipt is still issued.

A missing or changed cancellation document is reported like a missing or changed original (the
"שלמות הנתונים" page says "הודעת הביטול" next to it) and blocks only that document's download; the
original receipt is never touched by a cancellation, so it stays available.

### 5.2 Interrupted recordings of earlier receipts

Recording a receipt issued in another system (Step 10) follows the same pattern with the original PDF:
`tmp/importing/<sha256>.pdf` is written first, the row is committed, and the file is then moved into the
archive. At startup a pending file whose row exists is moved into the archive after a hash check; one
with no row goes to `quarantine/NOT-IMPORTED_<timestamp>_<sha256>.pdf` (nothing was recorded; record the
receipt again).

## 6. Checklist before contacting anyone about a gap

- [ ] The whole `data/` folder as found was copied aside, unchanged.
- [ ] `data/backups/` was checked for a database newer than the live one (the page lists it if so).
- [ ] External backups of `data/` were checked for `app.db` and `archive/` from the same moment.
- [ ] The numbers listed as unrecorded or missing were compared with the receipts actually sent to
      customers (email, messages), so the acknowledgement reason can say where each one is.
