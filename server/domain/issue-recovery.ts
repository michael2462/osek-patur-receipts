/**
 * Keeps "a receipt-shaped file in archive/ means a committed receipt" true, checks it at startup, and
 * blocks issuing while the data directory is inconsistent (RECOVERY.md).
 *
 * The issue flow writes the PDF to tmp/issuing/<token>.pdf inside the transaction and moves it into
 * archive/ only after the commit. So:
 *
 * - A file in tmp/issuing/ with no committed row is an issue that never happened (a crash before
 *   commit). It moves to quarantine/ with a NOT-ISSUED_ prefix: kept for inspection, never served.
 * - A file in tmp/issuing/ whose row did commit (a crash between commit and the move) is moved into
 *   the archive, after checking it against the hash the row recorded.
 * - A receipt file in archive/ with no row can only mean the database is older than the archive
 *   (restored from an older backup, or copied without the archive): historical receipt records are
 *   missing. The file is never moved or deleted: it may already be with a customer. Issuing is
 *   blocked, whatever the file's number, until the matching database is restored or the owner
 *   acknowledges the exact set of missing records (IntegrityMonitor.acknowledge). The counter is
 *   never moved past such a file on its own.
 * - A database file in backups/ with more receipts than the live database is the same situation seen
 *   from the other side, and names the file to restore. Issuing is blocked and acknowledging is
 *   refused while one exists.
 * - Every committed receipt's original must exist and match its recorded hash. Problems block issuing
 *   and the receipt's download; nothing is ever re-rendered (I11).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type {
  Acknowledged,
  AcknowledgeInput,
  IntegrityAcknowledgement,
  IntegrityReport,
  NewerBackup,
  OriginalProblem,
  UnrecordedFile,
} from "../../shared/api-types.js";
import { audit } from "./audit.js";
import { DomainError } from "./errors.js";

export const PENDING_DIR = "tmp/issuing";
export const pendingPath = (token: string) => `${PENDING_DIR}/${token}.pdf`;
/** Cancellation documents wait here between the commit of their row and the move into the archive (Step 8). */
export const CANCEL_PENDING_DIR = "tmp/cancelling";
export const cancelPendingPath = (token: string) => `${CANCEL_PENDING_DIR}/${token}.pdf`;
/** A historical receipt's original PDF waits here, named by its sha256, until its row commits (Step 10). */
export const IMPORT_PENDING_DIR = "tmp/importing";
export const importPendingPath = (sha: string) => `${IMPORT_PENDING_DIR}/${sha}.pdf`;

const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** "archive/2026/10/800005_name.pdf" → 800005; null for anything that isn't a receipt file (desktop.ini…). */
export function receiptNumberFromPath(rel: string): number | null {
  const m = /^archive\/\d{4}\/\d{2}\/(\d+)_[^/]*\.pdf$/i.exec(rel);
  return m ? Number(m[1]) : null;
}

/** Receipt files in the archive that no receipt or cancellation in the database refers to. */
export function unrecordedArchiveFiles(db: DB, files: FileStore): { path: string; number: number }[] {
  const referenced = new Set(
    db.prepare("SELECT pdf_path FROM receipts UNION ALL SELECT pdf_path FROM cancellations").pluck().all() as string[],
  );
  const result: { path: string; number: number }[] = [];
  for (const rel of files.list("archive")) {
    if (referenced.has(rel)) continue;
    const number = receiptNumberFromPath(rel);
    if (number !== null) result.push({ path: rel, number });
  }
  return result;
}

/**
 * Moves a committed receipt's file from tmp/issuing/ into the archive if it is still waiting there and
 * matches the recorded hash. Returns true if it moved it. With `pending` given (a cancellation
 * document waiting in tmp/cancelling/), that file is the one moved.
 */
export function finalizePending(
  files: FileStore,
  row: { issue_token?: string | null; pdf_path: string; pdf_sha256: string },
  pending: string | null = row.issue_token ? pendingPath(row.issue_token) : importPendingPath(row.pdf_sha256),
): boolean {
  if (!pending || files.exists(row.pdf_path)) return false;
  if (!files.exists(pending) || sha256(files.read(pending)) !== row.pdf_sha256) return false;
  files.moveExclusive(pending, row.pdf_path);
  files.ensureReadOnly(row.pdf_path);
  return true;
}

