/** JSON shapes exchanged between the server and the UI. */
import type { PaymentMethod } from "./payment-methods.js";

export type CustomerLabel = "עבור" | "לכבוד";

export interface Settings {
  businessName: string;
  idLabel: string;
  businessId: string;
  email: string;
  phone: string | null;
  customerLabel: CustomerLabel;
  logoSha256: string | null;
  signatureSha256: string | null;
  updatedAt: string;
  nextReceiptNumber: number;
  /** Required business fields that are still empty; receipts can't be issued until this is []. */
  missing: SettingsField[];
}

export type SettingsField = "businessName" | "idLabel" | "businessId" | "email";

export interface SettingsInput {
  businessName: string;
  idLabel: string;
  businessId: string;
  email: string;
  phone: string | null;
  customerLabel: CustomerLabel;
}

export interface ApiError {
  error: string;
  message: string;
  /** Field-level messages for forms, keyed by input name. */
  fields?: Record<string, string>;
}

export interface Customer {
  id: number;
  name: string;
  /** ת.ז. / ח.פ. Stored for records; not printed on receipts. */
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  /** Private; never printed. */
  notes: string | null;
  /** Default for new work-hour entries. Entries keep their own copy of the rate. */
  hourlyRateAgorot: number | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Every receipt of the customer, whatever its status (used by the delete guard, I13). */
  receiptCount: number;
  workEntryCount: number;
  /** Receipts that count in income (receipts_view.counts_in_income = 1; see ArchiveTotals). */
  countedReceiptCount: number;
  /** Sum of the receipts that count in income, in agorot. */
  incomeAgorot: number;
  /** Cancelled receipts: listed in the history, never counted. */
  cancelledReceiptCount: number;
  /** Latest payment date over the receipts that count, 'YYYY-MM-DD'. */
  lastPaymentDate: string | null;
}

export interface CustomerInput {
  name: string;
  taxId: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  hourlyRateAgorot: number | null;
}

export type CustomerStatusFilter = "active" | "archived" | "all";

export interface CustomerMatch {
  id: number;
  name: string;
  archived: boolean;
  kind: "same" | "similar";
}

/** The customer fields copied onto a receipt at issue time (I11). */
export interface CustomerSnapshot {
  name: string;
  taxId: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
}

export type BillingStatusFilter = "unbilled" | "billed" | "all";

