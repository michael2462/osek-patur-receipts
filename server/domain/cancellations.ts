/**
 * Receipt cancellation (Step 8, I6). A receipt is never edited or deleted: cancelling it adds one
 * append-only `cancellations` row (UNIQUE per receipt, so at most once) and one separate document,
 * "קבלה N (מבוטלת)", rendered from the data stored at issue with a "מבוטל" watermark, the cancellation
 * date and the reason. The original row and its file stay byte-identical; the number stays used and
 * is never reused. Status is derived (receipts_view), income totals leave the receipt out
 * (counts_in_income = 0), and the hours it billed are released by work_entries_view (a link to a
 * cancelled receipt no longer locks the entry; the snapshot on the link is kept for the record).
 *
 * The flow mirrors issuing (I10): validate → the per-database lock → render in memory → one
 * BEGIN IMMEDIATE transaction (re-check, insert, audit, write tmp/cancelling/<token>.pdf, read back and
 * verify) → commit → move the file into the archive (read-only). A crash leaves either a pending file
 * with no row (quarantined at the next start) or a committed row whose file is still pending
 * (finalized at the next start or on the first download). A repeated request with the same
 * cancelToken returns the cancellation it already made (replayed: true).
 *
 * Open regulatory point (flagged, not decided here): Israeli bookkeeping rules on cancelling a receipt
 * after it was reported, and whether a credit document is required instead, need an accountant's
 * confirmation before real-world use (receipt-data-model.md §Cancellation).
 */
import crypto from "node:crypto";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { PdfRenderer } from "../pdf/renderer.js";
import type { BusinessSnapshot, CancelResult, CustomerSnapshot, Receipt } from "../../shared/api-types.js";
import { formatDate, todayInIsrael } from "../../shared/format.js";
import type { ReceiptDocument } from "../pdf/receipt-template.js";
import { renderReceiptPdf } from "../pdf/receipt-pdf.js";
import { audit } from "./audit.js";
import { DomainError } from "./errors.js";
import { cancelPendingPath, finalizePending, IntegrityMonitor } from "./issue-recovery.js";
import { serialized } from "./issue-lock.js";
import { getReceipt, receiptImage, rowById, type ReceiptRow } from "./receipts.js";
import { receiptWorkEntries } from "./hours-billing.js";

export interface CancelDeps {
  db: DB;
  files: FileStore;
  pdf: PdfRenderer;
  integrity?: IntegrityMonitor;
}

/** Test hooks that simulate a crash at the two points that matter (see tests/cancellation.test.ts). */
export interface CancelFaults {
  afterFileWritten?: () => void;
  afterCommit?: () => void;
}

export const MAX_REASON_LENGTH = 500;

const cancelSchema = z.object(
  {
    /** A UUID made once per dialog: a retry after a lost response never cancels "twice" or fails on the UNIQUE row. */
    cancelToken: z
      .string("חסר מזהה ביטול")
      .trim()
      .min(8, "מזהה ביטול לא תקין")
      .max(64, "מזהה ביטול לא תקין")
      .transform((s) => s.toLowerCase()),
    reason: z
      .string("יש לכתוב את סיבת הביטול")
      .trim()
      .min(1, "יש לכתוב את סיבת הביטול")
      .max(MAX_REASON_LENGTH, `סיבת הביטול ארוכה מדי (עד ${MAX_REASON_LENGTH} תווים)`),
  },
  "הבקשה אינה תקינה.",
);

export type CancelInputParsed = z.output<typeof cancelSchema>;

export function parseCancelInput(body: unknown): CancelInputParsed {
  const result = cancelSchema.safeParse(body);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
  throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
}

/** archive/2026/10/800005_name.pdf → archive/2026/10/800005_name_cancel.pdf (receipt-data-model.md §Archive storage). */
export function cancellationPath(originalPath: string): string {
  return `${originalPath.replace(/\.pdf$/i, "")}_cancel.pdf`;
}

export interface CancellationRow {
  id: number;
  receipt_id: number;
  cancel_token: string;
  cancel_date: string;
  cancelled_at: string;
  reason: string;
  pdf_path: string;
  pdf_sha256: string;
}

export function cancellationFor(db: DB, receiptId: number): CancellationRow | undefined {
  return db.prepare("SELECT * FROM cancellations WHERE receipt_id = ?").get(receiptId) as CancellationRow | undefined;
}

