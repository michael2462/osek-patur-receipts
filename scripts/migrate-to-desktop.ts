/**
 * Moves the data of the browser-based setup (the project's data/ folder) into the desktop app's data
 * folder, without touching the source.
 *
 *   npm run desktop:migrate                    dry run: checks everything and reports, changes nothing
 *   npm run desktop:migrate -- --apply         performs the move
 *   --from=<data dir>   default: <project>/data
 *   --to=<data dir>     default: %APPDATA%\Receipt App\data (the installed app's data folder)
 *
 * The source is never opened or written: its files are hashed, copied, and hashed again (a difference
 * means something was writing to it, and the run stops). Everything else happens on the copy: the
 * schema is brought up to date, a full backup is made and verified, and that backup is restored into
 * the target the same way the app restores one. The target is refused if it already holds business
 * data (receipts, customers, hours or business details): records are never merged or overwritten. A
 * fresh, empty target (the app was started once) is kept aside under a new name, not deleted. Afterwards
 * the target is compared with the source: record counts, every receipt's PDF hash, and the numbering.
 * The verified backup stays next to the target as the record of the migration.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase, type DB } from "../server/db/connection.js";
import { lockDatabase } from "../server/db/init.js";
import { migrate } from "../server/db/migrate.js";
import { createFullBackup, removeTree, restoreFullBackup } from "../server/domain/full-backup.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const apply = process.argv.includes("--apply");
const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
const from = path.resolve(arg("from") ?? path.join(root, "data"));
const to = path.resolve(arg("to") ?? path.join(appData, "Receipt App", "data"));

const PENDING_DIRS = ["tmp/issuing", "tmp/cancelling", "tmp/importing"];

class Stop extends Error {}
const stop = (message: string): never => {
  throw new Stop(message);
};

const sha256File = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Relative path → sha256 of the database files, the archive and the assets. */
function hashTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of ["app.db", "app.db-wal", "app.db-shm"]) {
    if (fs.existsSync(path.join(dir, f))) out.set(f, sha256File(path.join(dir, f)));
  }
  for (const sub of ["archive", "assets"]) {
    const abs = path.join(dir, sub);
    if (!fs.existsSync(abs)) continue;
    for (const e of fs.readdirSync(abs, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const full = path.join(e.parentPath, e.name);
      out.set(path.relative(dir, full).split(path.sep).join("/"), sha256File(full));
    }
  }
  return out;
}

