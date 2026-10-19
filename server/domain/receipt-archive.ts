/**
 * The receipts archive (Step 6): year → month by PAYMENT date (D2), search, filters and totals.
 * Read-only: nothing here writes to the database or the file store.
 *
 * Totals rule (do not change without the plan; the dashboard in Step 9 follows the same one):
 * - Income counts only receipts with counts_in_income = 1 in receipts_view, i.e. receipts that are
 *   not cancelled (no cancellations row, I6) and are not the non-representative record of a
 *   possible/confirmed duplicate pair (D4).
 * - Cancelled receipts stay in the list (status "cancelled") and are reported separately
 *   (cancelledCount / cancelledAgorot), never as income.
 * - Issued receipts left out as the second record of a duplicate pair are reported separately too
 *   (duplicateCount / duplicateAgorot).
 * - Drafts are never stored and quarantined files are not rows, so neither can appear here.
 * Money is integer agorot throughout; sums are exact.
 */
import type { DB } from "../db/connection.js";
import type {
  ArchiveFilters,
  ArchiveMonth,
  ArchiveReceipt,
  ArchiveTotals,
  ArchiveYear,
  DuplicateStatus,
  Receipt,
  ReceiptArchive,
  ReceiptStatus,
} from "../../shared/api-types.js";
import { normalizeName } from "../../shared/customer-match.js";
import { parseMoney, todayInIsrael } from "../../shared/format.js";
import { PAYMENT_METHODS, type PaymentMethod } from "../../shared/payment-methods.js";
import { DomainError } from "./errors.js";

const STATUSES: ReceiptStatus[] = ["issued", "cancelled"];
const MAX_QUERY_LENGTH = 100;
export const MIN_YEAR = 1970;
export const MAX_YEAR = 2100;

// ---------------------------------------------------------------------------------------------
// Query parsing: anything malformed is a 400 with a message per parameter, never a 500
// ---------------------------------------------------------------------------------------------

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** Query-string values arrive as strings; a repeated parameter arrives as an array and is refused. */
function text(raw: Record<string, unknown>, key: string, fields: Record<string, string>): string | null {
  const v = raw[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") {
    fields[key] = "הפרמטר הופיע יותר מפעם אחת או שאינו תקין";
    return null;
  }
  const t = v.trim();
  return t === "" ? null : t;
}

/**
 * Turns the raw query string into filters. Empty values mean "not set". Defaults: the current year
 * in Israel, the whole year, no other filter.
 */
export function parseArchiveQuery(raw: Record<string, unknown>, now = new Date()): ArchiveFilters {
  const fields: Record<string, string> = {};
  const currentYear = Number(todayInIsrael(now).slice(0, 4));

  let year: number | "all" = currentYear;
  const yearText = text(raw, "year", fields);
  if (yearText === "all") year = "all";
  else if (yearText !== null) {
    const y = Number(yearText);
    if (!/^\d{4}$/.test(yearText) || y < MIN_YEAR || y > MAX_YEAR) fields.year = "שנה לא תקינה";
    else year = y;
  }

  let month: number | null = null;
  const monthText = text(raw, "month", fields);
  if (monthText !== null) {
    const m = Number(monthText);
    if (!/^\d{1,2}$/.test(monthText) || m < 1 || m > 12) fields.month = "חודש לא תקין (1–12)";
    else if (year === "all") fields.month = "אפשר לבחור חודש רק בתוך שנה מסוימת";
    else month = m;
  }

  const q = text(raw, "q", fields);
  if (q !== null && q.length > MAX_QUERY_LENGTH) fields.q = `עד ${MAX_QUERY_LENGTH} תווים`;

  const from = text(raw, "from", fields);
  if (from !== null && !isIsoDate(from)) fields.from = "תאריך לא תקין";
  const to = text(raw, "to", fields);
  if (to !== null && !isIsoDate(to)) fields.to = "תאריך לא תקין";
  if (from && to && !fields.from && !fields.to && from > to) fields.to = "תאריך הסיום מוקדם מתאריך ההתחלה";

  let customerId: number | null = null;
  const customerText = text(raw, "customerId", fields);
  if (customerText !== null) {
    const id = Number(customerText);
    if (!/^\d+$/.test(customerText) || !Number.isSafeInteger(id) || id <= 0) fields.customerId = "לקוח לא תקין";
    else customerId = id;
  }

  const statusText = text(raw, "status", fields);
  const status = statusText === null ? null : (STATUSES.find((s) => s === statusText) ?? null);
  if (statusText !== null && status === null) fields.status = "סטטוס לא תקין";

  const methodText = text(raw, "method", fields);
  const method = methodText === null ? null : (PAYMENT_METHODS.find((m) => m === methodText) ?? null);
  if (methodText !== null && method === null) fields.method = "אמצעי תשלום לא תקין";

  if (Object.keys(fields).length) {
    throw new DomainError("validation", "פרמטרי החיפוש בארכיון אינם תקינים.", 400, fields);
  }
  return { year, month, q, from, to, customerId, status, method };
}