const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** The cancellation document: the receipt as stored at issue (snapshots, never current settings), marked cancelled. */
function cancellationDocument(db: DB, files: FileStore, row: ReceiptRow, cancelDate: string, reason: string): ReceiptDocument {
  const business = JSON.parse(row.business_snapshot) as Partial<BusinessSnapshot>;
  const customer = JSON.parse(row.customer_snapshot) as Partial<CustomerSnapshot>;
  return {
    variant: "cancelled",
    number: row.number,
    issueDate: row.issue_date,
    business: {
      name: business.name ?? "",
      idLabel: business.idLabel ?? "",
      businessId: business.businessId ?? "",
      phone: business.phone ?? null,
      email: business.email ?? "",
    },
    customerLabel: business.customerLabel ?? "עבור",
    customerName: row.customer_name || customer.name || "",
    payments: [
      {
        method: row.payment_method,
        date: row.payment_date,
        bankCode: row.bank_code,
        branch: row.branch,
        accountNumber: row.account_number,
        reference: row.payment_reference,
        amountAgorot: row.amount_agorot,
      },
    ],
    withholdingAgorot: row.withholding_agorot,
    description: row.description,
    logo: receiptImage(db, files, business.logoSha256 ?? null),
    signature: receiptImage(db, files, business.signatureSha256 ?? null),
    cancellation: { date: cancelDate, reason },
  };
}

/** The stored cancel_date (Israel time), not the UTC timestamp: after midnight Israel time they differ. */
function alreadyCancelled(db: DB, row: ReceiptRow): DomainError {
  const date = cancellationFor(db, row.id)?.cancel_date;
  const when = date ? ` (ב־${formatDate(date)})` : "";
  return new DomainError("already_cancelled", `קבלה ${row.number} כבר בוטלה${when}. אי אפשר לבטל קבלה פעמיים.`, 409);
}

function assertCancellable(db: DB, row: ReceiptRow): void {
  if (row.status === "cancelled") throw alreadyCancelled(db, row);
  if (row.source_system !== "app") {
    throw new DomainError(
      "not_cancellable_here",
      `קבלה ${row.number} יובאה ממערכת אחרת (${row.source_system}). אפשר לבטל כאן רק קבלות שהופקו באפליקציה; קבלה שיובאה מבוטלת במערכת שבה הופקה.`,
      409,
    );
  }
}

function blockedError(reasons: string[]): DomainError {
  return new DomainError(
    "data_inconsistent",
    `ביטול הקבלה חסום כי הנתונים אינם עקביים. ${reasons.join(" ")} הקבלה לא בוטלה. יש לשחזר את הנתונים לפי ההנחיות בעמוד „שלמות הנתונים”.`,
    409,
  );
}