/** What the startup pass found. The monitor keeps it and re-evaluates the live parts on demand. */
export interface StartupReport {
  checkedAt: string;
  receiptsChecked: number;
  quarantined: string[];
  recovered: string[];
  /** Every committed original (or cancellation document) that was missing or changed at startup (re-checked later; see IntegrityMonitor). */
  problems: { receiptId: number; number: number; path: string; problem: "missing" | "hash_mismatch"; document: "original" | "cancellation" }[];
}

export function recoverAndVerifyArchive(db: DB, files: FileStore, now = new Date()): StartupReport {
  const quarantined: string[] = [];
  const recovered: string[] = [];
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const byToken = db.prepare("SELECT id, issue_token, pdf_path, pdf_sha256 FROM receipts WHERE issue_token = ?");

  for (const rel of files.list(PENDING_DIR)) {
    const token = rel.slice(PENDING_DIR.length + 1).replace(/\.pdf$/i, "");
    const row = byToken.get(token) as { id: number; issue_token: string; pdf_path: string; pdf_sha256: string } | undefined;
    if (row) {
      if (finalizePending(files, row)) {
        recovered.push(row.pdf_path);
        audit(db, "receipt", row.id, "pending_file_finalized", { from: rel, to: row.pdf_path });
      } else if (files.exists(row.pdf_path) && sha256(files.read(rel)) === row.pdf_sha256) {
        files.removeUncommitted(rel); // an identical copy of a file already in place
      }
      // Otherwise it stays where it is; the check below reports the receipt's original.
      continue;
    }
    const dest = `quarantine/NOT-ISSUED_${stamp}_${rel.slice(PENDING_DIR.length + 1)}`;
    files.moveExclusive(rel, dest);
    quarantined.push(dest);
    audit(db, "archive", null, "orphan_quarantined", { from: rel, to: dest });
  }

  // The same for cancellation documents (Step 8): a committed cancellation whose document is still
  // pending is finished; a pending document with no row is a cancellation that never happened.
  const byCancelToken = db.prepare("SELECT receipt_id, pdf_path, pdf_sha256 FROM cancellations WHERE cancel_token = ?");
  for (const rel of files.list(CANCEL_PENDING_DIR)) {
    const token = rel.slice(CANCEL_PENDING_DIR.length + 1).replace(/\.pdf$/i, "");
    const row = byCancelToken.get(token) as { receipt_id: number; pdf_path: string; pdf_sha256: string } | undefined;
    if (row) {
      if (finalizePending(files, row, rel)) {
        recovered.push(row.pdf_path);
        audit(db, "receipt", row.receipt_id, "pending_cancellation_finalized", { from: rel, to: row.pdf_path });
      } else if (files.exists(row.pdf_path) && sha256(files.read(rel)) === row.pdf_sha256) {
        files.removeUncommitted(rel);
      }
      continue;
    }
    const dest = `quarantine/NOT-CANCELLED_${stamp}_${rel.slice(CANCEL_PENDING_DIR.length + 1)}`;
    files.moveExclusive(rel, dest);
    quarantined.push(dest);
    audit(db, "archive", null, "orphan_quarantined", { from: rel, to: dest });
  }

  // Historical receipts (Step 10): a pending original whose row committed is moved into the archive;
  // one with no row is an import that never happened.
  const byImportSha = db.prepare("SELECT id, issue_token, pdf_path, pdf_sha256 FROM receipts WHERE issue_token IS NULL AND pdf_sha256 = ?");
  for (const rel of files.list(IMPORT_PENDING_DIR)) {
    const sha = rel.slice(IMPORT_PENDING_DIR.length + 1).replace(/\.pdf$/i, "");
    const row = byImportSha.get(sha) as { id: number; issue_token: null; pdf_path: string; pdf_sha256: string } | undefined;
    if (row) {
      if (finalizePending(files, row, rel)) {
        recovered.push(row.pdf_path);
        audit(db, "receipt", row.id, "pending_import_finalized", { from: rel, to: row.pdf_path });
      } else if (files.exists(row.pdf_path) && sha256(files.read(rel)) === row.pdf_sha256) {
        files.removeUncommitted(rel);
      }
      continue;
    }
    const dest = `quarantine/NOT-IMPORTED_${stamp}_${rel.slice(IMPORT_PENDING_DIR.length + 1)}`;
    files.moveExclusive(rel, dest);
    quarantined.push(dest);
    audit(db, "archive", null, "orphan_quarantined", { from: rel, to: dest });
  }

  const problems: StartupReport["problems"] = [];
  const rows = db.prepare("SELECT id, number, pdf_path, pdf_sha256 FROM receipts ORDER BY id").all() as {
    id: number;
    number: number;
    pdf_path: string;
    pdf_sha256: string;
  }[];
  for (const r of rows) {
    const problem = checkOriginal(files, r);
    if (problem) {
      problems.push({ receiptId: r.id, number: r.number, path: r.pdf_path, problem, document: "original" });
      continue;
    }
    files.ensureReadOnly(r.pdf_path);
  }
  const cancellations = db
    .prepare("SELECT c.receipt_id, r.number, c.pdf_path, c.pdf_sha256 FROM cancellations c JOIN receipts r ON r.id = c.receipt_id ORDER BY c.id")
    .all() as { receipt_id: number; number: number; pdf_path: string; pdf_sha256: string }[];
  for (const c of cancellations) {
    const problem = checkOriginal(files, c);
    if (problem) {
      problems.push({ receiptId: c.receipt_id, number: c.number, path: c.pdf_path, problem, document: "cancellation" });
      continue;
    }
    files.ensureReadOnly(c.pdf_path);
  }

  return { checkedAt: now.toISOString(), receiptsChecked: rows.length, quarantined, recovered, problems };
}

