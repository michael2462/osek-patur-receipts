import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DB } from "./connection.js";

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

interface Migration {
  version: number;
  name: string;
  sql: string;
}

export function listMigrations(): Migration[] {
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort()
    .map((f) => ({
      version: Number(f.slice(0, 3)),
      name: f,
      sql: fs.readFileSync(path.join(migrationsDir, f), "utf8"),
    }));
}

export function currentVersion(db: DB): number {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT",
  );
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
  return row.v ?? 0;
}

export function pendingMigrations(db: DB): Migration[] {
  const v = currentVersion(db);
  return listMigrations().filter((m) => m.version > v);
}

/**
 * Applies pending migrations, each in its own transaction.
 * `beforeApply` runs once when anything is pending (used to take a backup first).
 */
export function migrate(db: DB, beforeApply?: (pending: Migration[]) => void): number[] {
  const pending = pendingMigrations(db);
  if (pending.length === 0) return [];
  beforeApply?.(pending);
  const record = db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)");
  for (const m of pending) {
    db.transaction(() => {
      db.exec(m.sql);
      record.run(m.version, m.name, new Date().toISOString());
    })();
  }
  const fkProblems = db.pragma("foreign_key_check") as unknown[];
  if (fkProblems.length > 0) {
    throw new Error(`foreign_key_check failed after migration: ${JSON.stringify(fkProblems)}`);
  }
  return pending.map((m) => m.version);
}