export async function cancelReceipt(deps: CancelDeps, receiptId: number, body: unknown, faults: CancelFaults = {}): Promise<CancelResult> {
  const { db, files, pdf } = deps;
  const integrity = deps.integrity ?? IntegrityMonitor.withoutStartupPass(db, files);
  const input = parseCancelInput(body);

  return serialized(db, async () => {
    const row = rowById(db, receiptId);
    if (!row) throw new DomainError("not_found", "הקבלה לא נמצאה.", 404);

    // The same dialog asking again (a lost response, a double click): the cancellation it already made.
    const replay = db.prepare("SELECT * FROM cancellations WHERE cancel_token = ?").get(input.cancelToken) as CancellationRow | undefined;
    if (replay) {
      if (replay.receipt_id !== receiptId || replay.reason !== input.reason) {
        throw new DomainError("token_conflict", "מזהה הביטול הזה כבר שימש לביטול אחר. יש לרענן את העמוד ולנסות שוב.", 409);
      }
      return { receipt: getReceipt(db, receiptId), replayed: true };
    }

    assertCancellable(db, row);
    const report = integrity.current();
    if (report.blocked) throw blockedError(report.blockReasons);

    const now = new Date();
    const cancelDate = todayInIsrael(now);
    const token = input.cancelToken;

    // Rendered before any write: if Chrome fails, nothing has changed.
    const pdfFailed = () => new DomainError("pdf_failed", "יצירת מסמך הביטול (PDF) נכשלה. הקבלה לא בוטלה.", 500);
    let bytes: Buffer;
    try {
      bytes = await renderReceiptPdf(pdf, cancellationDocument(db, files, row, cancelDate, input.reason), now);
    } catch (err) {
      if (err instanceof DomainError) throw err;
      console.error("cancellation PDF rendering failed:", err);
      throw pdfFailed();
    }
    if (bytes.length < 100 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw pdfFailed();
    const hash = sha256(bytes);
    const relPath = cancellationPath(row.pdf_path);
    const pending = cancelPendingPath(token);
    const stamp = now.toISOString();

    try {
      db.transaction(() => {
        // Under the lock and inside BEGIN IMMEDIATE: the state is re-read, so two requests racing for
        // the same receipt end with one cancellation and one clear refusal (the UNIQUE row is the last guard).
        const fresh = rowById(db, receiptId);
        if (!fresh || fresh.status !== "issued") throw alreadyCancelled(db, fresh ?? row);
        const live = integrity.current();
        if (live.blocked) throw blockedError(live.blockReasons);
        if (files.exists(relPath)) throw new Error(`cancellation document already exists: ${relPath}`); // never overwritten (I9)

        db.prepare(
          `INSERT INTO cancellations (receipt_id, cancel_token, cancel_date, cancelled_at, reason, pdf_path, pdf_sha256, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(receiptId, token, cancelDate, stamp, input.reason, relPath, hash, stamp);

        audit(db, "receipt", receiptId, "cancelled", {
          number: row.number,
          reason: input.reason,
          cancelDate,
          path: relPath,
          sha256: hash,
          originalPath: row.pdf_path,
          originalSha256: row.pdf_sha256,
          releasedWorkEntryIds: receiptWorkEntries(db, receiptId).map((l) => l.workEntryId),
        });

        // Written last inside the transaction: a failure to write rolls the row back.
        files.writeNew(pending, bytes);
        faults.afterFileWritten?.();
        if (sha256(files.read(pending)) !== hash) throw new Error("pending cancellation file does not match what was written");
      }).immediate();
    } catch (err) {
      // Rolled back: the token is unused, so its pending file must go.
      if (!db.prepare("SELECT 1 FROM cancellations WHERE cancel_token = ?").get(token)) {
        try {
          files.removeUncommitted(pending);
        } catch (cleanupErr) {
          console.error("could not delete the pending file of a rolled-back cancellation (the startup check will):", cleanupErr);
        }
      }
      if (err instanceof DomainError) throw err;
      if (err instanceof Error && /^SqliteError$/.test(err.constructor.name)) throw err; // translated by the error handler
      console.error("receipt cancellation rolled back:", err);
      throw new DomainError("cancel_failed", "ביטול הקבלה נכשל ולא הושלם. הקבלה לא בוטלה.", 500);
    }

    // Committed: the receipt is cancelled. The move can still fail (a locked folder, antivirus); then
    // the document stays verified in tmp/cancelling/, and the next download or start moves it.
    try {
      faults.afterCommit?.();
      files.moveExclusive(pending, relPath);
      files.ensureReadOnly(relPath);
    } catch (err) {
      console.error(`receipt ${row.number} is cancelled; moving its cancellation document into the archive failed and will be retried:`, err);
    }
    return { receipt: getReceipt(db, receiptId), replayed: false };
  });
}

/** The stored cancellation document, byte for byte, after checking it against the hash recorded at cancellation. */
export function readCancellationPdf(db: DB, files: FileStore, receiptId: number): { data: Buffer; receipt: Receipt; fileName: string } {
  const receipt = getReceipt(db, receiptId);
  const row = cancellationFor(db, receiptId);
  if (!row) throw new DomainError("not_found", "לקבלה הזו אין הודעת ביטול: היא לא בוטלה.", 404);
  const broken = () =>
    new DomainError(
      "pdf_integrity",
      `מסמך הביטול של קבלה ${receipt.number} חסר או שונה מהקובץ שנשמר בביטול, ולכן ההורדה נחסמה. יש לשחזר את הקובץ מגיבוי.`,
      409,
    );
  if (!files.exists(row.pdf_path)) {
    try {
      if (!finalizePending(files, row, cancelPendingPath(row.cancel_token))) throw broken();
    } catch (err) {
      if (err instanceof DomainError) throw err;
      console.error(`moving receipt ${receipt.number}'s cancellation document into the archive failed:`, err);
      throw broken();
    }
  }
  const data = files.read(row.pdf_path);
  if (sha256(data) !== row.pdf_sha256) throw broken();
  audit(db, "receipt", receiptId, "cancellation_downloaded");
  return { data, receipt, fileName: row.pdf_path.split("/").pop()! };
}
