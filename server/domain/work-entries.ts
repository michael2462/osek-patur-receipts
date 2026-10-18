import { z } from "zod";
import type { DB } from "../db/connection.js";
import type {
  BillingStatusFilter,
  CustomerHoursTotals,
  HoursTotals,
  SameDayInfo,
  WorkEntriesResponse,
  WorkEntry,
  WorkEntryInput,
} from "../../shared/api-types.js";
import { todayInIsrael } from "../../shared/format.js";
import { MAX_ENTRY_MINUTES, entryAmountAgorot, isMonth } from "../../shared/hours.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";

interface EntryRow {
  id: number;
  work_date: string;
  customer_id: number;
  customer_name: string;
  customer_archived_at: string | null;
  minutes: number;
  description: string | null;
  hourly_rate_agorot: number | null;
  billed_receipt_id: number | null;
  billed_receipt_number: number | null;
  ever_billed: number;
  created_at: string;
  updated_at: string;
}

// billed_receipt_id comes from work_entries_view: the link to a receipt that hasn't been cancelled.
const SELECT = `
  SELECT w.id, w.work_date, w.customer_id, c.name AS customer_name, c.archived_at AS customer_archived_at,
    w.minutes, w.description, w.hourly_rate_agorot, w.billed_receipt_id, r.number AS billed_receipt_number,
    EXISTS (SELECT 1 FROM receipt_work_entries l WHERE l.work_entry_id = w.id) AS ever_billed,
    w.created_at, w.updated_at
  FROM work_entries_view w
  JOIN customers c ON c.id = w.customer_id
  LEFT JOIN receipts r ON r.id = w.billed_receipt_id`;

function toEntry(r: EntryRow): WorkEntry {
  return {
    id: r.id,
    workDate: r.work_date,
    customerId: r.customer_id,
    customerName: r.customer_name,
    customerArchived: r.customer_archived_at !== null,
    minutes: r.minutes,
    description: r.description,
    hourlyRateAgorot: r.hourly_rate_agorot,
    amountAgorot: r.hourly_rate_agorot === null ? null : entryAmountAgorot(r.minutes, r.hourly_rate_agorot),
    billedReceiptId: r.billed_receipt_id,
    billedReceiptNumber: r.billed_receipt_number,
    everBilled: r.ever_billed === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getWorkEntry(db: DB, id: number): WorkEntry {
  const row = db.prepare(`${SELECT} WHERE w.id = ?`).get(id) as EntryRow | undefined;
  if (!row) throw new DomainError("not_found", "הרישום לא נמצא.", 404);
  return toEntry(row);
}

// ---------------------------------------------------------------------------------------------
// Listing and totals
// ---------------------------------------------------------------------------------------------

export interface WorkEntryFilter {
  month?: string;
  customerId?: number;
  status?: BillingStatusFilter;
}

function emptyTotals(): HoursTotals {
  return { entryCount: 0, minutes: 0, amountAgorot: 0, unratedMinutes: 0 };
}

function addTo(t: HoursTotals, e: WorkEntry): void {
  t.entryCount += 1;
  t.minutes += e.minutes;
  if (e.amountAgorot === null) t.unratedMinutes += e.minutes;
  else t.amountAgorot += e.amountAgorot;
}

/** Newest first. Totals are sums of the exact per-entry values (minutes, rounded agorot per entry). */
export function listWorkEntries(db: DB, filter: WorkEntryFilter = {}): WorkEntriesResponse {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (filter.month) {
    if (!isMonth(filter.month)) throw new DomainError("validation", "חודש לא תקין.");
    where.push("substr(w.work_date, 1, 7) = @month");
    params.month = filter.month;
  }
  if (filter.status === "billed") where.push("w.billed_receipt_id IS NOT NULL");
  if (filter.status === "unbilled") where.push("w.billed_receipt_id IS NULL");

  const sql = `${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY w.work_date DESC, w.id DESC`;
  const all = (db.prepare(sql).all(params) as EntryRow[]).map(toEntry);

  const byCustomer = new Map<number, CustomerHoursTotals>();
  for (const e of all) {
    let t = byCustomer.get(e.customerId);
    if (!t) {
      t = { customerId: e.customerId, customerName: e.customerName, archived: e.customerArchived, ...emptyTotals() };
      byCustomer.set(e.customerId, t);
    }
    addTo(t, e);
  }

  const entries = filter.customerId ? all.filter((e) => e.customerId === filter.customerId) : all;
  const totals = emptyTotals();
  for (const e of entries) addTo(totals, e);

  return {
    entries,
    totals,
    byCustomer: [...byCustomer.values()].sort((a, b) => b.minutes - a.minutes || a.customerName.localeCompare(b.customerName, "he")),
  };
}

/** Other entries for the same customer and day; the UI shows a gentle note, never a block. */
export function sameDayInfo(db: DB, customerId: number, workDate: string, excludeId?: number): SameDayInfo {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(minutes), 0) AS m FROM work_entries
       WHERE customer_id = ? AND work_date = ? AND id IS NOT ?`,
    )
    .get(customerId, workDate, excludeId ?? null) as { n: number; m: number };
  return { entryCount: row.n, minutes: row.m };
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

const entrySchema = z.object({
  workDate: z
    .string("שדה חובה")
    .regex(/^\d{4}-\d{2}-\d{2}$/, "תאריך לא תקין")
    .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), "תאריך לא תקין")
    .refine((d) => d >= "2000-01-01", "תאריך לא תקין")
    .refine((d) => d <= todayInIsrael(), "אי אפשר לרשום שעות לתאריך עתידי"),
  customerId: z.number("יש לבחור לקוח").int("יש לבחור לקוח").positive("יש לבחור לקוח"),
  minutes: z
    .number("יש להזין שעות")
    .int("משך חייב להיות במספר שלם של דקות")
    .min(1, "יש להזין שעות")
    .max(MAX_ENTRY_MINUTES, "רישום אחד הוא יום עבודה אחד: עד 24 שעות"),
  description: z
    .string()
    .trim()
    .max(500, "עד 500 תווים")
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
  hourlyRateAgorot: z
    .number("תעריף לא תקין")
    .int("תעריף לא תקין")
    .positive("התעריף חייב להיות גדול מאפס")
    .max(10_000_00, "תעריף גבוה מדי")
    .nullable()
    .optional(),
});

type ParsedEntry = z.output<typeof entrySchema>;

function parseEntry(body: unknown): ParsedEntry {
  const result = entrySchema.safeParse(body);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) fields[String(issue.path[0] ?? "form")] ??= issue.message;
    throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
  }
  return result.data;
}

function customerState(db: DB, id: number) {
  const c = db.prepare("SELECT archived_at, hourly_rate_agorot FROM customers WHERE id = ?").get(id) as
    | { archived_at: string | null; hourly_rate_agorot: number | null }
    | undefined;
  if (!c) throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, { customerId: "הלקוח לא נמצא" });
  return c;
}

const ARCHIVED = () =>
  new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, {
  customerId: "הלקוח בארכיון. יש להחזיר אותו מהארכיון כדי לרשום לו שעות.",
});

const LOCKED = () =>
  new DomainError("entry_locked", "הרישום כלול בקבלה שהופקה ולכן נעול. ביטול הקבלה ישחרר אותו.", 409);

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

/**
 * The rate is a snapshot: omitted → the customer's current default is copied onto the entry;
 * later changes to that default never reach this entry.
 */
export function createWorkEntry(db: DB, body: unknown): WorkEntry {
  const input = parseEntry(body);
  const id = db.transaction(() => {
    const c = customerState(db, input.customerId);
    if (c.archived_at) throw ARCHIVED();
    const rate = input.hourlyRateAgorot === undefined ? c.hourly_rate_agorot : input.hourlyRateAgorot;
    const now = new Date().toISOString();
    const r = db
      .prepare(
        `INSERT INTO work_entries (work_date, customer_id, minutes, description, hourly_rate_agorot, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.workDate, input.customerId, input.minutes, input.description, rate, now, now);
    const newId = Number(r.lastInsertRowid);
    audit(db, "work_entry", newId, "created");
    return newId;
  })();
  return getWorkEntry(db, id);
}

