import { z } from "zod";
import type { DB } from "../db/connection.js";
import type {
  Customer,
  CustomerInput,
  CustomerMatch,
  CustomerSnapshot,
  CustomerStatusFilter,
} from "../../shared/api-types.js";
import { compareNames } from "../../shared/customer-match.js";
import { isValidEmail } from "../../shared/validation.js";
import { DomainError } from "./errors.js";
import { audit } from "./audit.js";

interface CustomerRow {
  id: number;
  name: string;
  tax_id: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  hourly_rate_agorot: number | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  receipt_count: number;
  work_entry_count: number;
  counted_receipt_count: number | null;
  income_agorot: number | null;
  cancelled_receipt_count: number | null;
  last_payment_date: string | null;
}

/**
 * Receipt totals per customer follow the archive's rule (receipt-archive.ts): income is the sum of
 * receipts with counts_in_income = 1 in receipts_view, so cancelled receipts and the second record of
 * a duplicate pair (D4) are never counted. receipt_count stays "every receipt" for the delete guard.
 */
const SELECT = `
  SELECT c.*,
    (SELECT COUNT(*) FROM receipts r WHERE r.customer_id = c.id) AS receipt_count,
    (SELECT COUNT(*) FROM work_entries w WHERE w.customer_id = c.id) AS work_entry_count,
    rt.counted_receipt_count, rt.income_agorot, rt.cancelled_receipt_count, rt.last_payment_date
  FROM customers c
  LEFT JOIN (
    SELECT customer_id,
      SUM(counts_in_income) AS counted_receipt_count,
      SUM(CASE WHEN counts_in_income = 1 THEN amount_agorot ELSE 0 END) AS income_agorot,
      SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled_receipt_count,
      MAX(CASE WHEN counts_in_income = 1 THEN payment_date END) AS last_payment_date
    FROM receipts_view GROUP BY customer_id
  ) rt ON rt.customer_id = c.id`;

const collator = new Intl.Collator("he");

function toCustomer(r: CustomerRow): Customer {
  return {
    id: r.id,
    name: r.name,
    taxId: r.tax_id,
    email: r.email,
    phone: r.phone,
    address: r.address,
    notes: r.notes,
    hourlyRateAgorot: r.hourly_rate_agorot,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    receiptCount: r.receipt_count,
    workEntryCount: r.work_entry_count,
    countedReceiptCount: r.counted_receipt_count ?? 0,
    incomeAgorot: r.income_agorot ?? 0,
    cancelledReceiptCount: r.cancelled_receipt_count ?? 0,
    lastPaymentDate: r.last_payment_date,
  };
}

export function listCustomers(db: DB, status: CustomerStatusFilter = "active"): Customer[] {
  const where =
    status === "active" ? " WHERE c.archived_at IS NULL" : status === "archived" ? " WHERE c.archived_at IS NOT NULL" : "";
  const rows = db.prepare(SELECT + where).all() as CustomerRow[];
  return rows.map(toCustomer).sort((a, b) => collator.compare(a.name, b.name));
}

export function getCustomer(db: DB, id: number): Customer {
  const row = db.prepare(`${SELECT} WHERE c.id = ?`).get(id) as CustomerRow | undefined;
  if (!row) throw new DomainError("not_found", "הלקוח לא נמצא.", 404);
  return toCustomer(row);
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/** Optional text: trimmed, and "" becomes null so empty fields are stored as NULL. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `עד ${max} תווים`)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

/** Customer phones may be foreign, so this is looser than the business phone check. */
const isPlausiblePhone = (v: string) => /^\+?[\d\s\-()]+$/.test(v) && /^\d{7,15}$/.test(v.replace(/\D/g, ""));

const customerSchema = z.object({
  name: z.string().trim().min(1, "שדה חובה").max(120, "עד 120 תווים"),
  // Free text: foreign and non-standard identifiers are allowed. The UI warns (never blocks) when a
  // 9-digit value fails the Israeli check digit; see israeliIdWarning().
  taxId: optionalText(30),
  email: optionalText(254).refine((v) => v === null || isValidEmail(v), "כתובת אימייל לא תקינה"),
  phone: optionalText(30).refine((v) => v === null || isPlausiblePhone(v), "מספר טלפון לא תקין"),
  address: optionalText(200),
  notes: optionalText(2000),
  hourlyRateAgorot: z
    .number("תעריף לא תקין")
    .int("תעריף לא תקין")
    .positive("התעריף חייב להיות גדול מאפס")
    .max(10_000_00, "תעריף גבוה מדי")
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});

export function parseCustomerInput(body: unknown): CustomerInput {
  const result = customerSchema.safeParse(body);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = String(issue.path[0] ?? "form");
      fields[key] ??= issue.message;
    }
    throw new DomainError("validation", "יש לתקן את השדות המסומנים.", 400, fields);
  }
  return result.data;
}