// ---------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------

interface ArchiveRow {
  id: number;
  number: number;
  source_system: Receipt["sourceSystem"];
  issue_date: string;
  payment_date: string;
  customer_id: number;
  customer_name: string;
  current_customer_name: string;
  amount_agorot: number;
  payment_method: PaymentMethod;
  status: ReceiptStatus;
  counts_in_income: 0 | 1;
  duplicate_status: DuplicateStatus;
  duplicate_of_id: number | null;
  cancelled_at: string | null;
}

/**
 * One search box for three things; a receipt matches if any of them does:
 * - receipt number: the digits typed appear in the number ("800005", "8000");
 * - amount: the text is an amount ("3200", "3,200.50", "₪ 3,200.00") equal to the receipt's;
 * - customer: the name printed on the receipt, or the customer's current name, contains the text,
 *   ignoring case, niqqud, final letters, quotes and בע"מ (shared/customer-match.ts).
 */
export function receiptMatcher(q: string): (r: Pick<ArchiveRow, "number" | "amount_agorot" | "customer_name" | "current_customer_name">) => boolean {
  const digits = /^\d+$/.test(q) ? q : null;
  const amount = parseMoney(q);
  const name = normalizeName(q);
  const normalized = new Map<string, string>();
  const norm = (s: string) => {
    let n = normalized.get(s);
    if (n === undefined) normalized.set(s, (n = normalizeName(s)));
    return n;
  };
  return (r) =>
    (digits !== null && String(r.number).includes(digits)) ||
    (amount !== null && r.amount_agorot === amount) ||
    (name !== "" && (norm(r.customer_name).includes(name) || norm(r.current_customer_name).includes(name)));
}

// ---------------------------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------------------------

export function emptyTotals(): ArchiveTotals {
  return {
    receiptCount: 0,
    countedCount: 0,
    incomeAgorot: 0,
    cancelledCount: 0,
    cancelledAgorot: 0,
    duplicateCount: 0,
    duplicateAgorot: 0,
  };
}

/** Adds one receipt to a group, following the totals rule at the top of this file. */
function add(t: ArchiveTotals, r: Pick<ArchiveRow, "status" | "counts_in_income" | "amount_agorot">): void {
  t.receiptCount += 1;
  if (r.counts_in_income === 1) {
    t.countedCount += 1;
    t.incomeAgorot += r.amount_agorot;
  } else if (r.status === "cancelled") {
    t.cancelledCount += 1;
    t.cancelledAgorot += r.amount_agorot;
  } else {
    t.duplicateCount += 1;
    t.duplicateAgorot += r.amount_agorot;
  }
}

function toArchiveReceipt(r: ArchiveRow): ArchiveReceipt {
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
    sourceSystem: r.source_system,
    countsInIncome: r.counts_in_income === 1,
    duplicateStatus: r.duplicate_status,
    duplicateOfId: r.duplicate_of_id,
    cancelledAt: r.cancelled_at,
  };
}