const sameTree = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const hasTable = (db: DB, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
const count = (db: DB, table: string) => (hasTable(db, table) ? (db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number) : 0);

interface Figures {
  receipts: number;
  customers: number;
  workEntries: number;
  cancellations: number;
  businessName: string;
  nextNumber: number | null;
  highestNumber: number | null;
  /** "number|pdf_path|sha256" per receipt (and per cancellation document), sorted. */
  documents: string[];
}

function figures(db: DB): Figures {
  const documents = (db.prepare("SELECT number, pdf_path, pdf_sha256 FROM receipts ORDER BY id").all() as { number: number; pdf_path: string; pdf_sha256: string }[]).map(
    (r) => `${r.number}|${r.pdf_path}|${r.pdf_sha256}`,
  );
  if (hasTable(db, "cancellations")) {
    for (const c of db.prepare("SELECT receipt_id, pdf_path, pdf_sha256 FROM cancellations ORDER BY receipt_id").all() as {
      receipt_id: number;
      pdf_path: string;
      pdf_sha256: string;
    }[]) {
      documents.push(`cancel:${c.receipt_id}|${c.pdf_path}|${c.pdf_sha256}`);
    }
  }
  return {
    receipts: count(db, "receipts"),
    customers: count(db, "customers"),
    workEntries: count(db, "work_entries"),
    cancellations: count(db, "cancellations"),
    businessName: hasTable(db, "settings") ? ((db.prepare("SELECT business_name FROM settings").pluck().get() as string | undefined) ?? "") : "",
    nextNumber: hasTable(db, "receipt_counters")
      ? ((db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number | undefined) ?? null)
      : null,
    highestNumber: db.prepare("SELECT MAX(number) FROM receipts").pluck().get() as number | null,
    documents: documents.sort(),
  };
}

/** Every document the database lists is present in `dir` with the recorded hash. */
function checkDocuments(dir: string, f: Figures): string[] {
  const problems: string[] = [];
  for (const d of f.documents) {
    const [, rel, sha] = d.split("|");
    const abs = path.join(dir, rel!);
    if (!fs.existsSync(abs)) problems.push(`missing: ${rel}`);
    else if (sha256File(abs) !== sha) problems.push(`changed: ${rel}`);
  }
  return problems;
}

function describe(f: Figures): string {
  return [
    `  receipts:        ${f.receipts} (highest number ${f.highestNumber ?? "—"}, next number ${f.nextNumber ?? "—"})`,
    `  cancellations:   ${f.cancellations}`,
    `  customers:       ${f.customers}`,
    `  hours entries:   ${f.workEntries}`,
    `  business name:   ${f.businessName ? "set" : "not set"}`,
    `  documents (PDF): ${f.documents.length}`,
  ].join("\n");
}

function label(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

async function main() {
  console.log(`Receipt App data migration (${apply ? "APPLY" : "dry run: nothing will be changed"})`);
  console.log(`  from: ${from}`);
  console.log(`  to:   ${to}\n`);

  const inside = (dir: string, parent: string) => {
    const rel = path.relative(parent, dir);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  if (inside(to, from) || inside(from, to)) {
    stop("The source and the target must be separate folders, neither inside the other.");
  }
  if (!fs.existsSync(path.join(from, "app.db"))) stop(`No database at ${path.join(from, "app.db")}. Nothing to migrate.`);
  if (fs.existsSync(path.join(from, "DEMO-DATA.txt"))) stop("The source is a demo data folder; demo data is never migrated.");
  for (const rel of PENDING_DIRS) {
    const dir = path.join(from, rel);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) {
      stop(`${rel} in the source is not empty: an issue was interrupted. Start the old app once (npm start) so it finishes, then retry.`);
    }
  }

  // 1. The source, as it is now.
  const before = hashTree(from);

  // 2. Work folder: next to the target when applying (the backup made there is kept), else temporary.
  const work = apply ? path.join(path.dirname(to), `migration-${label()}`) : fs.mkdtempSync(path.join(os.tmpdir(), "receipt-migration-"));
  if (apply) {
    fs.mkdirSync(path.dirname(work), { recursive: true });
    fs.mkdirSync(work); // new: fails rather than reuse a folder
  }
  const copy = path.join(work, "source-copy");
  let copyDb: DB | null = null;
  let restored = false;
  try {
    for (const rel of before.keys()) {
      const dest = path.join(copy, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(from, rel), dest, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(dest, 0o644);
    }
    if (!sameTree(before, hashTree(from))) stop("The source changed while it was being copied. Close the old app (npm start / npm run dev) and retry.");
    if (!sameTree(before, hashTree(copy))) stop("The copy does not match the source.");

    // 3. Check the copy, bring its schema up to date, and back it up.
    copyDb = openDatabase(path.join(copy, "app.db"));
    const integrity = copyDb.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") stop(`The source database fails SQLite's integrity check (${String(integrity)}). Restore it from a backup first.`);
    const source = figures(copyDb);
    const missing = checkDocuments(copy, source);
    if (missing.length) stop(`The source is inconsistent (${missing.length} documents): ${missing.slice(0, 5).join(", ")}. Open the old app's data-integrity page first.`);
    const applied = migrate(copyDb);
    console.log(`Source (verified copy${applied.length ? `, schema updated with migrations ${applied.join(", ")}` : ""}):\n${describe(source)}\n`);
    const backup = await createFullBackup(copyDb, copy, work, { kind: "manual", appVersion: "migration" });
    copyDb.close();
    copyDb = null;
    console.log(`Verified full backup of the source: ${backup.path}\n`);

    // 4. The target: never merged into.
    let previousEmpty = false;
    if (fs.existsSync(path.join(to, "app.db"))) {
      const inUse = () => stop("The target database is in use. Close Receipt App and retry.");
      let target: DB;
      try {
        target = openDatabase(path.join(to, "app.db"), { timeoutMs: 0 });
      } catch {
        return inUse();
      }
      try {
        try {
          lockDatabase(target, 0);
        } catch {
          inUse();
        }
        const t = figures(target);
        if (t.receipts || t.customers || t.workEntries || t.businessName) {
          stop(`The target already holds business data, and records are never merged:\n${describe(t)}\nMigrate into an empty data folder, or restore a backup from the app instead.`);
        }
      } finally {
        target.close();
      }
      previousEmpty = true;
    } else if (fs.existsSync(to) && fs.readdirSync(to).length > 0) {
      stop(`${to} exists and is not an app data folder. Choose another target.`);
    }

    if (!apply) {
      console.log(
        `Dry run complete; the temporary copy and backup were removed. With --apply, the same verified backup is made next to the target and restored into it${previousEmpty ? " (the target's current, empty data folder is kept aside under a new name)" : ""}, and the result is compared with the source. Run again with --apply while Receipt App is closed.`,
      );
      return;
    }

    // 5. Restore into the target, exactly as the app restores a backup.
    const { previous } = restoreFullBackup(backup.path, to);
    restored = true;
    if (previous) console.log(`The target's previous (empty) data folder was kept as: ${previous}`);

    // 6. Compare.
    const targetDb = openDatabase(path.join(to, "app.db"));
    let result: Figures;
    try {
      if (targetDb.pragma("integrity_check", { simple: true }) !== "ok") stop("The migrated database fails SQLite's integrity check.");
      result = figures(targetDb);
    } finally {
      targetDb.close();
    }
    const differences = (Object.keys(source) as (keyof Figures)[]).filter((k) => JSON.stringify(source[k]) !== JSON.stringify(result[k]));
    const documents = checkDocuments(to, result);
    if (differences.length || documents.length) {
      stop(`Verification failed: ${[...differences, ...documents].join(", ")}. The source is untouched; the backup is at ${backup.path}.`);
    }
    if (!sameTree(before, hashTree(from))) stop("The source changed during the migration. Check that the old app was closed.");
    console.log(`Migrated and verified:\n${describe(result)}\n`);
    console.log("  every receipt and cancellation PDF matches its recorded SHA-256");
    console.log("  numbering is unchanged; the source folder is byte-for-byte unchanged");
    console.log(`\nThe verified backup of the source stays at: ${backup.path}`);
  } finally {
    copyDb?.close();
    removeTree(copy);
    // Without a restore there is nothing to keep a record of.
    if (!restored) removeTree(work);
  }
}

main().catch((err) => {
  console.error(`\nStopped: ${err instanceof Stop ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  console.error("Nothing was changed in the source folder.");
  process.exit(1);
});
