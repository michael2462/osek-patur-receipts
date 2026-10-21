/**
 * Full backups: everything needed to restore the business records, in one plain folder.
 *
 *   receipt-app-backup-2026-10-21_2045/
 *     app.db          a consistent snapshot (VACUUM INTO)
 *     archive/…       every issued original and cancellation document, byte for byte
 *     assets/…        logos and signatures
 *     manifest.json   counts, numbering and the sha256 of every file
 *     README.txt      how to restore
 *
 * The snapshot and the file copy run under the same per-database lock as issuing and cancelling, so no
 * receipt can be added halfway through. After writing, the backup is verified on its own: every file
 * against the manifest, the database with integrity_check, and every receipt and cancellation row
 * against its file's recorded hash. Nothing here ever changes the live data directory.
 *
 * Restoring (desktop app, restoreFullBackup) never deletes anything: the current data directory is
 * renamed aside first, and the restored copy is verified before it is used.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { DB } from "../db/connection.js";
import { currentVersion } from "../db/migrate.js";
import type { BackupSummary, BackupVerification } from "../../shared/api-types.js";
import { serialized } from "./issue-lock.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";

export const BACKUP_PREFIX = "receipt-app-backup-";
export const MANIFEST = "manifest.json";
/** Automatic full backups inside the data directory; manual ones go wherever the user chooses. */
export const AUTO_BACKUP_DIR = "full";
export const AUTO_BACKUPS_KEPT = 10;

interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  format: "receipt-app-backup";
  formatVersion: 1;
  createdAt: string;
  kind: "auto" | "manual";
  appVersion: string | null;
  schemaVersion: number;
  receipts: { count: number; highestNumber: number | null; nextNumber: number; cancellations: number };
  files: ManifestFile[];
}

const sha256File = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** "2026-10-21_2045" in local time, plus seconds when needed to keep the name unique. */
function folderLabel(d: Date, withSeconds: boolean): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
  return withSeconds ? `${base}${p(d.getSeconds())}` : base;
}

function listFiles(root: string, rel: string): string[] {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
}

function receiptFigures(db: Database.Database | DB) {
  return {
    count: db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number,
    highestNumber: db.prepare("SELECT MAX(number) FROM receipts WHERE series = 'main'").pluck().get() as number | null,
    nextNumber: db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number,
    cancellations: db.prepare("SELECT COUNT(*) FROM cancellations").pluck().get() as number,
  };
}

const README = `גיבוי מלא של אפליקציית הקבלות
================================
התיקייה מכילה את מסד הנתונים (app.db), את כל קובצי ה-PDF שהופקו (archive) ואת הלוגו והחתימה (assets).
manifest.json מפרט כל קובץ עם טביעת SHA-256 שלו.

שחזור: באפליקציה, בעמוד "נתונים וגיבוי" > "שחזור מגיבוי", ובוחרים בתיקייה הזאת.
התיקייה הנוכחית של הנתונים לא נמחקת: היא מועברת הצידה, והגיבוי נבדק לפני שהוא נטען.
אין לשנות קבצים בתיקייה הזאת.

Full backup of the receipts app: database (app.db), every issued PDF (archive/), logo and signature
(assets/). manifest.json lists every file with its SHA-256. Restore from the app: "נתונים וגיבוי" >
"שחזור מגיבוי". Do not edit the files in this folder.
`;

/**
 * Writes a full backup into a new folder under `targetParent` and verifies it. Never overwrites: the
 * folder name is new, and every file is created exclusively.
 */
