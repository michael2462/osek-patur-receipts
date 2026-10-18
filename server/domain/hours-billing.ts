/**
 * Billing hours on a receipt (Step 7, I12). Two kinds of helpers:
 *
 *   - Pure text and arithmetic over ReceiptHoursLine[]: totals, the shared month and the suggested
 *     description ("אימוני קרוספיט, ספטמבר 2026, 32 שעות"). No DB, easy to unit test.
 *   - `billableEntries`: the one validation that check, preview and issue all run. Every id must
 *     exist, belong to the receipt's customer, be unbilled (per work_entries_view.billed_receipt_id,
 *     which ignores links to cancelled receipts) and have a rate. The DB triggers enforce the same
 *     rules again at insert; this layer exists to answer in Hebrew and before any number is used.
 *
 * Money is integer agorot and time is integer minutes; a line amount is entryAmountAgorot(minutes, rate)
 * and totals are sums of line amounts (never rate × total minutes).
 */
import type { DB } from "../db/connection.js";
import type { HoursDraft, ReceiptHoursLine } from "../../shared/api-types.js";
import { formatDate } from "../../shared/format.js";
import { entryAmountAgorot, formatHours, monthLabel } from "../../shared/hours.js";
import { DomainError } from "./errors.js";

/** Most hours one receipt may bill: a guard against a runaway selection, not a business rule. */
export const MAX_WORK_ENTRIES_PER_RECEIPT = 500;

// ---------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------

/** 1920 → "32", 1950 → "32:30": whole hours stay whole, anything else is H:MM. */
export function hoursText(minutes: number): string {
  return minutes % 60 === 0 ? String(minutes / 60) : formatHours(minutes);
}

const monthOnly = new Intl.DateTimeFormat("he-IL", { month: "long", timeZone: "UTC" });

/**
 * A label for the months a set of entries spans: one month → "ספטמבר 2026"; several in one year →
 * "ספטמבר–אוקטובר 2026"; across years → "דצמבר 2025–ינואר 2026". null for no months.
 */
export function monthRangeLabel(months: string[]): string | null {
  const sorted = [...new Set(months)].sort();
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (first === undefined || last === undefined) return null;
  if (first === last) return monthLabel(first);
  if (first.slice(0, 4) === last.slice(0, 4)) {
    return `${monthOnly.format(new Date(`${first}-01T00:00:00Z`))}–${monthOnly.format(new Date(`${last}-01T00:00:00Z`))} ${first.slice(0, 4)}`;
  }
  return `${monthLabel(first)}–${monthLabel(last)}`;
}

/** The most frequent non-empty description (first seen wins a tie), or the generic "שעות עבודה". */
export function commonDescription(descriptions: (string | null | undefined)[]): string {
  const counts = new Map<string, number>();
  for (const d of descriptions) {
    const text = d?.trim();
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [text, n] of counts) {
    if (n > bestCount) [best, bestCount] = [text, n];
  }
  return best ?? "שעות עבודה";
}

/** "<description>, <month label>, <hours> שעות" — the receipt's free-text description, ready to edit. */
export function suggestedDescription(lines: Pick<ReceiptHoursLine, "workDate" | "minutes" | "description">[]): string {
  const minutes = lines.reduce((sum, l) => sum + l.minutes, 0);
  const month = monthRangeLabel(lines.map((l) => l.workDate.slice(0, 7)));
  return [commonDescription(lines.map((l) => l.description)), month, `${hoursText(minutes)} שעות`].filter(Boolean).join(", ");
}

export interface HoursSummary {
  entryCount: number;
  minutes: number;
  amountAgorot: number;
  month: string | null;
  suggestedDescription: string;
}

/** Totals are sums of the per-line amounts; `month` is set only when every line shares one. */
export function summarize(lines: ReceiptHoursLine[]): HoursSummary {
  const months = new Set(lines.map((l) => l.workDate.slice(0, 7)));
  return {
    entryCount: lines.length,
    minutes: lines.reduce((sum, l) => sum + l.minutes, 0),
    amountAgorot: lines.reduce((sum, l) => sum + l.amountAgorot, 0),
    month: months.size === 1 ? [...months][0]! : null,
    suggestedDescription: lines.length ? suggestedDescription(lines) : "",
  };
}

// ---------------------------------------------------------------------------------------------
// Loading and validation
// ---------------------------------------------------------------------------------------------

interface EntryRow {
  id: number;
  work_date: string;
  customer_id: number;
  minutes: number;
  description: string | null;
  hourly_rate_agorot: number | null;
  billed_receipt_id: number | null;
  billed_receipt_number: number | null;
}

/** The requested entries in date order, with their current billing state. Missing ids are simply absent. */
function loadEntries(db: DB, ids: number[]): EntryRow[] {
  if (!ids.length) return [];
  const marks = ids.map(() => "?").join(",");
  return db
    .prepare(
      `SELECT w.id, w.work_date, w.customer_id, w.minutes, w.description, w.hourly_rate_agorot,
              w.billed_receipt_id, r.number AS billed_receipt_number
       FROM work_entries_view w
       LEFT JOIN receipts r ON r.id = w.billed_receipt_id
       WHERE w.id IN (${marks})
       ORDER BY w.work_date, w.id`,
    )
    .all(...ids) as EntryRow[];
}

function toLine(r: EntryRow, rate: number): ReceiptHoursLine {
  return {
    workEntryId: r.id,
    workDate: r.work_date,
    minutes: r.minutes,
    hourlyRateAgorot: rate,
    amountAgorot: entryAmountAgorot(r.minutes, rate),
    description: r.description,
  };
}

type Problem = { code: "hours_not_found" | "hours_other_customer" | "hours_already_billed" | "hours_unrated"; reason: string };

