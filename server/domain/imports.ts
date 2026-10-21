/**
 * Historical receipts and duplicate review (Step 10, D1, D4).
 *
 * A receipt issued earlier in another system (ypay, YeshInvoice, Invoice4U) is recorded with its
 * original PDF. The PDF is the document: it is stored byte for byte (read-only, sha256, I9/I11) and
 * never re-rendered. The row is append-only like every receipt (I4/I5). ypay numbers share the main
 * series with the app and must sit below the app's counter (D1; a DB trigger enforces it too).
 *
 * Same safety pattern as issuing (I10): under the per-database lock, the PDF is written to
 * tmp/importing/<sha256>.pdf, the row is inserted in one immediate transaction, and only after the
 * commit is the file moved into the archive. A failure before the commit leaves nothing; a crash after
 * it is finished by the startup pass (issue-recovery.ts) or the first download.
 *
 * Duplicate review (D4, I7) is an append-only log per receipt; the latest entry wins. A receipt flagged
 * as a possible or confirmed duplicate of another stops counting in income (receipts_view); the other
 * one keeps counting, so the pair counts once. Confirming them distinct makes both count again.
 */
import crypto from "node:crypto";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { DuplicateReview, IssueResult } from "../../shared/api-types.js";
import { PAYMENT_METHODS, allowedFields } from "../../shared/payment-methods.js";
import { formatDate, todayInIsrael } from "../../shared/format.js";
import { getNextReceiptNumber, getSettings } from "./settings.js";
import { snapshotCustomer } from "./customers.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";
import { serialized } from "./issue-lock.js";
import { duplicateReviewsOf, fileSlug, getReceipt, MAX_AMOUNT_AGOROT } from "./receipts.js";
import { importPendingPath, type IntegrityMonitor } from "./issue-recovery.js";

/** Largest original PDF accepted (the issued ones are ~50 KB; scans can be larger). */
export const MAX_IMPORT_PDF_BYTES = 10 * 1024 * 1024;

const SERIES = { ypay: "main", yeshinvoice: "yeshinvoice", invoice4u: "invoice4u" } as const;
const SOURCE_LABEL = { ypay: "ypay", yeshinvoice: "YeshInvoice", invoice4u: "Invoice4U" } as const;

const optionalText = (max: number) =>
  z
    .string("טקסט לא תקין")
    .trim()
    .max(max, `עד ${max} תווים`)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

const isoDate = z
  .string("שדה חובה")
  .regex(/^\d{4}-\d{2}-\d{2}$/, "תאריך לא תקין")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "תאריך לא תקין")
  .refine((d) => d >= "2000-01-01", "תאריך לא תקין");

const importSchema = z.object(
  {
    sourceSystem: z.enum(["ypay", "yeshinvoice", "invoice4u"], "יש לבחור את המערכת שהפיקה את הקבלה"),
    number: z.number("יש להזין מספר קבלה").int("מספר קבלה לא תקין").positive("מספר קבלה לא תקין").max(999_999_999, "מספר קבלה לא תקין"),
    issueDate: isoDate,
    paymentDate: isoDate,
    customerId: z.number("יש לבחור לקוח").int("יש לבחור לקוח").positive("יש לבחור לקוח"),
    amountAgorot: z
      .number("יש להזין סכום")
      .max(MAX_AMOUNT_AGOROT, "הסכום גבוה מדי")
      .int("סכום לא תקין: עד שתי ספרות אחרי הנקודה")
      .positive("הסכום חייב להיות גדול מאפס"),
    withholdingAgorot: z.number("סכום לא תקין").int("סכום לא תקין").min(0, "סכום לא תקין").max(MAX_AMOUNT_AGOROT, "סכום לא תקין").optional().default(0),
    paymentMethod: z.enum(PAYMENT_METHODS, "יש לבחור אמצעי תשלום"),
    bankCode: optionalText(20),
    branch: optionalText(20),
    accountNumber: optionalText(30),
    paymentReference: optionalText(200),
    description: optionalText(500),
    internalNote: optionalText(1000),
    pdfBase64: z.string("יש לצרף את קובץ ה-PDF המקורי").min(1, "יש לצרף את קובץ ה-PDF המקורי"),
    possibleDuplicateOfId: z.number().int().positive().nullable().optional(),
  },
  "הבקשה אינה תקינה.",
);