export interface WorkEntry {
  id: number;
  /** 'YYYY-MM-DD'. One entry is one work session; several per customer per day are allowed. */
  workDate: string;
  customerId: number;
  customerName: string;
  customerArchived: boolean;
  /** Integer minutes (1–1440). */
  minutes: number;
  description: string | null;
  /** The rate used for this entry (a copy, not a reference to the customer's default). */
  hourlyRateAgorot: number | null;
  /** round(minutes × rate / 60); null when the entry has no rate. */
  amountAgorot: number | null;
  /** Set while the entry is on an issued (non-cancelled) receipt; the entry is then locked. */
  billedReceiptId: number | null;
  billedReceiptNumber: number | null;
  /** True if the entry was ever on a receipt (even a cancelled one); such entries are kept, not deleted. */
  everBilled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkEntryInput {
  workDate: string;
  customerId: number;
  minutes: number;
  description: string | null;
  /** Omit on create to use the customer's default rate; null means "no rate". */
  hourlyRateAgorot?: number | null;
}

export interface HoursTotals {
  entryCount: number;
  minutes: number;
  /** Sum of the per-entry amounts of entries that have a rate. */
  amountAgorot: number;
  /** Minutes on entries without a rate (not included in amountAgorot). */
  unratedMinutes: number;
}

export interface CustomerHoursTotals extends HoursTotals {
  customerId: number;
  customerName: string;
  archived: boolean;
}

export interface WorkEntriesResponse {
  entries: WorkEntry[];
  /** Totals of `entries` (all filters applied). */
  totals: HoursTotals;
  /** Per-customer totals for the month and billing filter, ignoring the customer filter. */
  byCustomer: CustomerHoursTotals[];
}

export interface SameDayInfo {
  entryCount: number;
  minutes: number;
}

// ---------------------------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------------------------

/** What the new-receipt form sends. Amounts are integer agorot; dates are 'YYYY-MM-DD'. */
export interface ReceiptInput {
  /** A UUID made once per form session: retrying with it never issues twice (I8). */
  issueToken?: string;
  customerId: number;
  paymentDate: string;
  amountAgorot: number;
  paymentMethod: PaymentMethod;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  paymentReference: string | null;
  /** Printed in the "הערות:" row. */
  description: string | null;
  /** Private; never printed. */
  internalNote: string | null;
  /**
   * Unbilled, rated work entries of `customerId` to mark as billed by this receipt (I12). Each is
   * billed at most once; the receipt stores a snapshot of every line. Omit or [] for a receipt
   * that isn't built from hours. `amountAgorot` must then equal the sum of the lines' amounts
   * exactly (400 hours_amount_mismatch otherwise): partial allocation is out of scope, and a
   * partial payment is never recorded as the hours being fully billed.
   */
  workEntryIds?: number[];
}

/** One work entry as billed (or about to be billed) on a receipt: the snapshot that goes on the link. */
export interface ReceiptHoursLine {
  workEntryId: number;
  workDate: string;
  minutes: number;
  hourlyRateAgorot: number;
  /** entryAmountAgorot(minutes, rate): round half-up of minutes × rate / 60. */
  amountAgorot: number;
  description: string | null;
}

/** The hours attached to a receipt being checked: what will be linked. The amount always equals `amountAgorot`. */
export interface ReceiptHours {
  entries: ReceiptHoursLine[];
  entryCount: number;
  minutes: number;
  /** Sum of the per-entry amounts; the receipt's amount. */
  amountAgorot: number;
  /** 'YYYY-MM' when every entry is in the same month, else null. */
  month: string | null;
  suggestedDescription: string;
}

/**
 * GET /api/receipts/hours-draft: the prefill for a receipt built from selected hours. Entries that
 * can't be billed are reported in `problems` and left out of the lines and totals.
 */
export interface HoursDraft {
  customerId: number;
  customerName: string;
  entries: ReceiptHoursLine[];
  entryCount: number;
  minutes: number;
  amountAgorot: number;
  month: string | null;
  /** "<description>, <month>, <hours> שעות", e.g. "אימוני קרוספיט, ספטמבר 2026, 32 שעות". */
  suggestedDescription: string;
  problems: { workEntryId: number; reason: string }[];
}

/** Business details as printed on an issued receipt (I11). */
export interface BusinessSnapshot {
  name: string;
  idLabel: string;
  businessId: string;
  phone: string | null;
  email: string;
  customerLabel: CustomerLabel;
  logoSha256: string | null;
  signatureSha256: string | null;
}

/** The server's answer before confirmation: what will be issued, and anything worth a second look. */
export interface ReceiptCheck {
  customerName: string;
  amountAgorot: number;
  /** The date the receipt gets if issued now (Israel time). */
  issueDate: string;
  paymentDate: string;
  paymentMethod: PaymentMethod;
  /** The number the next issue will take (informational; assigned only at issue). */
  nextNumber: number;
  warnings: string[];
  /** The hours that will be marked as billed; null when the form sent no work entries. */
  hours: ReceiptHours | null;
}

export type ReceiptStatus = "issued" | "cancelled";

export interface ReceiptSummary {
  id: number;
  number: number;
  issueDate: string;
  paymentDate: string;
  customerId: number;
  customerName: string;
  amountAgorot: number;
  paymentMethod: PaymentMethod;
  status: ReceiptStatus;
}

export interface Receipt extends ReceiptSummary {
  sourceSystem: "app" | "ypay" | "yeshinvoice" | "invoice4u";
  issuedAt: string | null;
  customer: CustomerSnapshot;
  business: BusinessSnapshot;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  paymentReference: string | null;
  withholdingAgorot: number;
  description: string | null;
  internalNote: string | null;
  pdfFileName: string;
  pdfSha256: string;
  /** The hours billed on this receipt, as snapshotted at issue (I12); [] for a receipt without hours. */
  workEntries: ReceiptHoursLine[];
  /** Set once the receipt is cancelled (Step 8, I6): the append-only record and its separate document. */
  cancellation: ReceiptCancellation | null;
  /** Duplicate review log of this receipt (D4), newest first; the first entry is the current state. */
  duplicateReviews: DuplicateReview[];
  /** Receipts currently flagged as duplicates of this one (they don't count in income; this one does). */
  duplicatedBy: { id: number; number: number; status: DuplicateStatus }[];
}

export interface IssueResult {
  receipt: Receipt;
  /** True when this request repeated an earlier one (same issueToken): nothing new was issued. */
  replayed: boolean;
}

/** The cancellation record of a receipt. The original row and file are untouched; this is the extra record. */
export interface ReceiptCancellation {
  /** 'YYYY-MM-DD', Israel time, set by the server. */
  cancelDate: string;
  cancelledAt: string;
  reason: string;
  /** The cancellation document ("קבלה N (מבוטלת)"), stored next to the original. */
  pdfFileName: string;
  pdfSha256: string;
}

/** POST /api/receipts/:id/cancel. */
export interface CancelInput {
  /** A UUID made once per dialog: a retry after a lost response returns the cancellation already made. */
  cancelToken: string;
  reason: string;
}

export interface CancelResult {
  receipt: Receipt;
  /** True when this request repeated an earlier one (same cancelToken): nothing new happened. */
  replayed: boolean;
}

/** Payment details from the customer's most recent receipt, offered to save typing (D5: never stored on the customer). */
export interface LastPayment {
  paymentMethod: PaymentMethod;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
}

/** Set when the owner explicitly acknowledged an inconsistency that could not be repaired (RECOVERY.md). */
export interface Acknowledged {
  at: string;
  reason: string;
}

/**
 * A receipt file in the archive that the database has no record of: the database is older than the
 * archive (e.g. restored from an older backup). Never moved, changed or deleted.
 */
export interface UnrecordedFile {
  path: string;
  number: number;
  sha256: string;
  acknowledged: Acknowledged | null;
}

/** A committed receipt whose stored original is missing or no longer matches the hash recorded at issue. */
export interface OriginalProblem {
  receiptId: number;
  number: number;
  path: string;
  problem: "missing" | "hash_mismatch";
  /** Which stored document of the receipt: its original, or its cancellation document (Step 8). */
  document: "original" | "cancellation";
  acknowledged: Acknowledged | null;
}

/** A database file in backups/ that holds receipts the live database lacks: the live database is older. */
export interface NewerBackup {
  file: string;
  receiptCount: number;
  highestNumber: number | null;
  nextNumber: number;
}

export interface IntegrityAcknowledgement {
  batch: string;
  at: string;
  reason: string;
  unrecordedFiles: number;
  missingNumbers: number[];
  originals: number;
  counterFrom: number | null;
  counterTo: number | null;
}

/**
 * The state of the data directory, as the startup check found it and as it stands now. While
 * `blocked` is true, issuing receipts and changing the counter are refused (409 data_inconsistent):
 * the data must be restored, or the exact set of problems acknowledged (POST /api/integrity/acknowledge).
 */
export interface IntegrityReport {
  /** When the startup pass (quarantine, recovery, hash check of every original) ran. */
  checkedAt: string;
  receiptsChecked: number;
  /** Files of issues that never committed (left in tmp/issuing/ by a crash), moved aside. */
  quarantined: string[];
  /** Committed receipts whose file was still waiting in tmp/issuing/ (a crash right after commit), now moved into the archive. */
  recovered: string[];
  unrecorded: UnrecordedFile[];
  /**
   * Numbers from the next receipt number up to the highest unrecorded file that have neither a row nor
   * a file: receipts whose record and original are both gone. Acknowledging moves the counter past them.
   */
  missingNumbers: number[];
  problems: OriginalProblem[];
  newerBackups: NewerBackup[];
  /** The live database's figures, for comparison with `newerBackups`. */
  live: { receiptCount: number; highestNumber: number | null; nextNumber: number };
  acknowledgements: IntegrityAcknowledgement[];
  blocked: boolean;
  /** One Hebrew sentence per cause of the block; [] when consistent. */
  blockReasons: string[];
}

/** What the owner confirms: exactly the unacknowledged items the report shows, and why. */
export interface AcknowledgeInput {
  reason: string;
  /** Paths of the unrecorded files being acknowledged. */
  unrecorded: string[];
  missingNumbers: number[];
  /** Receipt ids of the originals being acknowledged as missing or changed. */
  originals: number[];
}

// ---------------------------------------------------------------------------------------------
// Receipts archive (Step 6)
// ---------------------------------------------------------------------------------------------

/** The latest duplicate review of a receipt (D4); "none" when it was never flagged. */
export type DuplicateStatus = "none" | "possible" | "confirmed_duplicate" | "confirmed_distinct";

/**
 * Counts and sums for a group of receipts. Totals rule (D2, D4, I6):
 * - income counts only receipts with counts_in_income = 1 in receipts_view: not cancelled, and not the
 *   non-representative record of a possible/confirmed duplicate pair;
 * - cancelled receipts are listed but never counted;
 * - duplicates that don't count are listed and reported separately.
 * receiptCount = countedCount + cancelledCount + duplicateCount.
 */
export interface ArchiveTotals {
  /** Every listed receipt, whatever its status. */
  receiptCount: number;
  /** Receipts that count in income. */
  countedCount: number;
  /** Sum of the receipts that count in income, in agorot. */
  incomeAgorot: number;
  cancelledCount: number;
  /** Face value of the cancelled receipts (not income). */
  cancelledAgorot: number;
  /** Issued receipts left out of income as the second record of a duplicate pair (D4). */
  duplicateCount: number;
  duplicateAgorot: number;
}

export interface ArchiveYear extends ArchiveTotals {
  year: number;
}

export interface ArchiveMonth extends ArchiveTotals {
  /** 1–12, in the archive's selected year. */
  month: number;
}

export interface ArchiveReceipt extends ReceiptSummary {
  sourceSystem: Receipt["sourceSystem"];
  /** True when the receipt is part of income (see ArchiveTotals). */
  countsInIncome: boolean;
  duplicateStatus: DuplicateStatus;
  duplicateOfId: number | null;
  cancelledAt: string | null;
}

/** The query of GET /api/receipts/archive, as the server understood it. */
export interface ArchiveFilters {
  /** A payment year, or "all" for every year. Defaults to the current year in Israel. */
  year: number | "all";
  /** 1–12 within `year`, or null for the whole year. */
  month: number | null;
  /** Free search: receipt number, customer name (printed or current) or amount. */
  q: string | null;
  /** Payment-date range, inclusive, 'YYYY-MM-DD'. */
  from: string | null;
  to: string | null;
  customerId: number | null;
  status: ReceiptStatus | null;
  method: PaymentMethod | null;
}

/** What the UI sends; anything left out takes its default. */
export type ArchiveQuery = Partial<ArchiveFilters>;

/** GET /api/receipts/archive. Everything is grouped by PAYMENT date (D2). */
export interface ReceiptArchive {
  filters: ArchiveFilters;
  /** The current year in Israel (the default). */
  currentYear: number;
  /**
   * Every year that has receipts, plus the current and the selected year, newest first. The figures
   * apply every filter except the year/month, so they show where matches are.
   */
  years: ArchiveYear[];
  /** The 12 months of the selected year (empty ones included), with every filter except the month. [] for "all". */
  months: ArchiveMonth[];
  /** Matching receipts in the selected period, newest payment first. */
  receipts: ArchiveReceipt[];
  /** Totals of `receipts`. */
  totals: ArchiveTotals;
}

// ---------------------------------------------------------------------------------------------
// Dashboard (Step 9)
// ---------------------------------------------------------------------------------------------

/** A customer's hours that are not on an issued receipt (any month), and where a receipt can start. */
export interface DashboardCustomerHours extends CustomerHoursTotals {
  /** Minutes of those entries that have a rate, so a receipt can be created from them. */
  billableMinutes: number;
  /** Months ('YYYY-MM') that have such entries, newest first. */
  months: string[];
  /**
   * The newest month with entries a receipt can be made from: where the hours page opens its
   * selection. Null when there are none, or the customer is archived (no receipts for archived customers).
   */
  billableMonth: string | null;
}

/**
 * GET /api/dashboard?year=. Read-only. Every money figure is the archive's own calculation
 * (receipt-archive.ts): grouped by PAYMENT date (D2), counting only receipts with counts_in_income = 1
 * (not cancelled, not the second record of a duplicate pair, D4). Hours figures are the work-entries
 * calculations: a calculated value of recorded time, which is neither income nor a debt.
 */
export interface Dashboard {
  /** Today in Israel ('YYYY-MM-DD') and the current month ('YYYY-MM'): "this month/year" refer to them. */
  today: string;
  month: string;
  income: {
    /** Receipts paid in the current month. */
    month: ArchiveTotals;
    /** Receipts paid in the current year. */
    year: ArchiveTotals;
    /** Receipts whose ISSUE date is in the current month, whatever their status: a count, not income. */
    issuedThisMonth: { count: number; cancelledCount: number };
  };
  chart: {
    /** The selected year (default: the current one) and every year that has receipts, newest first. */
    year: number;
    years: number[];
    /** The selected year's 12 months by payment date, empty ones included. */
    months: ArchiveMonth[];
    total: ArchiveTotals;
  };
  hours: {
    /** Every entry worked in the current month, billed or not. */
    month: HoursTotals;
    /** Entries not on an issued receipt, from any month. */
    unbilled: HoursTotals;
    unbilledByCustomer: DashboardCustomerHours[];
  };
  /** The five most recently issued receipts (by issue date), any status. */
  recent: ArchiveReceipt[];
  /** What the archive holds, so the page doesn't imply more than it has. */
  coverage: {
    receiptCount: number;
    /** Receipts imported from earlier systems (source_system other than 'app'). */
    importedCount: number;
    /** The earliest payment date in the archive; null when there are no receipts. */
    firstPaymentDate: string | null;
  };
}

// ---------------------------------------------------------------------------------------------
// Full backups (release hardening)
// ---------------------------------------------------------------------------------------------

/** One full backup folder: database snapshot + archive + assets + manifest (server/domain/full-backup.ts). */
export interface BackupSummary {
  /** Absolute folder path on this computer. */
  path: string;
  name: string;
  createdAt: string;
  /** "auto": made at startup, the newest 10 are kept. "manual": made by the user, never removed. */
  kind: "auto" | "manual";
  receiptCount: number;
  highestNumber: number | null;
  fileCount: number;
  totalBytes: number;
  /** True right after writing (verified); null when only listed. */
  verified: boolean | null;
}

export interface BackupVerification {
  ok: boolean;
  /** Hebrew, one per problem. */
  problems: string[];
  receipts: { count: number; highestNumber: number | null; nextNumber: number; cancellations: number } | null;
  createdAt: string | null;
}

export interface BackupsOverview {
  /** The live data directory. */
  dataDir: string | null;
  /** Where automatic full backups go. */
  autoDir: string | null;
  backups: BackupSummary[];
  /** The automatic daily database snapshots (database only) in backups/. */
  snapshots: { file: string; size: number; modifiedAt: string }[];
  /** Live figures, to compare with a backup. */
  live: { receiptCount: number; highestNumber: number | null; nextNumber: number };
  /** True when a backup may be written to a folder chosen by the user (desktop app). */
  canChooseFolder: boolean;
}

// ---------------------------------------------------------------------------------------------
// Historical receipts and duplicate review (Step 10)
// ---------------------------------------------------------------------------------------------

export type ImportSource = "ypay" | "yeshinvoice" | "invoice4u";

/**
 * A receipt issued earlier in another system, recorded with its original PDF. The PDF is stored as is
 * (read-only, sha256), never re-rendered; the row is append-only like every receipt.
 */
export interface ImportReceiptInput {
  sourceSystem: ImportSource;
  number: number;
  issueDate: string;
  paymentDate: string;
  customerId: number;
  amountAgorot: number;
  withholdingAgorot?: number;
  paymentMethod: PaymentMethod;
  bankCode?: string | null;
  branch?: string | null;
  accountNumber?: string | null;
  paymentReference?: string | null;
  description?: string | null;
  internalNote?: string | null;
  /** The original PDF, base64. */
  pdfBase64: string;
  /** Optional: flag as a possible duplicate of an existing receipt (D4). */
  possibleDuplicateOfId?: number | null;
}

export interface DuplicateReviewInput {
  status: DuplicateStatus;
  /** Required for possible / confirmed_duplicate: the receipt this one duplicates (the one that counts). */
  duplicateOfId?: number | null;
  note?: string | null;
}

export interface DuplicateReview {
  status: DuplicateStatus;
  duplicateOfId: number | null;
  duplicateOfNumber: number | null;
  note: string | null;
  createdAt: string;
}