/** Why an entry can't go on this customer's receipt right now, or null when it can. */
function problemFor(r: EntryRow | undefined, id: number, customerId: number): Problem | null {
  if (!r) return { code: "hours_not_found", reason: `רישום שעות ${id} לא נמצא (אולי נמחק).` };
  if (r.customer_id !== customerId) return { code: "hours_other_customer", reason: `הרישום מ־${formatDate(r.work_date)} שייך ללקוח אחר.` };
  if (r.billed_receipt_id !== null) {
    return { code: "hours_already_billed", reason: `הרישום מ־${formatDate(r.work_date)} כבר חויב בקבלה ${r.billed_receipt_number ?? r.billed_receipt_id}.` };
  }
  if (r.hourly_rate_agorot === null) return { code: "hours_unrated", reason: `לרישום מ־${formatDate(r.work_date)} אין תעריף שעתי, ולכן אי אפשר לחייב אותו.` };
  return null;
}

/**
 * The lines a receipt for `customerId` would bill for `ids`, or the first problem as a DomainError:
 * 409 hours_already_billed / hours_other_customer / hours_not_found, 400 hours_unrated. Run once when
 * checking and again inside the issue transaction, where the issue lock and BEGIN IMMEDIATE make the
 * answer final.
 */
export function billableEntries(db: DB, customerId: number, ids: number[]): ReceiptHoursLine[] {
  if (!ids.length) return [];
  const rows = new Map(loadEntries(db, ids).map((r) => [r.id, r]));
  const lines: ReceiptHoursLine[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    const problem = problemFor(row, id, customerId);
    if (problem) {
      throw new DomainError(problem.code, `${problem.reason} הקבלה לא הופקה.`, problem.code === "hours_unrated" ? 400 : 409, {
        workEntryIds: problem.reason,
      });
    }
    lines.push(toLine(row!, row!.hourly_rate_agorot!));
  }
  lines.sort((a, b) => a.workDate.localeCompare(b.workDate) || a.workEntryId - b.workEntryId);
  return lines;
}

/**
 * The prefill for the form: every entry that can be billed, plus the ones that can't with their
 * reason, so the UI shows exactly what will be sent. Never throws for a bad entry.
 */
export function hoursDraft(db: DB, customerId: number, ids: number[]): HoursDraft {
  const customer = db.prepare("SELECT name FROM customers WHERE id = ?").get(customerId) as { name: string } | undefined;
  if (!customer) throw new DomainError("not_found", "הלקוח לא נמצא.", 404);
  const rows = new Map(loadEntries(db, ids).map((r) => [r.id, r]));
  const lines: ReceiptHoursLine[] = [];
  const problems: HoursDraft["problems"] = [];
  for (const id of ids) {
    const row = rows.get(id);
    const problem = problemFor(row, id, customerId);
    if (problem) problems.push({ workEntryId: id, reason: problem.reason });
    else lines.push(toLine(row!, row!.hourly_rate_agorot!));
  }
  lines.sort((a, b) => a.workDate.localeCompare(b.workDate) || a.workEntryId - b.workEntryId);
  return { customerId, customerName: customer.name, entries: lines, ...summarize(lines), problems };
}

/** Parses "1,2,3" from a query string: positive integers, de-duplicated, at most MAX_WORK_ENTRIES_PER_RECEIPT. */
export function parseIdList(raw: string | undefined): number[] {
  if (!raw || !raw.trim()) return [];
  const ids = new Set<number>();
  for (const part of raw.split(",")) {
    const text = part.trim();
    if (!text) continue;
    const id = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(id) || id <= 0) {
      throw new DomainError("validation", "רשימת רישומי השעות אינה תקינה.", 400, { workEntryIds: "רשימת רישומי השעות אינה תקינה." });
    }
    ids.add(id);
  }
  if (ids.size > MAX_WORK_ENTRIES_PER_RECEIPT) {
    throw new DomainError("validation", `אפשר לחייב עד ${MAX_WORK_ENTRIES_PER_RECEIPT} רישומים בקבלה אחת.`, 400, {
      workEntryIds: `עד ${MAX_WORK_ENTRIES_PER_RECEIPT} רישומים`,
    });
  }
  return [...ids];
}

// ---------------------------------------------------------------------------------------------
// Links on an issued receipt
// ---------------------------------------------------------------------------------------------

/** Inserts the snapshot rows; the DB triggers refuse double billing, another customer or a cancelled receipt. */
export function linkWorkEntries(db: DB, receiptId: number, lines: ReceiptHoursLine[]): void {
  const insert = db.prepare(
    `INSERT INTO receipt_work_entries (receipt_id, work_entry_id, work_date, minutes, hourly_rate_agorot, amount_agorot, description)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const l of lines) insert.run(receiptId, l.workEntryId, l.workDate, l.minutes, l.hourlyRateAgorot, l.amountAgorot, l.description);
}

/** The snapshot stored at issue, in date order; [] for a receipt without hours. */
export function receiptWorkEntries(db: DB, receiptId: number): ReceiptHoursLine[] {
  const rows = db
    .prepare(
      `SELECT work_entry_id, work_date, minutes, hourly_rate_agorot, amount_agorot, description
       FROM receipt_work_entries WHERE receipt_id = ? ORDER BY work_date, work_entry_id`,
    )
    .all(receiptId) as {
    work_entry_id: number;
    work_date: string;
    minutes: number;
    hourly_rate_agorot: number;
    amount_agorot: number;
    description: string | null;
  }[];
  return rows.map((r) => ({
    workEntryId: r.work_entry_id,
    workDate: r.work_date,
    minutes: r.minutes,
    hourlyRateAgorot: r.hourly_rate_agorot,
    amountAgorot: r.amount_agorot,
    description: r.description,
  }));
}