function checkOriginal(files: FileStore, r: { pdf_path: string; pdf_sha256: string }): OriginalProblem["problem"] | null {
  if (!files.exists(r.pdf_path)) return "missing";
  return sha256(files.read(r.pdf_path)) === r.pdf_sha256 ? null : "hash_mismatch";
}

// ---------------------------------------------------------------------------------------------
// The live state: what the startup pass found, re-evaluated against the database and the files now
// ---------------------------------------------------------------------------------------------

const numberList = (numbers: number[]) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted.length > 6 ? `${sorted.slice(0, 5).join(", ")} ועוד ${sorted.length - 5}` : sorted.join(", ");
};

/** "מספר 800006" or "מספרים 800006, 800007". */
const numbersPhrase = (numbers: number[]) => (numbers.length === 1 ? `מספר ${numbers[0]}` : `מספרים ${numberList(numbers)}`);

interface BackupFigures {
  receiptCount: number;
  highestNumber: number | null;
  nextNumber: number;
}

interface AckRow {
  kind: string;
  number: number;
  receipt_id: number | null;
  path: string | null;
  sha256: string | null;
  acknowledged_at: string;
  reason: string;
}

export class IntegrityMonitor {
  /** Backup figures by file name, reused while the file's size and mtime are unchanged. */
  private readonly backupCache = new Map<string, { size: number; mtimeMs: number; figures: BackupFigures | null }>();

  private constructor(
    private readonly db: DB,
    private readonly files: FileStore,
    private readonly backupsDir: string | undefined,
    private readonly startup: StartupReport,
  ) {}

  /** Runs the startup pass (settles tmp/issuing/, verifies every original) and watches from there. */
  static start(db: DB, files: FileStore, backupsDir?: string, now = new Date()): IntegrityMonitor {
    return new IntegrityMonitor(db, files, backupsDir, recoverAndVerifyArchive(db, files, now));
  }

  /** For callers without an app (scripts, tests): the live checks only, no startup pass. */
  static withoutStartupPass(db: DB, files: FileStore, backupsDir?: string): IntegrityMonitor {
    const checkedAt = new Date().toISOString();
    return new IntegrityMonitor(db, files, backupsDir, { checkedAt, receiptsChecked: 0, quarantined: [], recovered: [], problems: [] });
  }

