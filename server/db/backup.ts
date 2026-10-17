import fs from "node:fs";
import path from "node:path";
import type { DB } from "./connection.js";

/**
 * Writes a consistent snapshot of the live database (I16).
 * VACUUM INTO refuses to overwrite, so an existing file for the same label is kept as-is.
 */
export function backupDatabase(db: DB, backupsDir: string, label: string): string | null {
  fs.mkdirSync(backupsDir, { recursive: true });
  const target = path.join(backupsDir, `app-${label}.db`);
  if (fs.existsSync(target)) return null;
  db.prepare("VACUUM INTO ?").run(target);
  return target;
}

export function todayLabel(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
