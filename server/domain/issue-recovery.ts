/**
 * Startup reconciliation of the archive with the database. A database transaction can't undo a file
 * write, so the issue flow writes the file inside the transaction and deletes it on rollback; this
 * covers the one case it can't: the process dying after the file was written and before commit.
 *
 * - Archive files that no committed receipt or cancellation refers to were never issued. They move to
 *   quarantine/ with a NOT-ISSUED_ prefix (kept for inspection, never served), so the number they show
 *   is free for the next real receipt and its path is free too.
 * - Every committed receipt's original must exist and match its recorded hash. Problems are reported
 *   (health endpoint, log) and its download is refused; nothing is ever re-rendered (I11).
 */
import crypto from "node:crypto";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { IntegrityReport } from "../../shared/api-types.js";
import { audit } from "./audit.js";

export function recoverAndVerifyArchive(db: DB, files: FileStore, now = new Date()): IntegrityReport {
  const referenced = new Set(
    db.prepare("SELECT pdf_path FROM receipts UNION ALL SELECT pdf_path FROM cancellations").pluck().all() as string[],
  );

  const quarantined: string[] = [];
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  for (const rel of files.list("archive")) {
    if (referenced.has(rel)) continue;
    const dest = `quarantine/NOT-ISSUED_${stamp}_${rel.replace(/^archive\//, "").replace(/\//g, "_")}`;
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
    const hash = crypto.createHash("sha256").update(files.read(r.pdf_path)).digest("hex");
    if (hash !== r.pdf_sha256) {
      problems.push({ receiptId: r.id, number: r.number, path: r.pdf_path, problem: "hash_mismatch" });
      continue;
    }
    files.ensureReadOnly(r.pdf_path);
  }

  return { checkedAt: now.toISOString(), receiptsChecked: rows.length, quarantined, problems };
}