function validationError(fields: Record<string, string>): DomainError {
  return new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
}

const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** archive/YYYY/MM/… by payment date (D2). ypay shares the app's file naming; other series are prefixed. */
export function importArchivePath(source: keyof typeof SERIES, paymentDate: string, number: number, customerName: string): string {
  const name = source === "ypay" ? `${number}_${fileSlug(customerName)}` : `${source}-${number}_${fileSlug(customerName)}`;
  return `archive/${paymentDate.slice(0, 4)}/${paymentDate.slice(5, 7)}/${name}.pdf`;
}

export async function importReceipt(
  deps: { db: DB; files: FileStore; integrity: IntegrityMonitor },
  body: unknown,
  now = new Date(),
): Promise<IssueResult> {
  const { db, files, integrity } = deps;
  const parsed = importSchema.safeParse(body);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const issue of parsed.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
    throw validationError(fields);
  }
  const allowed = allowedFields(parsed.data.paymentMethod);
  const input = {
    ...parsed.data,
    bankCode: allowed.has("bank_code") ? parsed.data.bankCode : null,
    branch: allowed.has("branch") ? parsed.data.branch : null,
    accountNumber: allowed.has("account_number") ? parsed.data.accountNumber : null,
    paymentReference: allowed.has("payment_reference") ? parsed.data.paymentReference : null,
  };
  const series = SERIES[input.sourceSystem];

  const pdf = Buffer.from(input.pdfBase64, "base64");
  if (pdf.length < 100 || pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw validationError({ pdfBase64: "הקובץ שצורף אינו PDF." });
  }
  if (pdf.length > MAX_IMPORT_PDF_BYTES) throw validationError({ pdfBase64: "הקובץ גדול מ־10MB." });
  const hash = sha256(pdf);

  return serialized(db, async () => {
    integrity.assertIssuable(); // the archive and the database must agree before anything is added to them

    const fields: Record<string, string> = {};
    const today = todayInIsrael(now);
    if (input.issueDate > today) fields.issueDate = "תאריך ההפקה של קבלה קודמת לא יכול להיות בעתיד.";
    const customer = db.prepare("SELECT id FROM customers WHERE id = ?").get(input.customerId);
    if (!customer) fields.customerId = "הלקוח לא נמצא";
    const taken = db.prepare("SELECT id FROM receipts WHERE series = ? AND number = ?").get(series, input.number) as { id: number } | undefined;
    if (taken) fields.number = `קבלה ${input.number} כבר רשומה${series === "main" ? "" : ` (${SOURCE_LABEL[input.sourceSystem]})`}.`;
    if (series === "main") {
      // D1: ypay numbers come before the app's series; the app's own numbers are never imported.
      const next = getNextReceiptNumber(db);
      if (input.number >= next) {
        fields.number = `מספרי ypay חייבים להיות נמוכים ממספר הקבלה הבא של האפליקציה (${next}). קבלות מ־${next} והלאה מופקות באפליקציה בלבד.`;
      } else {
        // Numbers and issue dates stay in the same order within the series (I14).
        const later = db
          .prepare("SELECT number, issue_date FROM receipts WHERE series = 'main' AND number > ? AND issue_date < ? ORDER BY number LIMIT 1")
          .get(input.number, input.issueDate) as { number: number; issue_date: string } | undefined;
        const earlier = db
          .prepare("SELECT number, issue_date FROM receipts WHERE series = 'main' AND number < ? AND issue_date > ? ORDER BY number DESC LIMIT 1")
          .get(input.number, input.issueDate) as { number: number; issue_date: string } | undefined;
        if (later) fields.issueDate = `קבלה ${later.number} (מספר גבוה יותר) הופקה ב־${formatDate(later.issue_date)}, לפני התאריך הזה. יש לבדוק את התאריך.`;
        else if (earlier) fields.issueDate = `קבלה ${earlier.number} (מספר נמוך יותר) הופקה ב־${formatDate(earlier.issue_date)}, אחרי התאריך הזה. יש לבדוק את התאריך.`;
      }
    }
    const sameFile = db.prepare("SELECT number FROM receipts WHERE pdf_sha256 = ?").get(hash) as { number: number } | undefined;
    if (sameFile) fields.pdfBase64 = `הקובץ הזה כבר שמור כקבלה ${sameFile.number}.`;
    if (input.possibleDuplicateOfId) {
      // The same rules as a later review: the other receipt must be one that counts.
      const other = db
        .prepare("SELECT status, duplicate_status, duplicate_of_id FROM receipts_view WHERE id = ?")
        .get(input.possibleDuplicateOfId) as { status: string; duplicate_status: string; duplicate_of_id: number | null } | undefined;
      if (!other) fields.possibleDuplicateOfId = "הקבלה שסומנה ככפולה לא נמצאה";
      else if (other.status === "cancelled") fields.possibleDuplicateOfId = "הקבלה האחרת מבוטלת; אין צורך לסמן כפילות.";
      else if (other.duplicate_of_id !== null && ["possible", "confirmed_duplicate"].includes(other.duplicate_status)) {
        fields.possibleDuplicateOfId = "הקבלה האחרת כבר מסומנת ככפולה בעצמה. יש לסמן מול הקבלה שנספרת.";
      }
    }
    if (Object.keys(fields).length) throw validationError(fields);

    const customerSnapshot = snapshotCustomer(db, input.customerId);
    const settings = getSettings(db);
    // What the app knows of the business today; the stored PDF is what was actually printed.
    const businessSnapshot = {
      name: settings.businessName,
      idLabel: settings.idLabel,
      businessId: settings.businessId,
      phone: settings.phone,
      email: settings.email,
      customerLabel: settings.customerLabel,
      logoSha256: null,
      signatureSha256: null,
    };
    const relPath = importArchivePath(input.sourceSystem, input.paymentDate, input.number, customerSnapshot.name);
    if (files.exists(relPath)) throw validationError({ number: "בארכיון כבר יש קובץ בשם הזה." });
    const pending = importPendingPath(hash);
    const stamp = now.toISOString();

    // The file is written first, outside the archive: a failure here changes nothing.
    if (files.exists(pending)) files.removeUncommitted(pending); // left by an earlier attempt that never committed
    files.writeNew(pending, pdf);
    let id: number;
    try {
      if (sha256(files.read(pending)) !== hash) throw new Error("pending import file does not match");
      id = db
        .transaction(() => {
          const result = db
            .prepare(
              `INSERT INTO receipts (series, number, source_system, issue_token, template_version, issue_date, issued_at,
                 customer_id, customer_name, customer_snapshot, business_snapshot, description, internal_note,
                 payment_method, payment_date, bank_code, branch, account_number, payment_reference,
                 amount_agorot, withholding_agorot, currency, pdf_path, pdf_sha256, created_at)
               VALUES (@series, @number, @source, NULL, NULL, @issueDate, NULL,
                 @customerId, @customerName, @customerSnapshot, @businessSnapshot, @description, @internalNote,
                 @paymentMethod, @paymentDate, @bankCode, @branch, @accountNumber, @paymentReference,
                 @amountAgorot, @withholdingAgorot, 'ILS', @pdfPath, @pdfSha256, @createdAt)`,
            )
            .run({
              series,
              number: input.number,
              source: input.sourceSystem,
              issueDate: input.issueDate,
              customerId: input.customerId,
              customerName: customerSnapshot.name,
              customerSnapshot: JSON.stringify(customerSnapshot),
              businessSnapshot: JSON.stringify(businessSnapshot),
              description: input.description,
              internalNote: input.internalNote,
              paymentMethod: input.paymentMethod,
              paymentDate: input.paymentDate,
              bankCode: input.bankCode,
              branch: input.branch,
              accountNumber: input.accountNumber,
              paymentReference: input.paymentReference,
              amountAgorot: input.amountAgorot,
              withholdingAgorot: input.withholdingAgorot,
              pdfPath: relPath,
              pdfSha256: hash,
              createdAt: stamp,
            });
          const newId = Number(result.lastInsertRowid);
          audit(db, "receipt", newId, "imported", { source: input.sourceSystem, number: input.number, path: relPath, sha256: hash });
          if (input.possibleDuplicateOfId) {
            insertReview(db, newId, { status: "possible", duplicateOfId: input.possibleDuplicateOfId, note: "סומנה בעת רישום הקבלה" }, stamp);
          }
          return newId;
        })
        .immediate();
    } catch (err) {
      try {
        files.removeUncommitted(pending);
      } catch {
        // the startup pass quarantines it
      }
      throw err;
    }

    try {
      files.moveExclusive(pending, relPath);
      files.ensureReadOnly(relPath);
    } catch (err) {
      console.error(`imported receipt ${input.number} is recorded; moving its file into the archive failed and will be retried:`, err);
    }
    return { receipt: getReceipt(db, id), replayed: false };
  });
}

