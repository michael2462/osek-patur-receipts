/**
 * Isolated recovery demo:  npm run demo:recovery [-- --reset] [-- --setup-only]
 *
 * Builds four throwaway data directories under ../receipt-app-recovery-demo/, each with a fictional
 * business and fictional receipts (real PDFs, rendered by the local Chrome/Edge) deliberately left in
 * one inconsistent state, and serves each one in demo mode on its own port:
 *
 *   4501  unrecorded-file   the database is older than the archive: two receipt PDFs have no record,
 *                           and one number has neither record nor file
 *   4502  missing-pdf       a recorded receipt's original PDF is gone from the archive
 *   4503  newer-backup      data/backups/ holds a database with more receipts than the live one
 *   4504  acknowledged      the unrecorded-file case after the owner recorded the gap as unrestorable
 *
 * Isolation: every directory lives outside the project's data/ and outside the regular demo directory,
 * carries the DEMO marker, and is served with APP_MODE=demo, which refuses the real data directory.
 * Each directory keeps the pieces that were "lost" under _simulation/, a folder the app never reads,
 * so the restore procedure can be exercised by hand (see _simulation/README.txt).
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AppConfig } from "../server/config.js";
import { initDatabase } from "../server/db/init.js";
import { openDatabase, type DB } from "../server/db/connection.js";
import { LocalFileStore } from "../server/storage/file-store.js";
import { ChromePdfRenderer, findBrowserExecutable, type PdfRenderer } from "../server/pdf/renderer.js";
import { DEMO_MARKER, demoDataDirProblem, markDemoDataDir, seedDemoData } from "../server/demo.js";
import { listCustomers } from "../server/domain/customers.js";
import { issueReceipt } from "../server/domain/receipts.js";
import { IntegrityMonitor } from "../server/domain/issue-recovery.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(projectRoot, "..", "receipt-app-recovery-demo");
/** Inside each scenario directory, outside archive/ and backups/: the app never looks here. */
const SIM = "_simulation";

const args = new Set(process.argv.slice(2));
const reset = args.has("--reset");
const setupOnly = args.has("--setup-only");

interface Scenario {
  dir: string;
  port: number;
  summary: string;
  build: (ctx: Ctx) => Promise<void>;
}

interface Ctx {
  config: AppConfig;
  db: DB;
  files: LocalFileStore;
  /** Issues one fictional receipt and returns its number and archive path. */
  issue: () => Promise<{ number: number; path: string }>;
  simDir: string;
}

// Fictional payments: dates in the past, round amounts, synthetic references.
const PAYMENTS = [
  { paymentDate: "2026-06-15", amountAgorot: 180_000, paymentReference: "5001", description: "שירותי הדגמה, יוני" },
  { paymentDate: "2026-07-12", amountAgorot: 240_000, paymentReference: "5002", description: "שירותי הדגמה, יולי" },
  { paymentDate: "2026-08-09", amountAgorot: 120_000, paymentReference: "5003", description: "שירותי הדגמה, אוגוסט" },
  { paymentDate: "2026-09-14", amountAgorot: 360_000, paymentReference: "5004", description: "שירותי הדגמה, ספטמבר" },
  { paymentDate: "2026-10-05", amountAgorot: 150_000, paymentReference: "5005", description: "שירותי הדגמה, אוקטובר" },
  { paymentDate: "2026-10-12", amountAgorot: 90_000, paymentReference: "5006", description: "שירותי הדגמה, השלמה" },
];