/**
 * The most recently issued receipts (by issue date, then number), whatever their status: the
 * dashboard's "recent" list. Same row shape as the archive, so the status reads the same way.
 */
export function listRecentReceipts(db: DB, limit: number): ArchiveReceipt[] {
  const rows = db
    .prepare(
      `SELECT v.id, v.number, v.source_system, v.issue_date, v.payment_date, v.customer_id, v.customer_name,
              cu.name AS current_customer_name, v.amount_agorot, v.payment_method, v.status, v.counts_in_income,
              v.duplicate_status, v.duplicate_of_id, v.cancelled_at
       FROM receipts_view v JOIN customers cu ON cu.id = v.customer_id
       ORDER BY v.issue_date DESC, v.number DESC, v.id DESC
       LIMIT ?`,
    )
    .all(limit) as ArchiveRow[];
  return rows.map(toArchiveReceipt);
}

// ---------------------------------------------------------------------------------------------
// The archive
// ---------------------------------------------------------------------------------------------

/**
 * Receipts for the selected period and filters, plus year and month figures for navigation.
 * Volumes are personal (hundreds a year), so the SQL narrows by the simple filters and the search,
 * grouping and totals run in one pass here, where Hebrew name normalisation is available.
 */
export function getReceiptArchive(db: DB, filters: ArchiveFilters, now = new Date()): ReceiptArchive {
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (filters.customerId !== null) (where.push("v.customer_id = @customerId"), (params.customerId = filters.customerId));
  if (filters.status !== null) (where.push("v.status = @status"), (params.status = filters.status));
  if (filters.method !== null) (where.push("v.payment_method = @method"), (params.method = filters.method));
  if (filters.from !== null) (where.push("v.payment_date >= @from"), (params.from = filters.from));
  if (filters.to !== null) (where.push("v.payment_date <= @to"), (params.to = filters.to));

  let rows = db
    .prepare(
      `SELECT v.id, v.number, v.source_system, v.issue_date, v.payment_date, v.customer_id, v.customer_name,
              cu.name AS current_customer_name, v.amount_agorot, v.payment_method, v.status, v.counts_in_income,
              v.duplicate_status, v.duplicate_of_id, v.cancelled_at
       FROM receipts_view v JOIN customers cu ON cu.id = v.customer_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY v.payment_date DESC, v.number DESC, v.id DESC`,
    )
    .all(params) as ArchiveRow[];
  if (filters.q !== null) rows = rows.filter(receiptMatcher(filters.q));

  const currentYear = Number(todayInIsrael(now).slice(0, 4));

  // Years: every year that has any receipt (so navigation doesn't jump around while filtering),
  // plus the current and the selected year; figures are for the filtered receipts.
  const yearSet = new Set<number>(
    (db.prepare("SELECT DISTINCT CAST(substr(payment_date, 1, 4) AS INTEGER) FROM receipts").pluck().all() as number[]),
  );
  yearSet.add(currentYear);
  if (filters.year !== "all") yearSet.add(filters.year);
  const years = new Map<number, ArchiveYear>(
    [...yearSet].sort((a, b) => b - a).map((year) => [year, { year, ...emptyTotals() }]),
  );

  const months: ArchiveMonth[] =
    filters.year === "all" ? [] : Array.from({ length: 12 }, (_, i) => ({ month: i + 1, ...emptyTotals() }));

  const receipts: ArchiveReceipt[] = [];
  const totals = emptyTotals();
  for (const r of rows) {
    const year = Number(r.payment_date.slice(0, 4));
    const month = Number(r.payment_date.slice(5, 7));
    add(years.get(year)!, r);
    if (filters.year !== year && filters.year !== "all") continue;
    if (filters.year !== "all") add(months[month - 1]!, r);
    if (filters.month !== null && filters.month !== month) continue;
    add(totals, r);
    receipts.push(toArchiveReceipt(r));
  }

  return { filters, currentYear, years: [...years.values()], months, receipts, totals };
}
