/**
 * Keeps "a receipt-shaped file in archive/ means a committed receipt" true, and checks it at startup.
 *
 * The issue flow writes the PDF to tmp/issuing/<token>.pdf inside the transaction and moves it into
 * archive/ only after the commit. So:
 *
 * - A file in tmp/issuing/ with no committed row is an issue that never happened (a crash before
 *   commit). It moves to quarantine/ with a NOT-ISSUED_ prefix: kept for inspection, never served.
 * - A file in tmp/issuing/ whose row did commit (a crash between commit and the move) is moved into
 *   the archive, after checking it against the hash the row recorded.
 * - A receipt file in archive/ with no row can only mean the database is older than the archive
 *   (restored from an older backup, or copied without the archive). It is never moved or deleted:
 *   it may already be with a customer. It is reported, and issuing refuses any number at or below
 *   the highest such file, so no number is ever used twice (I1).
 * - Every committed receipt's original must exist and match its recorded hash. Problems are reported
 *   (health endpoint, banner, log) and its download is refused; nothing is ever re-rendered (I11).
 */
import crypto from "node:crypto";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { IntegrityReport } from "../../shared/api-types.js";
import { audit } from "./audit.js";
import { DomainError } from "./errors.js";

export const PENDING_DIR = "tmp/issuing";
export const pendingPath = (token: string) => `${PENDING_DIR}/${token}.pdf`;

const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** "archive/2026/10/800005_name.pdf" → 800005; null for anything that isn't a receipt file (desktop.ini…). */
export function receiptNumberFromPath(rel: string): number | null {
  const m = /^archive\/\d{4}\/\d{2}\/(\d+)_[^/]*\.pdf$/i.exec(rel);
  return m ? Number(m[1]) : null;
}

/** Receipt files in the archive that no receipt or cancellation in the database refers to. */
export function unrecordedArchiveFiles(db: DB, files: FileStore): IntegrityReport["unrecorded"] {
  const referenced = new Set(
    db.prepare("SELECT pdf_path FROM receipts UNION ALL SELECT pdf_path FROM cancellations").pluck().all() as string[],
  );
  const result: IntegrityReport["unrecorded"] = [];
  for (const rel of files.list("archive")) {
    if (referenced.has(rel)) continue;
    const number = receiptNumberFromPath(rel);
    if (number !== null) result.push({ path: rel, number });
  }
  return result;
}

/**
 * Refuses to issue `number` while the archive holds an unrecorded receipt file with that number or a
 * higher one: the database is behind, and the number may already be on a receipt a customer has.
 */
export function assertArchiveNotAhead(db: DB, files: FileStore, number: number): void {
  const ahead = unrecordedArchiveFiles(db, files).filter((u) => u.number >= number);
  if (!ahead.length) return;
  const highest = Math.max(...ahead.map((u) => u.number));
  throw new DomainError(
    "archive_ahead_of_db",
    `בארכיון יש ${ahead.length === 1 ? "קובץ קבלה" : `${ahead.length} קובצי קבלות`} (עד מספר ${highest}) שאינם רשומים במסד הנתונים, ` +
      `כנראה כי מסד הנתונים שוחזר מגיבוי ישן יותר מהארכיון. ההפקה חסומה כדי שאותו מספר לא יופיע בשתי קבלות. ` +
      `יש לשחזר את מסד הנתונים (app.db) העדכני. אם אין כזה, אפשר להגדיל בהגדרות את מספר הקבלה הבא ל־${highest + 1} ומעלה.`,
    409,
  );
}

/**
 * Moves a committed receipt's file from tmp/issuing/ into the archive if it is still waiting there and
 * matches the recorded hash. Returns true if it moved it.
 */
export function finalizePending(
  files: FileStore,
  row: { issue_token: string | null; pdf_path: string; pdf_sha256: string },
): boolean {
  if (!row.issue_token || files.exists(row.pdf_path)) return false;
  const pending = pendingPath(row.issue_token);
  if (!files.exists(pending) || sha256(files.read(pending)) !== row.pdf_sha256) return false;
  files.moveExclusive(pending, row.pdf_path);
  files.ensureReadOnly(row.pdf_path);
  return true;
}

export function recoverAndVerifyArchive(db: DB, files: FileStore, now = new Date()): IntegrityReport {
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

  const problems: IntegrityReport["problems"] = [];
  const rows = db.prepare("SELECT id, number, pdf_path, pdf_sha256 FROM receipts ORDER BY id").all() as {
    id: number;
    number: number;
    pdf_path: string;
    pdf_sha256: string;
  }[];
  for (const r of rows) {
    if (!files.exists(r.pdf_path)) {
      problems.push({ receiptId: r.id, number: r.number, path: r.pdf_path, problem: "missing" });
      continue;
    }
    const hash = sha256(files.read(r.pdf_path));
    if (hash !== r.pdf_sha256) {
      problems.push({ receiptId: r.id, number: r.number, path: r.pdf_path, problem: "hash_mismatch" });
      continue;
    }
    files.ensureReadOnly(r.pdf_path);
  }

  const unrecorded = unrecordedArchiveFiles(db, files);
  return { checkedAt: now.toISOString(), receiptsChecked: rows.length, quarantined, recovered, unrecorded, problems };
}