const SCENARIOS: Scenario[] = [
  {
    dir: "unrecorded-file",
    port: 4501,
    summary: "database older than the archive: PDFs 800007 and 800009 have no record; 800008 has neither",
    build: async (ctx) => {
      await ctx.issue();
      await ctx.issue();
      const older = snapshot(ctx, "app-after-2-receipts.db");
      await ctx.issue(); // 800007
      const lost = await ctx.issue(); // 800008
      await ctx.issue(); // 800009
      ctx.db.close();
      replaceDatabase(ctx.config, older);
      moveAside(ctx, lost.path, "lost-with-its-record_800008.pdf");
      writeReadme(ctx, [
        "The live app.db is the snapshot taken after two receipts; three more were issued afterwards.",
        "Receipt 800008's PDF was then removed as well, so that number has neither a record nor a file.",
        "",
        "To make the data consistent again (the restore the app recommends):",
        "  1. stop the server for this scenario",
        "  2. copy _simulation/app-after-5-receipts.db over app.db (delete app.db-wal / app.db-shm first)",
        "  3. copy _simulation/lost-with-its-record_800008.pdf back to its archive path (see below)",
        "  4. start the server again",
        `Original archive path of the removed file: ${lost.path}`,
      ]);
    },
  },
  {
    dir: "missing-pdf",
    port: 4502,
    summary: "a recorded receipt's original PDF (800006) is missing from the archive",
    build: async (ctx) => {
      await ctx.issue();
      const gone = await ctx.issue(); // 800006
      await ctx.issue();
      await ctx.issue();
      ctx.db.close();
      moveAside(ctx, gone.path, "original_800006.pdf");
      writeReadme(ctx, [
        "Receipt 800006 is recorded in app.db, but its PDF was moved out of archive/.",
        "",
        "To make the data consistent again, copy _simulation/original_800006.pdf back to",
        `  ${gone.path}`,
        "and press 'בדיקה מחדש' on the integrity page: a restored original clears its entry without a restart.",
        "Only the true original is accepted (the app compares its SHA-256 with the one recorded at issue).",
      ]);
    },
  },
  {
    dir: "newer-backup",
    port: 4503,
    summary: "data/backups/ holds a database with 5 receipts while the live database knows 2",
    build: async (ctx) => {
      await ctx.issue();
      await ctx.issue();
      const older = snapshot(ctx, "app-after-2-receipts.db");
      await ctx.issue();
      await ctx.issue();
      await ctx.issue();
      // The automatic daily backup the app would have taken yesterday, with all five receipts.
      fs.mkdirSync(ctx.config.backupsDir, { recursive: true });
      ctx.db.prepare("VACUUM INTO ?").run(path.join(ctx.config.backupsDir, "app-2026-10-17.db"));
      ctx.db.close();
      replaceDatabase(ctx.config, older);
      writeReadme(ctx, [
        "The live app.db is the snapshot taken after two receipts. backups/app-2026-10-17.db holds all five.",
        "The app refuses to record this gap as unrestorable while that backup exists: it is the file to restore.",
        "",
        "To make the data consistent again: stop the server, copy backups/app-2026-10-17.db over app.db",
        "(delete app.db-wal / app.db-shm first) and start the server again.",
      ]);
    },
  },
  {
    dir: "acknowledged",
    port: 4504,
    summary: "the unrecorded-file case after the gap was recorded as unrestorable; issuing resumed at 800010",
    build: async (ctx) => {
      await ctx.issue();
      await ctx.issue();
      const older = snapshot(ctx, "app-after-2-receipts.db");
      await ctx.issue();
      const lost = await ctx.issue();
      await ctx.issue();
      ctx.db.close();
      replaceDatabase(ctx.config, older);
      moveAside(ctx, lost.path, "lost-with-its-record_800008.pdf");

      // What the owner did on the integrity page, last resort, after reviewing the gap.
      const db = openDatabase(ctx.config.dbPath);
      const monitor = IntegrityMonitor.start(db, ctx.files, ctx.config.backupsDir);
      const before = monitor.current();
      monitor.acknowledge({
        reason:
          "הדגמה (נתונים פיקטיביים): הדיסק הוחלף והגיבוי האחרון של מסד הנתונים היה ישן. הקבלות 800007 ו־800009 נמסרו ללקוחות במייל; 800008 לא נמצאה. נבדק עם רואה החשבון.",
        unrecorded: before.unrecorded.map((u) => u.path),
        missingNumbers: before.missingNumbers,
        originals: [],
      });
      // Issuing works again, at the number after the highest file.
      const result = await issueReceipt({ db, files: ctx.files, pdf: renderer }, receiptBody(db, 5));
      db.close();
      writeReadme(ctx, [
        "Same starting point as unrecorded-file, then the owner recorded the gap as unrestorable (last resort).",
        `Receipt ${result.receipt.number} was issued afterwards. The acknowledgement is append-only and audited.`,
        "The two unrecorded PDFs are still in archive/, still without records, still outside the totals.",
      ]);
    },
  },
];

// ---------------------------------------------------------------------------------------------

let renderer: PdfRenderer;

function receiptBody(db: DB, index: number) {
  const customers = listCustomers(db);
  const customer = customers[index % customers.length]!;
  const p = PAYMENTS[index % PAYMENTS.length]!;
  return {
    issueToken: crypto.randomUUID(),
    customerId: customer.id,
    paymentDate: p.paymentDate,
    amountAgorot: p.amountAgorot,
    paymentMethod: "bank_transfer",
    bankCode: "12",
    branch: "0345",
    accountNumber: "0067890123",
    paymentReference: p.paymentReference,
    description: p.description,
    internalNote: null,
  };
}

function scenarioDir(s: Scenario): string {
  return path.join(ROOT, s.dir);
}