export function createFullBackup(
  db: DB,
  dataDir: string,
  targetParent: string,
  options: { kind: "auto" | "manual"; appVersion?: string | null; now?: Date },
): Promise<BackupSummary> {
  return serialized(db, async () => {
    const now = options.now ?? new Date();
    fs.mkdirSync(targetParent, { recursive: true });
    const resolvedParent = path.resolve(targetParent);
    const resolvedData = path.resolve(dataDir);
    // A manual backup inside the live archive or assets would be copied into the next backup, and so on.
    for (const inner of ["archive", "assets", "tmp", "quarantine"]) {
      const dir = path.join(resolvedData, inner);
      if (resolvedParent === dir || resolvedParent.startsWith(dir + path.sep)) {
        throw new DomainError("validation", "אי אפשר לשמור גיבוי בתוך תיקיית הארכיון של האפליקציה. יש לבחור תיקייה אחרת.", 400);
      }
    }

    let dir = path.join(resolvedParent, BACKUP_PREFIX + folderLabel(now, false));
    if (fs.existsSync(dir)) dir = path.join(resolvedParent, BACKUP_PREFIX + folderLabel(now, true));
    fs.mkdirSync(dir); // not recursive: fails if it exists
    try {
      const files: ManifestFile[] = [];
      const dbFile = path.join(dir, "app.db");
      db.prepare("VACUUM INTO ?").run(dbFile);
      files.push({ path: "app.db", size: fs.statSync(dbFile).size, sha256: sha256File(dbFile) });

      for (const rel of [...listFiles(dataDir, "archive"), ...listFiles(dataDir, "assets")]) {
        const src = path.join(dataDir, rel);
        const dest = path.join(dir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
        const sha = sha256File(src);
        if (sha256File(dest) !== sha) throw new Error(`copy of ${rel} does not match the original`);
        files.push({ path: rel, size: fs.statSync(dest).size, sha256: sha });
      }

      const manifest: BackupManifest = {
        format: "receipt-app-backup",
        formatVersion: 1,
        createdAt: now.toISOString(),
        kind: options.kind,
        appVersion: options.appVersion ?? null,
        schemaVersion: currentVersion(db),
        receipts: receiptFigures(db),
        files,
      };
      fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2), { flag: "wx" });
      fs.writeFileSync(path.join(dir, "README.txt"), README, { flag: "wx" });

      const check = verifyFullBackup(dir);
      if (!check.ok) throw new Error(`the new backup failed verification: ${check.problems.join("; ")}`);
      audit(db, "backup", null, "full_backup_created", { path: dir, kind: options.kind, files: files.length });
      return summarize(dir, manifest, true);
    } catch (err) {
      // An unfinished backup must not look like a usable one.
      removeTree(dir);
      throw err;
    }
  });
}

