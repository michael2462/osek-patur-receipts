# Receipt app (local)

A personal receipts, customers and work-hours app for an Israeli עוסק פטור. It runs on this computer only.

The specs are in `receipt-*.md`, and the build plan and integrity rules are in `IMPLEMENTATION_PLAN.md`.

## Run

```bash
npm install
npm run dev        # UI at http://127.0.0.1:5173 (API on 127.0.0.1:4317)
npm test           # integrity and flow tests
npm run typecheck
npm run pdf:samples   # renders synthetic receipts to data/tmp/receipt-samples for a visual check
npm run demo          # isolated demo with fictional data on http://127.0.0.1:4400
npm run demo:recovery # four isolated, deliberately inconsistent demos on ports 4501-4504 (see RECOVERY.md §4.5)
```

PDFs are rendered by the locally installed Chrome or Edge (found automatically; set `CHROME_PATH` to override). Nothing is sent to an external service.

Production-style run: `npm run build && npm start`, then open http://127.0.0.1:4317.

## Data

Everything lives in `data/`, which is never committed:

| Path | Contents |
|---|---|
| `app.db` | SQLite database |
| `archive/YYYY/MM/` | Issued PDFs, filed by payment month |
| `assets/` | Logo and signature, stored by content hash |
| `backups/` | A daily snapshot, plus one before each migration |
| `tmp/issuing/` | A receipt's PDF while it is being issued; moved into `archive/` after the commit |
| `tmp/cancelling/` | A cancellation document while the receipt is being cancelled; moved into `archive/` (next to the original, `…_cancel.pdf`) after the commit |
| `quarantine/` | Files of issues or cancellations interrupted before they committed, moved aside at startup (`NOT-ISSUED_…`, `NOT-CANCELLED_…`). They never took effect; keep them for inspection or delete them |

Set `DATA_DIR` to move it elsewhere. **Back up the whole `data/` folder**, and restore `app.db` and `archive/` together: the automatic backups in `backups/` hold the database only.

If a restore leaves the two apart (receipt files with no record, records with no file, or a backup newer than the live database), the app says exactly which receipts are affected, leaves every file where it is, and blocks issuing until the data is restored. It never skips numbers or accepts missing records on its own; a gap that truly cannot be restored must be acknowledged explicitly, with a reason, and that acknowledgement is recorded permanently. The procedure is in [RECOVERY.md](RECOVERY.md) and, in Hebrew, on the app's **שלמות הנתונים** page.

Issued receipts can't be edited or deleted. The database itself enforces this (see `server/db/migrations/001_init.sql`).