  current(): IntegrityReport {
    const acks = this.db
      .prepare(
        `SELECT i.kind, i.number, i.receipt_id, i.path, i.sha256, a.acknowledged_at, a.reason
         FROM integrity_acknowledged_items i JOIN integrity_acknowledgements a ON a.id = i.acknowledgement_id`,
      )
      .all() as AckRow[];
    const acknowledged = (match: (r: AckRow) => boolean): Acknowledged | null => {
      const row = acks.filter(match).at(-1);
      return row ? { at: row.acknowledged_at, reason: row.reason } : null;
    };

    const unrecorded: UnrecordedFile[] = unrecordedArchiveFiles(this.db, this.files)
      .sort((a, b) => a.number - b.number || a.path.localeCompare(b.path))
      .map((u) => {
        const hash = sha256(this.files.read(u.path));
        return { ...u, sha256: hash, acknowledged: acknowledged((r) => r.kind === "unrecorded_file" && r.path === u.path && r.sha256 === hash) };
      });

    // Problems the startup pass found, as they stand now: a restored file clears its entry.
    const problems: OriginalProblem[] = [];
    for (const p of this.startup.problems) {
      const row = this.db
        .prepare(p.document === "cancellation" ? "SELECT pdf_path, pdf_sha256 FROM cancellations WHERE receipt_id = ?" : "SELECT pdf_path, pdf_sha256 FROM receipts WHERE id = ?")
        .get(p.receiptId) as { pdf_path: string; pdf_sha256: string } | undefined;
      if (!row) continue;
      const problem = checkOriginal(this.files, row);
      if (!problem) continue;
      const kind = problem === "missing" ? "missing_original" : "changed_original";
      const currentHash = problem === "hash_mismatch" ? sha256(this.files.read(row.pdf_path)) : null;
      problems.push({
        receiptId: p.receiptId,
        number: p.number,
        path: row.pdf_path,
        problem,
        document: p.document,
        acknowledged: acknowledged(
          (r) => r.kind === kind && r.receipt_id === p.receiptId && r.path === row.pdf_path && (kind === "missing_original" || r.sha256 === currentHash),
        ),
      });
    }

    const live = this.liveFigures();
    const pendingUnrecorded = unrecorded.filter((u) => !u.acknowledged);
    const highestPending = pendingUnrecorded.length ? Math.max(...pendingUnrecorded.map((u) => u.number)) : null;
    const missingNumbers: number[] = [];
    if (highestPending !== null) {
      const present = new Set(unrecorded.map((u) => u.number));
      for (let n = live.nextNumber; n <= highestPending; n++) if (!present.has(n)) missingNumbers.push(n);
    }

    const newerBackups = this.newerBackups(live);
    const pendingProblems = problems.filter((p) => !p.acknowledged);

    const blockReasons: string[] = [];
    if (newerBackups.length) {
      const b = newerBackups[0]!;
      blockReasons.push(
        `בתיקיית הגיבויים נמצא גיבוי של מסד הנתונים שמכיל יותר קבלות מהמסד הנוכחי (${b.file}: ${b.receiptCount} קבלות, עד מספר ${b.highestNumber ?? "—"}; ` +
          `במסד הנוכחי ${live.receiptCount} קבלות, עד מספר ${live.highestNumber ?? "—"}). מסד הנתונים הנוכחי ישן, ורשומות של קבלות שהופקו חסרות בו. יש לשחזר את הגיבוי הזה.`,
      );
    }
    if (pendingUnrecorded.length) {
      blockReasons.push(
        `בארכיון נמצאו ${pendingUnrecorded.length === 1 ? "קובץ קבלה אחד" : `${pendingUnrecorded.length} קובצי קבלות`} שאין להם רשומה במסד הנתונים (${numbersPhrase(pendingUnrecorded.map((u) => u.number))}). ` +
          `כנראה שמסד הנתונים שוחזר מגיבוי ישן יותר מהארכיון, ורשומות של קבלות שהופקו חסרות בו. הקבצים לא הוזזו ולא שונו.`,
      );
    }
    if (missingNumbers.length) {
      blockReasons.push(
        missingNumbers.length === 1
          ? `למספר ${missingNumbers[0]} אין רשומה במסד הנתונים ואין קובץ בארכיון: גם הרשומה וגם קובץ המקור של הקבלה הזאת חסרים.`
          : `למספרים ${numberList(missingNumbers)} אין רשומה במסד הנתונים ואין קובץ בארכיון: גם הרשומות וגם קובצי המקור של הקבלות האלה חסרים.`,
      );
    }
    const originalProblems = pendingProblems.filter((p) => p.document !== "cancellation");
    const cancellationProblems = pendingProblems.filter((p) => p.document === "cancellation");
    if (originalProblems.length) {
      blockReasons.push(
        `קובץ המקור של ${originalProblems.length === 1 ? "קבלה אחת" : `${originalProblems.length} קבלות`} חסר או שונה מהקובץ שנשמר בהפקה (${numbersPhrase(originalProblems.map((p) => p.number))}). ההורדה שלהן חסומה.`,
      );
    }
    if (cancellationProblems.length) {
      blockReasons.push(
        `מסמך הביטול של ${cancellationProblems.length === 1 ? "קבלה אחת" : `${cancellationProblems.length} קבלות`} חסר או שונה מהקובץ שנשמר בביטול (${numbersPhrase(cancellationProblems.map((p) => p.number))}). ההורדה שלו חסומה; הקבלה המקורית עצמה לא נפגעה.`,
      );
    }

    return {
      checkedAt: this.startup.checkedAt,
      receiptsChecked: this.startup.receiptsChecked,
      quarantined: this.startup.quarantined,
      recovered: this.startup.recovered,
      unrecorded,
      missingNumbers,
      problems,
      newerBackups,
      live,
      acknowledgements: this.acknowledgements(),
      blocked: blockReasons.length > 0,
      blockReasons,
    };
  }

