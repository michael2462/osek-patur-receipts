import Database from "better-sqlite3";

export type DB = Database.Database;

/**
 * Opens the SQLite database with the pragmas the integrity rules depend on.
 * Foreign keys are off by default in SQLite, and every RESTRICT rule needs them.
 */
export function openDatabase(file: string, options: { timeoutMs?: number } = {}): DB {
  const db = new Database(file, { timeout: options.timeoutMs ?? 5000 });
  try {
    if (file !== ":memory:") {
      db.pragma("journal_mode = WAL");
    }
    db.pragma("foreign_keys = ON");
    // Without this, INSERT OR REPLACE deletes conflicting rows WITHOUT firing delete triggers,
    // which would let a receipt be silently overwritten (I4/I5).
    db.pragma("recursive_triggers = ON");
    db.pragma("synchronous = FULL");
    db.pragma("busy_timeout = 5000");
    if (db.pragma("foreign_keys", { simple: true }) !== 1 || db.pragma("recursive_triggers", { simple: true }) !== 1) {
      throw new Error("SQLite integrity pragmas could not be enabled");
    }
    return db;
  } catch (err) {
    db.close(); // a half-opened connection would keep the file open
    throw err;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
