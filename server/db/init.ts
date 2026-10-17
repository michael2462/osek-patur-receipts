import fs from "node:fs";
import type { AppConfig } from "../config.js";
import { openDatabase, type DB } from "./connection.js";
import { migrate } from "./migrate.js";
import { backupDatabase, todayLabel } from "./backup.js";

export function ensureDataDirs(config: AppConfig): void {
  for (const dir of [config.dataDir, config.archiveDir, config.assetsDir, config.backupsDir, config.tmpDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Opens the app database, takes the daily backup and applies pending migrations (backup first). */
export function initDatabase(config: AppConfig): { db: DB; applied: number[]; backup: string | null } {
  ensureDataDirs(config);
  const isNew = !fs.existsSync(config.dbPath);
  const db = openDatabase(config.dbPath);
  let backup: string | null = null;
  if (!isNew) {
    backup = backupDatabase(db, config.backupsDir, todayLabel());
  }
  const applied = migrate(db, () => {
    if (!isNew) backupDatabase(db, config.backupsDir, `${todayLabel()}-pre-migration-${Date.now()}`);
  });
  return { db, applied, backup };
}
