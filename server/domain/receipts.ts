/**
 * Receipt creation and issuing (Step 5). Issuing follows I10:
 *
 *   1. Validate, then take the per-database issue lock (one issue at a time).
 *   2. A known issueToken returns the receipt it already produced (I8): double clicks and retries
 *      never issue twice.
 *   3. Render the original PDF with the next number, in memory. A failure here changes nothing.
 *   4. In one BEGIN IMMEDIATE transaction: re-check the number, insert the row (the DB trigger
 *      advances the counter), write the PDF to tmp/issuing/<token>.pdf with exclusive create + fsync,
 *      and read it back to verify its hash. Then commit.
 *   5. After the commit, move the file into archive/ (read-only on disk).
 *   6. If anything in step 4 fails, the transaction rolls back (no number is used) and the pending
 *      file is deleted.
 *
 * So a receipt file in archive/ always belongs to a committed receipt. A crash before commit leaves
 * only a pending file with no row; one right after commit leaves a pending file whose row exists. The
 * startup check (issue-recovery.ts) quarantines the first and finishes the move for the second. An
 * archive file with no row therefore means the database is behind the archive (records are missing),
 * and issuing is refused altogether until the data is restored or the gap is explicitly acknowledged.
 */
import crypto from "node:crypto";
import { z } from "zod";
import type { DB } from "../db/connection.js";
import type { FileStore } from "../storage/file-store.js";
import type { PdfRenderer } from "../pdf/renderer.js";
import type {
  BusinessSnapshot,
  CustomerSnapshot,
  DuplicateReview,
  IssueResult,
  LastPayment,
  Receipt,
  ReceiptCheck,
  ReceiptHours,
  ReceiptHoursLine,
  ReceiptSummary,
} from "../../shared/api-types.js";
import { addDays, formatDate, formatMoney, todayInIsrael } from "../../shared/format.js";
import { PAYMENT_METHODS, allowedFields, type PaymentMethod } from "../../shared/payment-methods.js";
import { RECEIPT_TEMPLATE_VERSION, type ReceiptDocument, type ReceiptImage } from "../pdf/receipt-template.js";
import { renderReceiptPdf } from "../pdf/receipt-pdf.js";
import { getNextReceiptNumber, getSettings, readAsset } from "./settings.js";
import { snapshotCustomer } from "./customers.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";
import { finalizePending, IntegrityMonitor, pendingPath } from "./issue-recovery.js";
import { serialized } from "./issue-lock.js";
import {
  MAX_WORK_ENTRIES_PER_RECEIPT,
  billableEntries,
  linkWorkEntries,
  receiptWorkEntries,
  summarize,
} from "./hours-billing.js";

export interface ReceiptDeps {
  db: DB;
  files: FileStore;
  pdf: PdfRenderer;
  /** The app's monitor (startup pass included). Without one, the live checks still run on every issue. */
  integrity?: IntegrityMonitor;
}

/** Test-only fault injection, to prove the rollback paths. */
export interface IssueFaults {
  /** Runs inside the transaction, after the pending file is written and before commit. */
  afterFileWritten?: () => void;
  /** Runs after the commit, before the file is moved into the archive. */
  afterCommit?: () => void;
}

/** Latest post-dated cheque accepted, in days after the issue date. A guard against typos (2062 for 2026). */
const MAX_CHEQUE_DAYS_AHEAD = 366;

/** Largest single receipt accepted: ₪10,000,000. A guard against typos, not a business rule. */
export const MAX_AMOUNT_AGOROT = 1_000_000_000;

// ---------------------------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------------------------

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

