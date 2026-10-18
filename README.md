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
| `quarantine/` | Files of issues interrupted before they committed, moved aside at startup (`NOT-ISSUED_…`). They were never issued; keep them for inspection or delete them |

Set `DATA_DIR` to move it elsewhere. **Back up the whole `data/` folder**, and restore `app.db` and `archive/` together: the automatic backups in `backups/` hold the database only. If the database is ever older than the archive, the app shows a banner and refuses to issue any number that already has a file, so no number is used twice.

Issued receipts can't be edited or deleted. The database itself enforces this (see `server/db/migrations/001_init.sql`).