// ---------------------------------------------------------------------------------------------
// Writes. Each one is a single transaction with its audit event.
// ---------------------------------------------------------------------------------------------

const COLUMNS: Record<keyof CustomerInput, string> = {
  name: "name",
  taxId: "tax_id",
  email: "email",
  phone: "phone",
  address: "address",
  notes: "notes",
  hourlyRateAgorot: "hourly_rate_agorot",
};

export function createCustomer(db: DB, body: unknown): Customer {
  const input = parseCustomerInput(body);
  const now = new Date().toISOString();
  const id = db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO customers (name, tax_id, email, phone, address, notes, hourly_rate_agorot, created_at, updated_at)
         VALUES (@name, @taxId, @email, @phone, @address, @notes, @hourlyRateAgorot, @now, @now)`,
      )
      .run({ ...input, now });
    const newId = Number(r.lastInsertRowid);
    audit(db, "customer", newId, "created");
    return newId;
  })();
  return getCustomer(db, id);
}

/**
 * Edits the customer record only. Issued receipts keep their own snapshot (I11), and work entries
 * keep the rate they were logged with, so neither changes here.
 */
export function updateCustomer(db: DB, id: number, body: unknown): Customer {
  const input = parseCustomerInput(body);
  db.transaction(() => {
    const before = getCustomer(db, id);
    const changed = (Object.keys(COLUMNS) as (keyof CustomerInput)[]).filter((k) => before[k] !== input[k]);
    if (!changed.length) return;
    db.prepare(
      `UPDATE customers SET name = @name, tax_id = @taxId, email = @email, phone = @phone, address = @address,
         notes = @notes, hourly_rate_agorot = @hourlyRateAgorot, updated_at = @now WHERE id = @id`,
    ).run({ ...input, id, now: new Date().toISOString() });
    // Field names only: the audit log records that something changed, not personal values.
    audit(db, "customer", id, "updated", { changed });
  })();
  return getCustomer(db, id);
}

export function setCustomerArchived(db: DB, id: number, archived: boolean): Customer {
  db.transaction(() => {
    const before = getCustomer(db, id);
    if ((before.archivedAt !== null) === archived) return;
    const now = new Date().toISOString();
    db.prepare("UPDATE customers SET archived_at = ?, updated_at = ? WHERE id = ?").run(archived ? now : null, now, id);
    audit(db, "customer", id, archived ? "archived" : "restored");
  })();
  return getCustomer(db, id);
}

/** Hard delete, only for a customer nothing refers to (I13). The DB trigger enforces the same rule. */
export function deleteCustomer(db: DB, id: number): void {
  db.transaction(() => {
    const c = getCustomer(db, id);
    if (c.receiptCount || c.workEntryCount) {
      throw new DomainError(
        "customer_referenced",
        "ללקוח יש קבלות או שעות עבודה, ולכן אי אפשר למחוק אותו. אפשר להעביר אותו לארכיון.",
        409,
      );
    }
    db.prepare("DELETE FROM customers WHERE id = ?").run(id);
    audit(db, "customer", id, "deleted");
  })();
}

// ---------------------------------------------------------------------------------------------
// Duplicate warning and receipt snapshot
// ---------------------------------------------------------------------------------------------

/** Existing customers (archived included) whose name matches. Warning only; never blocks or merges. */
export function findSimilarCustomers(db: DB, name: string, excludeId?: number): CustomerMatch[] {
  if (!name.trim()) return [];
  const rows = db.prepare("SELECT id, name, archived_at FROM customers").all() as {
    id: number;
    name: string;
    archived_at: string | null;
  }[];
  const matches: CustomerMatch[] = [];
  for (const r of rows) {
    if (r.id === excludeId) continue;
    const kind = compareNames(name, r.name);
    if (kind) matches.push({ id: r.id, name: r.name, archived: r.archived_at !== null, kind });
  }
  return matches.sort((a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === "same" ? -1 : 1));
}

/** The customer fields copied onto a receipt when it is issued (step 5). */
export function snapshotCustomer(db: DB, id: number): CustomerSnapshot {
  const c = getCustomer(db, id);
  return { name: c.name, taxId: c.taxId, address: c.address, email: c.email, phone: c.phone };
}
