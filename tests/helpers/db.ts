import { openDatabase, type DB } from "../../server/db/connection.js";
import { migrate } from "../../server/db/migrate.js";

export function freshDb(): DB {
  const db = openDatabase(":memory:");
  migrate(db);
  return db;
}

const ts = "2026-10-17T10:00:00.000Z";
let seq = 0;

export function addCustomer(db: DB, name = "לקוח לדוגמה"): number {
  const r = db
    .prepare("INSERT INTO customers (name, created_at, updated_at) VALUES (?, ?, ?)")
    .run(name, ts, ts);
  return Number(r.lastInsertRowid);
}

export function nextNumber(db: DB): number {
  return (db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").get() as { next_number: number })
    .next_number;
}

interface ReceiptOverrides {
  series?: string;
  number?: number;
  source_system?: string;
  issue_token?: string | null;
  issue_date?: string;
  payment_date?: string;
  amount_agorot?: number;
  pdf_path?: string;
  payment_method?: string;
  bank_code?: string | null;
  branch?: string | null;
  account_number?: string | null;
  payment_reference?: string | null;
  customer_name?: string;
  customer_snapshot?: string | null;
}

/** Inserts a receipt row directly (bypassing the domain layer) to exercise DB-level rules. */
export function insertReceipt(db: DB, customerId: number, o: ReceiptOverrides = {}): number {
  seq += 1;
  const source = o.source_system ?? "app";
  const isApp = source === "app";
  const row = {
    series: o.series ?? (source === "yeshinvoice" ? "yeshinvoice" : source === "invoice4u" ? "invoice4u" : "main"),
    number: o.number ?? nextNumber(db),
    source_system: source,
    issue_token: o.issue_token !== undefined ? o.issue_token : isApp ? `tok-${seq}` : null,
    template_version: isApp ? 1 : null,
    issue_date: o.issue_date ?? "2026-10-17",
    issued_at: isApp ? ts : null,
    customer_id: customerId,
    customer_name: o.customer_name ?? "לקוח לדוגמה",
    customer_snapshot:
      o.customer_snapshot !== undefined ? o.customer_snapshot : JSON.stringify({ name: o.customer_name ?? "לקוח לדוגמה" }),
    business_snapshot: JSON.stringify({ name: "עסק לדוגמה" }),
    payment_method: o.payment_method ?? "bank_transfer",
    bank_code: o.bank_code ?? null,
    branch: o.branch ?? null,
    account_number: o.account_number ?? null,
    payment_reference: o.payment_reference ?? null,
    payment_date: o.payment_date ?? "2026-10-15",
    amount_agorot: o.amount_agorot ?? 192000,
    pdf_path: o.pdf_path ?? `archive/test-${seq}.pdf`,
    pdf_sha256: "a".repeat(64),
    created_at: ts,
  };
  const r = db
    .prepare(
      `INSERT INTO receipts (series, number, source_system, issue_token, template_version, issue_date, issued_at,
         customer_id, customer_name, customer_snapshot, business_snapshot, payment_method, bank_code, branch, account_number, payment_reference, payment_date, amount_agorot,
         pdf_path, pdf_sha256, created_at)
       VALUES (@series, @number, @source_system, @issue_token, @template_version, @issue_date, @issued_at,
         @customer_id, @customer_name, @customer_snapshot, @business_snapshot, @payment_method, @bank_code, @branch, @account_number, @payment_reference, @payment_date, @amount_agorot,
         @pdf_path, @pdf_sha256, @created_at)`,
    )
    .run(row);
  return Number(r.lastInsertRowid);
}

export function cancel(db: DB, receiptId: number): number {
  seq += 1;
  const r = db
    .prepare(
      `INSERT INTO cancellations (receipt_id, cancel_token, cancel_date, cancelled_at, reason, pdf_path, pdf_sha256, created_at)
       VALUES (?, ?, '2026-10-17', ?, 'טעות בסכום', ?, ?, ?)`,
    )
    .run(receiptId, `cancel-${seq}`, ts, `archive/cancel-${seq}.pdf`, "b".repeat(64), ts);
  return Number(r.lastInsertRowid);
}

export function addWorkEntry(db: DB, customerId: number, minutes = 8 * 60, rateAgorot: number | null = 6000): number {
  const r = db
    .prepare(
      `INSERT INTO work_entries (work_date, customer_id, minutes, description, hourly_rate_agorot, created_at, updated_at)
       VALUES ('2026-10-01', ?, ?, 'אימונים', ?, ?, ?)`,
    )
    .run(customerId, minutes, rateAgorot, ts, ts);
  return Number(r.lastInsertRowid);
}

/** Links an entry with a faithful snapshot (migration 005 refuses any other). */
export function linkWork(db: DB, receiptId: number, workId: number): void {
  const w = db.prepare("SELECT work_date, minutes, hourly_rate_agorot FROM work_entries WHERE id = ?").get(workId) as
    | { work_date: string; minutes: number; hourly_rate_agorot: number | null }
    | undefined;
  if (!w) throw new Error(`work entry ${workId} not found`);
  const rate = w.hourly_rate_agorot ?? 0;
  db.prepare(
    `INSERT INTO receipt_work_entries (receipt_id, work_entry_id, work_date, minutes, hourly_rate_agorot, amount_agorot)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(receiptId, workId, w.work_date, w.minutes, rate, Math.floor((w.minutes * rate + 30) / 60));
}