/** Refuses anything that could touch real data or the regular demo, whatever the environment says. */
function assertIsolated(config: AppConfig): void {
  const real = path.resolve(projectRoot, "data");
  if (!config.dataDir.startsWith(ROOT + path.sep)) throw new Error(`refusing to use ${config.dataDir}: not under ${ROOT}`);
  if (real.startsWith(ROOT) || ROOT.startsWith(real)) throw new Error("the recovery demo root overlaps the real data directory");
  const problem = demoDataDirProblem(config.dataDir, config.defaultDataDir);
  if (problem) throw new Error(problem);
}

function envFor(s: Scenario): NodeJS.ProcessEnv {
  return { NODE_ENV: "production", APP_MODE: "demo", DATA_DIR: scenarioDir(s), PORT: String(s.port) };
}

async function prepare(s: Scenario): Promise<Ctx> {
  const config = loadConfig({ ...process.env, ...envFor(s) });
  assertIsolated(config);
  markDemoDataDir(config.dataDir);
  const simDir = path.join(config.dataDir, SIM);
  fs.mkdirSync(simDir, { recursive: true });
  const { db } = initDatabase(config);
  const files = new LocalFileStore(config.dataDir);
  seedDemoData(db, files);
  let issued = 0;
  const issue = async () => {
    const r = await issueReceipt({ db, files, pdf: renderer }, receiptBody(db, issued++));
    const pdfPath = db.prepare("SELECT pdf_path FROM receipts WHERE id = ?").pluck().get(r.receipt.id) as string;
    return { number: r.receipt.number, path: pdfPath };
  };
  return { config, db, files, issue, simDir };
}

/** A consistent copy of the live database, kept under _simulation/. Returns its path. */
function snapshot(ctx: Ctx, name: string): string {
  const target = path.join(ctx.simDir, name);
  ctx.db.prepare("VACUUM INTO ?").run(target);
  return target;
}

/** "Restores" an older database over the live one, the way a bad restore does. The DB must be closed. */
function replaceDatabase(config: AppConfig, older: string): void {
  // Keep the complete database too, so the recommended restore can be exercised by hand.
  fs.copyFileSync(config.dbPath, path.join(path.dirname(older), "app-after-5-receipts.db"));
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(config.dbPath + suffix, { force: true });
  fs.copyFileSync(older, config.dbPath);
}

/** Moves an archive file out of the archive into _simulation/ (stored files are read-only on disk). */
function moveAside(ctx: Ctx, relPath: string, name: string): void {
  const abs = path.join(ctx.config.dataDir, relPath);
  fs.chmodSync(abs, 0o666);
  fs.renameSync(abs, path.join(ctx.simDir, name));
}

function writeReadme(ctx: Ctx, lines: string[]): void {
  fs.writeFileSync(
    path.join(ctx.simDir, "README.txt"),
    [
      "RECOVERY DEMO: fictional data (APP_MODE=demo). Nothing here is a real receipt.",
      "This folder is never read by the app; it keeps the pieces that were deliberately 'lost'.",
      "",
      ...lines,
      "",
    ].join("\n"),
  );
}

/** Deletes a scenario directory (stored files are read-only; Node's rmSync skips Hebrew names on Windows). */
function removeDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  if (!fs.existsSync(path.join(dir, DEMO_MARKER))) throw new Error(`refusing to delete ${dir}: no ${DEMO_MARKER}`);
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const file = path.join(f.parentPath, f.name);
    fs.chmodSync(file, 0o666);
    fs.unlinkSync(file);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

async function setup(): Promise<void> {
  renderer = new ChromePdfRenderer(findBrowserExecutable(loadConfig().chromePath));
  try {
    for (const s of SCENARIOS) {
      const dir = scenarioDir(s);
      if (reset) removeDir(dir);
      if (fs.existsSync(path.join(dir, "app.db"))) {
        console.log(`[${s.dir}] already set up (pass --reset to rebuild)`);
        continue;
      }
      console.log(`[${s.dir}] building: ${s.summary}`);
      const ctx = await prepare(s);
      await s.build(ctx);
      console.log(`[${s.dir}] ready in ${dir}`);
    }
  } finally {
    await renderer.close();
  }
}

function serve(): void {
  const children: ChildProcess[] = [];
  const tsxCli = path.join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
  for (const s of SCENARIOS) {
    const child = spawn(process.execPath, [tsxCli, "server/index.ts"], {
      cwd: projectRoot,
      env: { ...process.env, ...envFor(s) },
      stdio: "inherit",
    });
    children.push(child);
  }
  const stop = () => {
    for (const c of children) c.kill();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log("\nRecovery demo (fictional data), Ctrl+C stops all four:");
  for (const s of SCENARIOS) console.log(`  http://127.0.0.1:${s.port}/integrity   ${s.dir}: ${s.summary}`);
}

await setup();
if (!setupOnly) serve();
