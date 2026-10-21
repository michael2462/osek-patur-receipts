import fs from "node:fs";
import type { AppConfig } from "../config.js";
import { openDatabase, type DB } from "./connection.js";
import { migrate } from "./migrate.js";
import { backupDatabase, todayLabel } from "./backup.js";
import { DomainError } from "../domain/errors.js";

export function ensureDataDirs(config: AppConfig): void {
  for (const dir of [config.dataDir, config.archiveDir, config.assetsDir, config.backupsDir, config.tmpDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Takes SQLite's exclusive lock on the database and keeps it until the connection closes, so no other
 * process (a second copy of the app, a dev server, a migration run) can read or write it meanwhile.
 * Throws `database_in_use` if another process holds it.
 */
export function lockDatabase(db: DB, waitMs = 5000): void {
  db.pragma("locking_mode = EXCLUSIVE");
  // A previous instance that is still shutting down gets a moment to let go.
  const busy = db.pragma("busy_timeout", { simple: true }) as number;
  db.pragma(`busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
  try {
    // The lock is taken by the next write transaction and then held.
    db.exec("BEGIN IMMEDIATE; COMMIT;");
  } catch (err) {
    db.pragma("locking_mode = NORMAL");
    throw inUse(err);
  } finally {
    db.pragma(`busy_timeout = ${busy}`);
  }
}

/** SQLITE_BUSY while opening means another process has the database: said in words, not as a code. */
function inUse(err: unknown): unknown {
  const code = (err as { code?: string }).code ?? "";
  if (code !== "SQLITE_BUSY" && !code.startsWith("SQLITE_BUSY_")) return err;
  return new DomainError(
    "database_in_use",
    "מסד הנתונים כבר פתוח בתהליך אחר (עותק נוסף של האפליקציה או שרת פיתוח). יש לסגור אותו ולנסות שוב.",
    409,
  );
}

/**
 * Opens the app database, takes the daily backup and applies pending migrations (backup first).
 * With `exclusive`, the lock is taken before anything else touches the file.
 */
export function initDatabase(
  config: AppConfig,
  options: { exclusive?: boolean; lockWaitMs?: number } = {},
): { db: DB; applied: number[]; backup: string | null } {
  ensureDataDirs(config);
  const isNew = !fs.existsSync(config.dbPath);
  let db: DB;
  try {
    db = openDatabase(config.dbPath, { timeoutMs: options.exclusive ? options.lockWaitMs : undefined });
  } catch (err) {
    throw inUse(err);
  }
  try {
    if (options.exclusive) lockDatabase(db, options.lockWaitMs);
    let backup: string | null = null;
    if (!isNew) {
      backup = backupDatabase(db, config.backupsDir, todayLabel());
    }
    const applied = migrate(db, () => {
      if (!isNew) backupDatabase(db, config.backupsDir, `${todayLabel()}-pre-migration-${Date.now()}`);
    });
    return { db, applied, backup };
  } catch (err) {
    db.close();
    throw inUse(err);
  }
}