  /** Refuses to issue a receipt (or move the counter) while the data directory is inconsistent. */
  assertIssuable(): IntegrityReport {
    const report = this.current();
    if (report.blocked) {
      throw new DomainError(
        "data_inconsistent",
        `הפקת קבלות חסומה כי הנתונים אינם עקביים. ${report.blockReasons.join(" ")} לא הופקה קבלה ולא נצרך מספר. ` +
          `יש לשחזר את הנתונים לפי ההנחיות בעמוד „שלמות הנתונים”.`,
        409,
      );
    }
    return report;
  }

  /**
   * Records that the owner has seen exactly these problems and that the matching data cannot be
   * restored, then moves the counter past every number that has a file, so no number is used twice.
   * Refused while a newer backup exists (restoring it is the fix) and when the state differs from what
   * the owner saw. Never touches a file.
   */
  acknowledge(body: unknown, now = new Date()): IntegrityReport {
    const input = parseAcknowledgeInput(body);
    const report = this.current();
    if (report.newerBackups.length) {
      throw new DomainError(
        "newer_backup_exists",
        `אי אפשר לאשר את הפער כל עוד קיים גיבוי עדכני יותר של מסד הנתונים (${report.newerBackups.map((b) => b.file).join(", ")}). יש לשחזר אותו.`,
        409,
      );
    }
    const pendingUnrecorded = report.unrecorded.filter((u) => !u.acknowledged);
    const pendingProblems = report.problems.filter((p) => !p.acknowledged);
    const sameSet = (a: (string | number)[], b: (string | number)[]) =>
      a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);
    if (
      !sameSet(input.unrecorded, pendingUnrecorded.map((u) => u.path)) ||
      !sameSet(input.missingNumbers, report.missingNumbers) ||
      !sameSet(input.originals, pendingProblems.map((p) => p.receiptId))
    ) {
      throw new DomainError("state_changed", "מצב הנתונים השתנה מאז שהעמוד נטען. יש לרענן את העמוד ולבדוק שוב לפני האישור.", 409);
    }
    if (!pendingUnrecorded.length && !pendingProblems.length && !report.missingNumbers.length) {
      throw new DomainError("nothing_to_acknowledge", "אין פער לאישור: הנתונים עקביים.", 409);
    }

    const batch = crypto.randomUUID();
    const at = now.toISOString();
    this.db
      .transaction(() => {
        const current = this.db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number;
        const highestWithFile = Math.max(0, ...pendingUnrecorded.map((u) => u.number), ...report.missingNumbers);
        const target = highestWithFile + 1;
        const moves = target > current;

        const ackId = Number(
          this.db
            .prepare(
              `INSERT INTO integrity_acknowledgements (batch, acknowledged_at, reason, counter_from, counter_to)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(batch, at, input.reason, moves ? current : null, moves ? target : null).lastInsertRowid,
        );
        const item = this.db.prepare(
          `INSERT INTO integrity_acknowledged_items (acknowledgement_id, kind, number, receipt_id, path, sha256)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const u of pendingUnrecorded) item.run(ackId, "unrecorded_file", u.number, null, u.path, u.sha256);
        for (const n of report.missingNumbers) item.run(ackId, "missing_number", n, null, null, null);
        for (const p of pendingProblems) {
          const kind = p.problem === "missing" ? "missing_original" : "changed_original";
          const hash = p.problem === "hash_mismatch" ? sha256(this.files.read(p.path)) : null;
          item.run(ackId, kind, p.number, p.receiptId, p.path, hash);
        }

        if (moves) {
          this.db.prepare("UPDATE receipt_counters SET next_number = ? WHERE series = 'main'").run(target);
          audit(this.db, "receipt_counter", null, "counter_changed", { from: current, to: target, reason: "integrity_acknowledged", batch });
        }
        audit(this.db, "archive", null, "integrity_acknowledged", {
          batch,
          reason: input.reason,
          unrecordedFiles: pendingUnrecorded.map((u) => u.path),
          missingNumbers: report.missingNumbers,
          originals: pendingProblems.map((p) => ({ receiptId: p.receiptId, number: p.number, problem: p.problem })),
          counterFrom: moves ? current : null,
          counterTo: moves ? target : null,
        });
      })
      .immediate();

    return this.current();
  }