// ---------------------------------------------------------------------------------------------
// Duplicate review (D4)
// ---------------------------------------------------------------------------------------------

const reviewSchema = z.object(
  {
    status: z.enum(["possible", "confirmed_duplicate", "confirmed_distinct"], "יש לבחור החלטה"),
    duplicateOfId: z.number().int().positive().nullable().optional(),
    note: optionalText(500),
  },
  "הבקשה אינה תקינה.",
);

function insertReview(
  db: DB,
  receiptId: number,
  review: { status: string; duplicateOfId: number | null; note: string | null },
  at: string,
): void {
  db.prepare("INSERT INTO duplicate_reviews (receipt_id, duplicate_of_id, status, note, created_at) VALUES (?, ?, ?, ?, ?)").run(
    receiptId,
    review.status === "confirmed_distinct" ? null : review.duplicateOfId,
    review.status,
    review.note,
    at,
  );
  audit(db, "receipt", receiptId, "duplicate_reviewed", { status: review.status, duplicateOfId: review.duplicateOfId });
}

/**
 * Records a decision about whether `receiptId` duplicates another receipt. Append-only: earlier
 * decisions stay in the log. A receipt can't be marked as a duplicate of one that is itself marked as
 * a duplicate (the pair would then count zero times), nor of a cancelled receipt.
 */