const FIELD_COLUMNS = {
  workDate: "work_date",
  customerId: "customer_id",
  minutes: "minutes",
  description: "description",
  hourlyRateAgorot: "hourly_rate_agorot",
} as const;

/** Only unbilled entries can change (the DB trigger enforces the same rule). */
export function updateWorkEntry(db: DB, id: number, body: unknown): WorkEntry {
  const input = parseEntry(body);
  db.transaction(() => {
    const before = getWorkEntry(db, id);
    if (before.billedReceiptId) throw LOCKED();
    if (input.customerId !== before.customerId && customerState(db, input.customerId).archived_at) throw ARCHIVED();
    const next: WorkEntryInput & { hourlyRateAgorot: number | null } = {
      ...input,
      hourlyRateAgorot: input.hourlyRateAgorot === undefined ? before.hourlyRateAgorot : input.hourlyRateAgorot,
    };
    const changed = (Object.keys(FIELD_COLUMNS) as (keyof typeof FIELD_COLUMNS)[]).filter((k) => before[k] !== next[k]);
    if (!changed.length) return;
    db.prepare(
      `UPDATE work_entries SET work_date = ?, customer_id = ?, minutes = ?, description = ?, hourly_rate_agorot = ?,
         updated_at = ? WHERE id = ?`,
    ).run(next.workDate, next.customerId, next.minutes, next.description, next.hourlyRateAgorot, new Date().toISOString(), id);
    audit(db, "work_entry", id, "updated", { changed });
  })();
  return getWorkEntry(db, id);
}

/** Entries that were ever on a receipt stay for the record (even after cancellation); others can go. */
export function deleteWorkEntry(db: DB, id: number): void {
  db.transaction(() => {
    const e = getWorkEntry(db, id);
    if (e.billedReceiptId) throw LOCKED();
    if (e.everBilled) {
      throw new DomainError(
        "entry_history",
        "הרישום הופיע בקבלה שבוטלה, ולכן נשמר להיסטוריה ואי אפשר למחוק אותו. אפשר לערוך אותו.",
        409,
      );
    }
    db.prepare("DELETE FROM work_entries WHERE id = ?").run(id);
    audit(db, "work_entry", id, "deleted");
  })();
}