const receiptSchema = z.object({
  issueToken: z
    .uuid("מזהה הפקה לא תקין")
    .transform((t) => t.toLowerCase())
    .optional(),
  customerId: z.number("יש לבחור לקוח").int("יש לבחור לקוח").positive("יש לבחור לקוח"),
  paymentDate: isoDate,
  amountAgorot: z
    .number("יש להזין סכום")
    .max(MAX_AMOUNT_AGOROT, `הסכום גבוה מ־${formatMoney(MAX_AMOUNT_AGOROT)}`) // first: a huge number is "too high", not "not whole"
    .int("סכום לא תקין: עד שתי ספרות אחרי הנקודה")
    .positive("הסכום חייב להיות גדול מאפס"),
  paymentMethod: z.enum(PAYMENT_METHODS, "יש לבחור אמצעי תשלום"),
  bankCode: optionalText(20),
  branch: optionalText(20),
  accountNumber: optionalText(30),
  paymentReference: optionalText(200),
  description: optionalText(500),
  internalNote: optionalText(1000),
  // Hours to bill (I12): positive ids, de-duplicated; [] when the receipt isn't built from hours.
  workEntryIds: z
    .array(z.number("רישום שעות לא תקין").int("רישום שעות לא תקין").positive("רישום שעות לא תקין"), "רשימת רישומי השעות אינה תקינה")
    .max(MAX_WORK_ENTRIES_PER_RECEIPT, `אפשר לחייב עד ${MAX_WORK_ENTRIES_PER_RECEIPT} רישומים בקבלה אחת`)
    .optional()
    .transform((ids) => [...new Set(ids ?? [])]),
}, "הבקשה אינה תקינה.");

type ParsedInput = z.output<typeof receiptSchema>;

function validationError(fields: Record<string, string>): DomainError {
  return new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
}