export function reviewDuplicate(db: DB, receiptId: number, body: unknown): DuplicateReview[] {
  const parsed = reviewSchema.safeParse(body ?? {});
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const issue of parsed.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
    throw validationError(fields);
  }
  const input = parsed.data;
  if (!db.prepare("SELECT 1 FROM receipts WHERE id = ?").get(receiptId)) throw new DomainError("not_found", "הקבלה לא נמצאה.", 404);

  let duplicateOfId: number | null = null;
  if (input.status !== "confirmed_distinct") {
    if (!input.duplicateOfId) throw validationError({ duplicateOfId: "יש לבחור את הקבלה שזו כפולה שלה" });
    if (input.duplicateOfId === receiptId) throw validationError({ duplicateOfId: "קבלה לא יכולה להיות כפולה של עצמה" });
    const other = db.prepare("SELECT status, duplicate_status, duplicate_of_id FROM receipts_view WHERE id = ?").get(input.duplicateOfId) as
      | { status: string; duplicate_status: string; duplicate_of_id: number | null }
      | undefined;
    if (!other) throw validationError({ duplicateOfId: "הקבלה לא נמצאה" });
    if (other.status === "cancelled") throw validationError({ duplicateOfId: "הקבלה האחרת מבוטלת; אין צורך לסמן כפילות." });
    if (other.duplicate_of_id !== null && ["possible", "confirmed_duplicate"].includes(other.duplicate_status)) {
      throw validationError({ duplicateOfId: "הקבלה האחרת כבר מסומנת ככפולה בעצמה. יש לסמן מול הקבלה שנספרת." });
    }
    duplicateOfId = input.duplicateOfId;
  }
  db.transaction(() => insertReview(db, receiptId, { status: input.status, duplicateOfId, note: input.note }, new Date().toISOString()))();
  return duplicateReviewsOf(db, receiptId);
}
