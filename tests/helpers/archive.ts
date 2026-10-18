import type { DB } from "../../server/db/connection.js";
import { addCustomer, cancel, insertReceipt } from "./db.js";

/** Appends a duplicate review (D4, I7); the latest row per receipt wins. */
export function flagDuplicate(
  db: DB,
  receiptId: number,
  duplicateOfId: number | null,
  status: "none" | "possible" | "confirmed_duplicate" | "confirmed_distinct" = "possible",
): void {
  db.prepare(
    "INSERT INTO duplicate_reviews (receipt_id, duplicate_of_id, status, note, created_at) VALUES (?, ?, ?, NULL, ?)",
  ).run(receiptId, duplicateOfId, status, "2026-10-17T10:00:00.000Z");
}

/**
 * A fictional archive across two past years, with a cancelled receipt, a possible duplicate and an
 * imported (YeshInvoice) receipt. Rows are inserted directly; their files are not needed here.
 *
 *   #800005  דנה כהן            2024-03-10  ₪ 1,500.00  bank_transfer
 *   #800006  דנה כהן            2025-01-05  ₪ 3,200.00  bit
 *   #800007  סטודיו אור בע"מ     2025-01-20  ₪ 3,200.50  cash
 *   #800008  סטודיו אור בע"מ     2025-02-14  ₪   980.00  bank_transfer   cancelled
 *   #800009  Acme Ltd           2025-02-28  ₪ 2,000.00  cheque
 *   #800010  Acme Ltd           2025-03-01  ₪ 2,000.00  cheque          possible duplicate of #800009
 *   #800011  דנה כהן            2025-12-31  ₪   450.00  paybox
 *   #3001    סטודיו אור בע"מ     2025-06-15  ₪ 1,200.00  bank_transfer   imported (yeshinvoice)
 */
export function seedArchive(db: DB) {
  const dana = addCustomer(db, "דנה כהן");
  const studio = addCustomer(db, 'סטודיו אור בע"מ');
  const acme = addCustomer(db, "Acme Ltd");
  const empty = addCustomer(db, "לקוח בלי קבלות");

  const r = (customerId: number, customer_name: string, payment_date: string, amount_agorot: number, payment_method: string) =>
    insertReceipt(db, customerId, { customer_name, payment_date, amount_agorot, payment_method, issue_date: "2026-10-17" });

  const ids = {
    r800005: r(dana, "דנה כהן", "2024-03-10", 150_000, "bank_transfer"),
    r800006: r(dana, "דנה כהן", "2025-01-05", 320_000, "bit"),
    r800007: r(studio, 'סטודיו אור בע"מ', "2025-01-20", 320_050, "cash"),
    r800008: r(studio, 'סטודיו אור בע"מ', "2025-02-14", 98_000, "bank_transfer"),
    r800009: r(acme, "Acme Ltd", "2025-02-28", 200_000, "cheque"),
    r800010: r(acme, "Acme Ltd", "2025-03-01", 200_000, "cheque"),
    r800011: r(dana, "דנה כהן", "2025-12-31", 45_000, "paybox"),
    r3001: insertReceipt(db, studio, {
      source_system: "yeshinvoice",
      number: 3001,
      customer_name: 'סטודיו אור בע"מ',
      payment_date: "2025-06-15",
      issue_date: "2025-06-15",
      amount_agorot: 120_000,
    }),
  };
  cancel(db, ids.r800008);
  flagDuplicate(db, ids.r800010, ids.r800009, "possible");
  return { customers: { dana, studio, acme, empty }, ids };
}