  private liveFigures(): BackupFigures {
    return {
      receiptCount: this.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number,
      highestNumber: this.db.prepare("SELECT MAX(number) FROM receipts WHERE series = 'main'").pluck().get() as number | null,
      nextNumber: this.db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number,
    };
  }

  private acknowledgements(): IntegrityAcknowledgement[] {
    const rows = this.db
      .prepare(
        `SELECT a.batch, a.acknowledged_at, a.reason, a.counter_from, a.counter_to,
                SUM(i.kind = 'unrecorded_file') AS unrecorded_files,
                SUM(i.kind IN ('missing_original', 'changed_original')) AS originals,
                json_group_array(CASE WHEN i.kind = 'missing_number' THEN i.number END) AS missing
         FROM integrity_acknowledgements a LEFT JOIN integrity_acknowledged_items i ON i.acknowledgement_id = a.id
         GROUP BY a.id ORDER BY a.id`,
      )
      .all() as {
      batch: string;
      acknowledged_at: string;
      reason: string;
      counter_from: number | null;
      counter_to: number | null;
      unrecorded_files: number;
      originals: number;
      missing: string;
    }[];
    return rows.map((r) => ({
      batch: r.batch,
      at: r.acknowledged_at,
      reason: r.reason,
      unrecordedFiles: r.unrecorded_files,
      originals: r.originals,
      missingNumbers: (JSON.parse(r.missing) as (number | null)[]).filter((n): n is number => n !== null).sort((a, b) => a - b),
      counterFrom: r.counter_from,
      counterTo: r.counter_to,
    }));
  }

  /** Database files in backups/ that hold receipts the live database lacks. Unreadable files are skipped. */
  private newerBackups(live: BackupFigures): NewerBackup[] {
    if (!this.backupsDir || !fs.existsSync(this.backupsDir)) return [];
    const result: NewerBackup[] = [];
    const seen = new Set<string>();
    for (const file of fs.readdirSync(this.backupsDir).sort()) {
      if (!/\.db$/i.test(file)) continue;
      const abs = path.join(this.backupsDir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      seen.add(file);
      const cached = this.backupCache.get(file);
      let figures: BackupFigures | null;
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        figures = cached.figures;
      } else {
        figures = readBackupFigures(abs);
        this.backupCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, figures });
      }
      if (!figures) continue;
      const ahead =
        figures.receiptCount > live.receiptCount ||
        (figures.highestNumber ?? 0) > (live.highestNumber ?? 0) ||
        figures.nextNumber > live.nextNumber;
      if (ahead) result.push({ file, ...figures });
    }
    for (const file of this.backupCache.keys()) if (!seen.has(file)) this.backupCache.delete(file);
    return result;
  }
}

/** Reads a backup's receipt figures without ever writing to it; null if it isn't a readable app database. */
function readBackupFigures(abs: string): BackupFigures | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(abs, { readonly: true, fileMustExist: true });
    return {
      receiptCount: db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number,
      highestNumber: db.prepare("SELECT MAX(number) FROM receipts WHERE series = 'main'").pluck().get() as number | null,
      nextNumber: db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get() as number,
    };
  } catch (err) {
    console.warn(`backup ${abs} could not be read for the integrity check:`, err instanceof Error ? err.message : err);
    return null;
  } finally {
    db?.close();
  }
}

const acknowledgeSchema = z.object(
  {
    reason: z.string("יש לכתוב סיבה").trim().min(5, "יש לכתוב סיבה (לפחות 5 תווים)").max(1000, "עד 1000 תווים"),
    unrecorded: z.array(z.string()).default([]),
    missingNumbers: z.array(z.number().int().positive()).default([]),
    originals: z.array(z.number().int().positive()).default([]),
  },
  "הבקשה אינה תקינה.",
);

export function parseAcknowledgeInput(body: unknown): AcknowledgeInput {
  const result = acknowledgeSchema.safeParse(body);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
    throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
  }
  return result.data;
}