/** Checks a backup folder on its own terms: manifest, file hashes, database health, rows against files. */
export function verifyFullBackup(dir: string): BackupVerification {
  const problems: string[] = [];
  let manifest: BackupManifest | null = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as BackupManifest;
    if (manifest.format !== "receipt-app-backup" || !Array.isArray(manifest.files)) throw new Error("format");
  } catch {
    return { ok: false, problems: ["בתיקייה אין קובץ manifest.json תקין של גיבוי האפליקציה."], receipts: null, createdAt: null };
  }

  const byPath = new Map<string, string>();
  for (const f of manifest.files) {
    byPath.set(f.path, f.sha256);
    const abs = path.join(dir, f.path);
    if (!path.resolve(abs).startsWith(path.resolve(dir) + path.sep)) {
      problems.push(`נתיב לא תקין ב-manifest: ${f.path}`);
    } else if (!fs.existsSync(abs)) {
      problems.push(`הקובץ חסר: ${f.path}`);
    } else if (sha256File(abs) !== f.sha256) {
      problems.push(`הקובץ שונה מאז הגיבוי: ${f.path}`);
    }
  }

  let receipts: BackupVerification["receipts"] = null;
  if (byPath.has("app.db") && fs.existsSync(path.join(dir, "app.db"))) {
    let db: Database.Database | null = null;
    try {
      db = new Database(path.join(dir, "app.db"), { readonly: true, fileMustExist: true });
      const health = db.pragma("integrity_check", { simple: true });
      if (health !== "ok") problems.push(`מסד הנתונים בגיבוי פגום: ${String(health)}`);
      receipts = receiptFigures(db);
      const rows = db
        .prepare("SELECT number, pdf_path, pdf_sha256 FROM receipts UNION ALL SELECT NULL, pdf_path, pdf_sha256 FROM cancellations")
        .all() as { number: number | null; pdf_path: string; pdf_sha256: string }[];
      for (const r of rows) {
        if (byPath.get(r.pdf_path) !== r.pdf_sha256) {
          problems.push(`${r.number ? `קבלה ${r.number}` : "מסמך ביטול"}: הקובץ ${r.pdf_path} חסר בגיבוי או שונה מהמקור.`);
        }
      }
      for (const a of db.prepare("SELECT path FROM assets").pluck().all() as string[]) {
        if (!byPath.has(a)) problems.push(`הקובץ ${a} (לוגו או חתימה) חסר בגיבוי.`);
      }
    } catch (err) {
      problems.push(`אי אפשר לקרוא את מסד הנתונים בגיבוי: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      db?.close();
    }
  } else {
    problems.push("בגיבוי אין מסד נתונים (app.db).");
  }
  return { ok: problems.length === 0, problems, receipts, createdAt: manifest.createdAt };
}

function summarize(dir: string, manifest: BackupManifest, verified: boolean | null): BackupSummary {
  return {
    path: dir,
    name: path.basename(dir),
    createdAt: manifest.createdAt,
    kind: manifest.kind,
    receiptCount: manifest.receipts.count,
    highestNumber: manifest.receipts.highestNumber,
    fileCount: manifest.files.length,
    totalBytes: manifest.files.reduce((sum, f) => sum + f.size, 0),
    verified,
  };
}

/** Full backups found directly inside `parent`, newest first. Unreadable folders are skipped. */
export function listFullBackups(parent: string): BackupSummary[] {
  if (!fs.existsSync(parent)) return [];
  const result: BackupSummary[] = [];
  for (const name of fs.readdirSync(parent)) {
    if (!name.startsWith(BACKUP_PREFIX)) continue;
    const dir = path.join(parent, name);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")) as BackupManifest;
      if (manifest.format === "receipt-app-backup") result.push(summarize(dir, manifest, null));
    } catch {
      // not a finished backup
    }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Deletes a folder tree file by file (stored copies are read-only; rmSync skips Hebrew names on Windows). */
export function removeTree(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const file = path.join(e.parentPath, e.name);
    fs.chmodSync(file, 0o666);
    fs.unlinkSync(file);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Keeps the newest `keep` automatic backups in `parent` and removes older automatic ones. Only folders
 * whose manifest says "auto" are ever touched; manual backups are never removed.
 */
export function pruneAutoBackups(parent: string, keep = AUTO_BACKUPS_KEPT): string[] {
  const removed: string[] = [];
  const auto = listFullBackups(parent).filter((b) => b.kind === "auto");
  for (const old of auto.slice(keep)) {
    removeTree(old.path);
    removed.push(old.path);
  }
  return removed;
}

/** True if today's (local date) automatic backup already exists in `parent`. */
export function hasAutoBackupFor(parent: string, now = new Date()): boolean {
  const today = folderLabel(now, false).slice(0, 10);
  return listFullBackups(parent).some((b) => b.kind === "auto" && b.name.slice(BACKUP_PREFIX.length).startsWith(today));
}

/**
 * Replaces the data directory with a verified backup. The app must have closed the database first.
 * The current data directory is renamed to `<dataDir>-before-restore-<time>` (never deleted), the backup
 * is copied into a fresh `dataDir`, and the copy is verified against the manifest before returning.
 */
export function restoreFullBackup(backupDir: string, dataDir: string, now = new Date()): { previous: string | null } {
  const check = verifyFullBackup(backupDir);
  if (!check.ok) throw new DomainError("backup_invalid", `הגיבוי לא עבר בדיקה ולא שוחזר: ${check.problems.join(" ")}`, 400);
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, MANIFEST), "utf8")) as BackupManifest;

  let previous: string | null = null;
  if (fs.existsSync(dataDir)) {
    previous = `${dataDir}-before-restore-${folderLabel(now, true)}`;
    fs.renameSync(dataDir, previous);
    // An automatic backup lives inside the data directory, so it moved with it.
    const rel = path.relative(path.resolve(dataDir), path.resolve(backupDir));
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) backupDir = path.join(previous, rel);
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    for (const f of manifest.files) {
      const dest = path.join(dataDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(backupDir, f.path), dest, fs.constants.COPYFILE_EXCL);
      if (sha256File(dest) !== f.sha256) throw new Error(`restored ${f.path} does not match the backup`);
      if (f.path !== "app.db") fs.chmodSync(dest, 0o444);
    }
    // The previous directory's own automatic backups stay with it; demo markers are not carried over.
    return { previous };
  } catch (err) {
    // Put the original back exactly as it was.
    removeTree(dataDir);
    if (previous) fs.renameSync(previous, dataDir);
    throw err;
  }
}