/** Parses the form; fields the payment method doesn't use are dropped, never stored. */
export function parseReceiptInput(body: unknown): ParsedInput {
  const result = receiptSchema.safeParse(body);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
    throw validationError(fields);
  }
  const input = result.data;
  const allowed = allowedFields(input.paymentMethod);
  return {
    ...input,
    bankCode: allowed.has("bank_code") ? input.bankCode : null,
    branch: allowed.has("branch") ? input.branch : null,
    accountNumber: allowed.has("account_number") ? input.accountNumber : null,
    paymentReference: allowed.has("payment_reference") ? input.paymentReference : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Context: settings, customer and date rules (I14), checked against "now"
// ---------------------------------------------------------------------------------------------

interface Prepared {
  input: ParsedInput;
  issueDate: string;
  business: BusinessSnapshot;
  customer: CustomerSnapshot;
  warnings: string[];
  /** The hours the receipt will bill, as they stand now; null when none were sent. */
  hours: ReceiptHours | null;
}

/** The hours block of a check: the lines and their totals. */
function hoursFor(lines: ReceiptHoursLine[]): ReceiptHours {
  return { entries: lines, ...summarize(lines) };
}

/**
 * A receipt built from hours is always for exactly the value of those hours, in agorot. Partial
 * allocation is out of scope: a smaller (or larger) amount is refused, never "accepted" with every
 * entry still marked as fully billed. Said in both directions, with the figures and what to do
 * instead. Checked on /check, /preview and at issue (twice: before rendering and again inside the
 * transaction, in case an entry was edited meanwhile), so nothing is rendered or written first.
 */
export function hoursAmountMismatch(hours: ReceiptHours, amountAgorot: number): string {
  const gap = formatMoney(Math.abs(amountAgorot - hours.amountAgorot));
  const direction = amountAgorot < hours.amountAgorot ? `נמוך ב־${gap} מ` : `גבוה ב־${gap} מ`;
  return (
    `הסכום שהוזן (${formatMoney(amountAgorot)}) ${direction}שווי השעות שנבחרו (${formatMoney(hours.amountAgorot)}). ` +
    `קבלה שנוצרת משעות עבודה חייבת להיות על שווי השעות בדיוק, כדי שכל רישום יסומן כמחויב פעם אחת ובמלואו. ` +
    `אם התקבל תשלום חלקי: אפשר לבחור רק את הרישומים ששולמו במלואם, או להסיר את השעות מהטופס ולהפיק קבלה רגילה על הסכום שהתקבל (השעות יישארו לא מחויבות). ` +
    `חיוב חלקי של שעות אינו נתמך.`
  );
}

function assertHoursMatch(hours: ReceiptHours | null, amountAgorot: number): void {
  if (!hours || hours.amountAgorot === amountAgorot) return;
  const text = hoursAmountMismatch(hours, amountAgorot);
  throw new DomainError("hours_amount_mismatch", `${text} הקבלה לא הופקה.`, 400, { amountAgorot: text });
}

function lastMainIssue(db: DB): { issue_date: string; number: number } | undefined {
  return db
    .prepare("SELECT issue_date, number FROM receipts WHERE series = 'main' ORDER BY issue_date DESC, number DESC LIMIT 1")
    .get() as { issue_date: string; number: number } | undefined;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function prepare(db: DB, input: ParsedInput, now: Date): Prepared {
  const settings = getSettings(db);
  if (settings.missing.length) {
    throw new DomainError("settings_incomplete", "כדי להפיק קבלה יש להשלים קודם את פרטי העסק בהגדרות.", 409);
  }

  const customerRow = db.prepare("SELECT archived_at FROM customers WHERE id = ?").get(input.customerId) as
    | { archived_at: string | null }
    | undefined;
  if (!customerRow) throw validationError({ customerId: "הלקוח לא נמצא" });
  if (customerRow.archived_at) throw validationError({ customerId: "הלקוח בארכיון. יש להחזיר אותו מהארכיון כדי להפיק לו קבלה." });

  // The issue date is the day the receipt is actually issued, in Israel; the form never sets it.
  const issueDate = todayInIsrael(now);
  const fields: Record<string, string> = {};
  if (input.paymentDate > issueDate && input.paymentMethod !== "cheque") {
    fields.paymentDate = "תאריך התשלום לא יכול להיות אחרי תאריך ההפקה (היום). רק צ'ק דחוי יכול להיות עתידי.";
  } else if (input.paymentDate > addDays(issueDate, MAX_CHEQUE_DAYS_AHEAD)) {
    fields.paymentDate = "צ'ק דחוי יכול להיות עד שנה קדימה. יש לבדוק את התאריך.";
  }
  if (Object.keys(fields).length) throw validationError(fields);

  // I14: receipt numbers and issue dates must stay in the same order. A computer clock set back in
  // time would otherwise produce a receipt dated before the one issued just before it.
  const last = lastMainIssue(db);
  if (last && issueDate < last.issue_date) {
    throw new DomainError(
      "issue_date_order",
      `ההפקה חסומה בגלל תאריך לא תקין: לפי שעון המחשב היום הוא ${formatDate(issueDate)}, אבל קבלה ${last.number} כבר הופקה בתאריך ${formatDate(last.issue_date)}. ` +
        `קבלות חייבות להישמר בסדר עולה של מספר ותאריך, ולכן קבלה חדשה לא יכולה לקבל תאריך מוקדם יותר. ` +
        `לא הופקה קבלה ולא נצרך מספר. יש לתקן את התאריך והשעה במחשב ולנסות שוב.`,
      409,
    );
  }

  const hours = input.workEntryIds.length ? hoursFor(billableEntries(db, input.customerId, input.workEntryIds)) : null;
  assertHoursMatch(hours, input.amountAgorot);
  const warnings = warningsFor(db, input, issueDate);

  return {
    input,
    issueDate,
    hours,
    warnings,
    business: {
      name: settings.businessName,
      idLabel: settings.idLabel,
      businessId: settings.businessId,
      phone: settings.phone,
      email: settings.email,
      customerLabel: settings.customerLabel,
      logoSha256: settings.logoSha256,
      signatureSha256: settings.signatureSha256,
    },
    customer: snapshotCustomer(db, input.customerId),
  };
}

/** Things worth a second look before confirming. They never block issuing. */
function warningsFor(db: DB, input: ParsedInput, issueDate: string): string[] {
  const warnings: string[] = [];
  const late = daysBetween(input.paymentDate, issueDate);
  if (late > 30) {
    warnings.push(`התשלום התקבל לפני ${late} ימים. הקבלה תתויק בחודש התשלום (${input.paymentDate.slice(5, 7)}/${input.paymentDate.slice(0, 4)}).`);
  }
  if (input.paymentDate > issueDate) {
    warnings.push(`צ'ק דחוי: תאריך התשלום ${formatDate(input.paymentDate)} עדיין לא הגיע.`);
  }

  // Possible duplicates (data model §5): same customer and amount within ±7 days of the payment date…
  const similar = db
    .prepare(
      `SELECT number, payment_date FROM receipts_view
       WHERE status = 'issued' AND customer_id = ? AND amount_agorot = ?
         AND ABS(julianday(payment_date) - julianday(?)) <= 7
       ORDER BY number`,
    )
    .all(input.customerId, input.amountAgorot, input.paymentDate) as { number: number; payment_date: string }[];
  for (const r of similar) {
    warnings.push(`כבר הופקה ללקוח הזה קבלה ${r.number} על אותו סכום, עם תאריך תשלום ${formatDate(r.payment_date)}.`);
  }
  // …and the same payment reference on the same account.
  if (input.paymentReference) {
    const sameRef = db
      .prepare(
        `SELECT number FROM receipts_view
         WHERE status = 'issued' AND payment_reference = ? AND payment_method = ?
           AND bank_code IS ? AND branch IS ? AND account_number IS ?`,
      )
      .all(input.paymentReference, input.paymentMethod, input.bankCode, input.branch, input.accountNumber) as {
      number: number;
    }[];
    for (const r of sameRef) warnings.push(`האסמכתא ${input.paymentReference} כבר מופיעה בקבלה ${r.number}.`);
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// Template data
// ---------------------------------------------------------------------------------------------

function image(db: DB, files: FileStore, sha: string | null): ReceiptImage | null {
  const asset = sha ? readAsset(db, files, sha) : null;
  return asset ? { mime: asset.mime as ReceiptImage["mime"], data: asset.data } : null;
}
export { image as receiptImage };

function documentFor(db: DB, files: FileStore, p: Prepared, variant: ReceiptDocument["variant"], number: number | null): ReceiptDocument {
  const { input, business } = p;
  return {
    variant,
    number,
    issueDate: p.issueDate,
    business: { name: business.name, idLabel: business.idLabel, businessId: business.businessId, phone: business.phone, email: business.email },
    customerLabel: business.customerLabel,
    customerName: p.customer.name,
    payments: [
      {
        method: input.paymentMethod,
        date: input.paymentDate,
        bankCode: input.bankCode,
        branch: input.branch,
        accountNumber: input.accountNumber,
        reference: input.paymentReference,
        amountAgorot: input.amountAgorot,
      },
    ],
    withholdingAgorot: 0,
    description: input.description,
    logo: image(db, files, business.logoSha256),
    signature: image(db, files, business.signatureSha256),
  };
}

// ---------------------------------------------------------------------------------------------
// Check and preview (nothing is stored, no number is used)
// ---------------------------------------------------------------------------------------------

export function checkReceipt(db: DB, body: unknown, now = new Date()): ReceiptCheck {
  const p = prepare(db, parseReceiptInput(body), now);
  return {
    customerName: p.customer.name,
    amountAgorot: p.input.amountAgorot,
    issueDate: p.issueDate,
    paymentDate: p.input.paymentDate,
    paymentMethod: p.input.paymentMethod,
    nextNumber: getNextReceiptNumber(db),
    warnings: p.warnings,
    hours: p.hours,
  };
}

/** A draft of exactly what was entered: 000000, "(טיוטה)", watermark. */
export async function previewReceipt({ db, files, pdf }: ReceiptDeps, body: unknown, now = new Date()): Promise<Buffer> {
  const p = prepare(db, parseReceiptInput(body), now);
  return renderReceiptPdf(pdf, documentFor(db, files, p, "draft", null), now);
}

// ---------------------------------------------------------------------------------------------
// Issue
// ---------------------------------------------------------------------------------------------

const sha256 = (data: Buffer) => crypto.createHash("sha256").update(data).digest("hex");

/** "לקוחה לדוגמה בע"מ" → "לקוחה-לדוגמה-בעמ": a filename part that is safe on every OS. */
export function fileSlug(name: string): string {
  const slug = name
    .normalize("NFC")
    .replace(/[֑-ׇ]/g, "") // niqqud and cantillation
    .replace(/["'`׳״]/g, "") // quotes, geresh, gershayim
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "customer";
}

/** archive/YYYY/MM/{number}_{customer}.pdf, by payment date (D2). */
export function archivePath(paymentDate: string, number: number, customerName: string): string {
  return `archive/${paymentDate.slice(0, 4)}/${paymentDate.slice(5, 7)}/${number}_${fileSlug(customerName)}.pdf`;
}

export interface ReceiptRow {
  id: number;
  series: string;
  number: number;
  source_system: Receipt["sourceSystem"];
  issue_token: string | null;
  issue_date: string;
  issued_at: string | null;
  customer_id: number;
  customer_name: string;
  customer_snapshot: string;
  business_snapshot: string;
  description: string | null;
  internal_note: string | null;
  payment_method: PaymentMethod;
  payment_date: string;
  bank_code: string | null;
  branch: string | null;
  account_number: string | null;
  payment_reference: string | null;
  amount_agorot: number;
  withholding_agorot: number;
  pdf_path: string;
  pdf_sha256: string;
  status: Receipt["status"];
  cancellation_id: number | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
}

function toSummary(r: ReceiptRow): ReceiptSummary {
  return {
    id: r.id,
    number: r.number,
    issueDate: r.issue_date,
    paymentDate: r.payment_date,
    customerId: r.customer_id,
    customerName: r.customer_name,
    amountAgorot: r.amount_agorot,
    paymentMethod: r.payment_method,
    status: r.status,
  };
}

function toReceipt(db: DB, r: ReceiptRow): Receipt {
  return {
    ...toSummary(r),
    sourceSystem: r.source_system,
    issuedAt: r.issued_at,
    customer: JSON.parse(r.customer_snapshot) as CustomerSnapshot,
    business: JSON.parse(r.business_snapshot) as BusinessSnapshot,
    bankCode: r.bank_code,
    branch: r.branch,
    accountNumber: r.account_number,
    paymentReference: r.payment_reference,
    withholdingAgorot: r.withholding_agorot,
    description: r.description,
    internalNote: r.internal_note,
    pdfFileName: r.pdf_path.split("/").pop()!,
    pdfSha256: r.pdf_sha256,
    workEntries: receiptWorkEntries(db, r.id),
    cancellation: cancellationOf(db, r.id),
    duplicateReviews: duplicateReviewsOf(db, r.id),
    duplicatedBy: duplicatesPointingAt(db, r.id),
  };
}

// Duplicate review (D4, Step 10): read here so a Receipt is complete; decisions are made in imports.ts.

export function duplicateReviewsOf(db: DB, receiptId: number): DuplicateReview[] {
  return (
    db
      .prepare(
        `SELECT d.status, d.duplicate_of_id, r.number AS duplicate_of_number, d.note, d.created_at
         FROM duplicate_reviews d LEFT JOIN receipts r ON r.id = d.duplicate_of_id
         WHERE d.receipt_id = ? ORDER BY d.id DESC`,
      )
      .all(receiptId) as { status: DuplicateReview["status"]; duplicate_of_id: number | null; duplicate_of_number: number | null; note: string | null; created_at: string }[]
  ).map((r) => ({
    status: r.status,
    duplicateOfId: r.duplicate_of_id,
    duplicateOfNumber: r.duplicate_of_number,
    note: r.note,
    createdAt: r.created_at,
  }));
}

/** Receipts flagged as duplicates of this one (they don't count; this one does). */
export function duplicatesPointingAt(db: DB, receiptId: number): { id: number; number: number; status: DuplicateReview["status"] }[] {
  return db
    .prepare(
      `SELECT r.id, r.number, s.status FROM receipt_duplicate_state s JOIN receipts r ON r.id = s.receipt_id
       WHERE s.duplicate_of_id = ? AND s.status IN ('possible', 'confirmed_duplicate') ORDER BY r.number`,
    )
    .all(receiptId) as { id: number; number: number; status: DuplicateReview["status"] }[];
}


/** The cancellation record (Step 8), read here so a Receipt is complete; the flow itself is in cancellations.ts. */
function cancellationOf(db: DB, receiptId: number): Receipt["cancellation"] {
  const c = db.prepare("SELECT cancel_date, cancelled_at, reason, pdf_path, pdf_sha256 FROM cancellations WHERE receipt_id = ?").get(receiptId) as
    | { cancel_date: string; cancelled_at: string; reason: string; pdf_path: string; pdf_sha256: string }
    | undefined;
  return c ? { cancelDate: c.cancel_date, cancelledAt: c.cancelled_at, reason: c.reason, pdfFileName: c.pdf_path.split("/").pop()!, pdfSha256: c.pdf_sha256 } : null;
}

export function rowById(db: DB, id: number): ReceiptRow | undefined {
  return db.prepare("SELECT * FROM receipts_view WHERE id = ?").get(id) as ReceiptRow | undefined;
}

export function getReceipt(db: DB, id: number): Receipt {
  const row = rowById(db, id);
  if (!row) throw new DomainError("not_found", "הקבלה לא נמצאה.", 404);
  return toReceipt(db, row);
}

export function listReceipts(db: DB): ReceiptSummary[] {
  const rows = db.prepare("SELECT * FROM receipts_view ORDER BY issue_date DESC, number DESC").all() as ReceiptRow[];
  return rows.map(toSummary);
}

/**
 * A replay must be the same request: a token reused for different data is refused, not merged. Every
 * stored field the form sends is compared (after the same normalisation), so a retry with an edited
 * description or reference is told plainly that the form already produced a receipt with other details.
 * The set of hours is part of the request too: the same token with other entries is a conflict.
 */
function assertSameRequest(db: DB, row: ReceiptRow, input: ParsedInput): void {
  const linked = receiptWorkEntries(db, row.id).map((l) => l.workEntryId).sort((a, b) => a - b);
  const requested = [...input.workEntryIds].sort((a, b) => a - b);
  const sameHours = linked.length === requested.length && linked.every((id, i) => id === requested[i]);
  const same =
    sameHours &&
    row.customer_id === input.customerId &&
    row.amount_agorot === input.amountAgorot &&
    row.payment_date === input.paymentDate &&
    row.payment_method === input.paymentMethod &&
    row.bank_code === input.bankCode &&
    row.branch === input.branch &&
    row.account_number === input.accountNumber &&
    row.payment_reference === input.paymentReference &&
    row.description === input.description &&
    row.internal_note === input.internalNote;
  if (!same) {
    throw new DomainError(
      "token_conflict",
      `הטופס הזה כבר הפיק את קבלה ${row.number}, עם פרטים אחרים. כדי להפיק קבלה נוספת יש לפתוח טופס חדש.`,
      409,
      { receiptId: String(row.id) },
    );
  }
}

export async function issueReceipt(deps: ReceiptDeps, body: unknown, faults: IssueFaults = {}): Promise<IssueResult> {
  const { db, files, pdf } = deps;
  const integrity = deps.integrity ?? IntegrityMonitor.withoutStartupPass(db, files);
  const input = parseReceiptInput(body);
  if (!input.issueToken) throw validationError({ issueToken: "חסר מזהה הפקה" });
  const token = input.issueToken;

  return serialized(db, async () => {
    const replay = db.prepare("SELECT * FROM receipts_view WHERE issue_token = ?").get(token) as ReceiptRow | undefined;
    if (replay) {
      assertSameRequest(db, replay, input);
      return { receipt: toReceipt(db, replay), replayed: true };
    }

    const issuedAt = new Date();
    const p = prepare(db, input, issuedAt); // refuses hours whose value differs from the amount
    const number = getNextReceiptNumber(db);
    integrity.assertIssuable();

    // Rendered before any write: if Chrome fails, nothing has changed and no number is used.
    const pdfFailed = () => new DomainError("pdf_failed", "יצירת קובץ ה-PDF נכשלה. הקבלה לא הופקה ולא נצרך מספר.", 500);
    let bytes: Buffer;
    try {
      bytes = await renderReceiptPdf(pdf, documentFor(db, files, p, "original", number), issuedAt);
    } catch (err) {
      if (err instanceof DomainError) throw err; // e.g. no Chrome/Edge installed
      console.error("receipt PDF rendering failed:", err);
      throw pdfFailed();
    }
    if (bytes.length < 100 || bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw pdfFailed();
    const hash = sha256(bytes);
    const relPath = archivePath(input.paymentDate, number, p.customer.name);
    const pending = pendingPath(token);
    const stamp = issuedAt.toISOString();

    let id: number;
    try {
      id = db
        .transaction(() => {
          if (getNextReceiptNumber(db) !== number) {
            throw new DomainError("number_changed", "מספור הקבלות השתנה בזמן ההפקה. הקבלה לא הופקה; אפשר לנסות שוב.", 409);
          }
          integrity.assertIssuable(); // e.g. a file that appeared in the archive while rendering
          if (files.exists(relPath)) throw new Error(`archive path already exists: ${relPath}`); // never overwritten (I9)
          const result = db
            .prepare(
              `INSERT INTO receipts (series, number, source_system, issue_token, template_version, issue_date, issued_at,
                 customer_id, customer_name, customer_snapshot, business_snapshot, description, internal_note,
                 payment_method, payment_date, bank_code, branch, account_number, payment_reference,
                 amount_agorot, withholding_agorot, currency, pdf_path, pdf_sha256, created_at)
               VALUES ('main', @number, 'app', @token, @templateVersion, @issueDate, @issuedAt,
                 @customerId, @customerName, @customerSnapshot, @businessSnapshot, @description, @internalNote,
                 @paymentMethod, @paymentDate, @bankCode, @branch, @accountNumber, @paymentReference,
                 @amountAgorot, 0, 'ILS', @pdfPath, @pdfSha256, @issuedAt)`,
            )
            .run({
              number,
              token,
              templateVersion: RECEIPT_TEMPLATE_VERSION,
              issueDate: p.issueDate,
              issuedAt: stamp,
              customerId: input.customerId,
              customerName: p.customer.name,
              customerSnapshot: JSON.stringify(p.customer),
              businessSnapshot: JSON.stringify(p.business),
              description: input.description,
              internalNote: input.internalNote,
              paymentMethod: input.paymentMethod,
              paymentDate: input.paymentDate,
              bankCode: input.bankCode,
              branch: input.branch,
              accountNumber: input.accountNumber,
              paymentReference: input.paymentReference,
              amountAgorot: input.amountAgorot,
              pdfPath: relPath,
              pdfSha256: hash,
            });
          const newId = Number(result.lastInsertRowid);

          // I12: the hours are checked again here, under the issue lock and inside the immediate
          // transaction, and linked with their snapshot. Any failure below rolls the row back with
          // them: nothing is ever marked billed without a committed receipt.
          let hours: ReceiptHours | null = null;
          if (input.workEntryIds.length) {
            hours = hoursFor(billableEntries(db, input.customerId, input.workEntryIds));
            assertHoursMatch(hours, input.amountAgorot); // an entry edited meanwhile may have changed the value
            linkWorkEntries(db, newId, hours.entries);
          }
          audit(db, "receipt", newId, "issued", {
            number,
            path: relPath,
            sha256: hash,
            warnings: p.warnings,
            workEntryIds: hours ? hours.entries.map((l) => l.workEntryId) : [],
            hoursMinutes: hours?.minutes ?? 0,
            hoursAmountAgorot: hours?.amountAgorot ?? 0,
          });

          // Written last inside the transaction, so a failure to write rolls the row back. It goes to
          // tmp/issuing/ first: the archive only ever receives files of committed receipts.
          files.writeNew(pending, bytes);
          faults.afterFileWritten?.();
          if (sha256(files.read(pending)) !== hash) throw new Error("pending file does not match what was written");
          return newId;
        })
        .immediate();
    } catch (err) {
      // Rolled back: the number is free again and the token unused, so its pending file must go.
      if (!db.prepare("SELECT 1 FROM receipts WHERE issue_token = ?").get(token)) {
        try {
          files.removeUncommitted(pending);
        } catch (cleanupErr) {
          console.error("could not delete the pending file of a rolled-back issue (the startup check will):", cleanupErr);
        }
      }
      if (err instanceof DomainError) throw err;
      if (err instanceof Error && /^SqliteError$/.test(err.constructor.name)) throw err; // translated by the error handler
      console.error("receipt issue rolled back:", err);
      throw new DomainError("issue_failed", "ההפקה נכשלה ולא הושלמה. הקבלה לא הופקה ולא נצרך מספר.", 500);
    }

    // Committed: the receipt exists. Moving its file into the archive can still fail (a locked folder,
    // antivirus); then it stays verified in tmp/issuing/, and the next download or start moves it.
    try {
      faults.afterCommit?.();
      files.moveExclusive(pending, relPath);
      files.ensureReadOnly(relPath);
    } catch (err) {
      console.error(`receipt ${number} is issued; moving its file into the archive failed and will be retried:`, err);
    }
    return { receipt: getReceipt(db, id), replayed: false };
  });
}

// ---------------------------------------------------------------------------------------------
// Download and convenience lookups
// ---------------------------------------------------------------------------------------------

/** The stored original, byte for byte, after checking it against the hash recorded at issue (I9, I11). */
export function readReceiptPdf(db: DB, files: FileStore, id: number): { data: Buffer; receipt: Receipt } {
  const receipt = getReceipt(db, id);
  const row = rowById(db, id)!;
  const broken = () =>
    new DomainError(
      "pdf_integrity",
      "קובץ המקור של הקבלה חסר או שונה מהקובץ שנשמר בהפקה, ולכן לא יוחזר. יש לשחזר את תיקיית הנתונים מגיבוי.",
      500,
    );
  if (!files.exists(row.pdf_path)) {
    // Issued, but its file may still be waiting to be moved into the archive (see issueReceipt).
    try {
      if (!finalizePending(files, row)) throw broken();
    } catch (err) {
      if (err instanceof DomainError) throw err;
      console.error(`moving receipt ${row.number}'s file into the archive failed:`, err);
      throw broken();
    }
  }
  const data = files.read(row.pdf_path);
  if (sha256(data) !== row.pdf_sha256) throw broken();
  audit(db, "receipt", id, "downloaded");
  return { data, receipt };
}

export function lastPaymentFor(db: DB, customerId: number): LastPayment | null {
  const row = db
    .prepare(
      `SELECT payment_method, bank_code, branch, account_number FROM receipts
       WHERE customer_id = ? ORDER BY issue_date DESC, id DESC LIMIT 1`,
    )
    .get(customerId) as Pick<ReceiptRow, "payment_method" | "bank_code" | "branch" | "account_number"> | undefined;
  return row
    ? { paymentMethod: row.payment_method, bankCode: row.bank_code, branch: row.branch, accountNumber: row.account_number }
    : null;
}
