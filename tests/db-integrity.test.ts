import { describe, it, expect, beforeEach } from "vitest";
import type { DB } from "../server/db/connection.js";
import { listMigrations, migrate, currentVersion } from "../server/db/migrate.js";
import { PAYMENT_METHODS, allowedFields } from "../shared/payment-methods.js";
import { freshDb, addCustomer, insertReceipt, nextNumber, cancel, addWorkEntry, linkWork } from "./helpers/db.js";

let db: DB;
let customer: number;

beforeEach(() => {
  db = freshDb();
  customer = addCustomer(db);
});

describe("migrations", () => {
  it("applies all migrations and is idempotent", () => {
    expect(currentVersion(db)).toBe(listMigrations().at(-1)!.version);
    expect(migrate(db)).toEqual([]);
  });

  it("seeds empty settings (no personal data in source) and the D1 counter", () => {
    expect(nextNumber(db)).toBe(800005);
    const s = db.prepare("SELECT business_name, id_label, business_id, email FROM settings").get();
    expect(s).toEqual({ business_name: "", id_label: "עוסק פטור", business_id: "", email: "" });
  });
});

describe("numbering (I1, I2, I3)", () => {
  it("assigns 800005 first and advances the counter in the same insert", () => {
    insertReceipt(db, customer);
    expect(db.prepare("SELECT number FROM receipts").pluck().all()).toEqual([800005]);
    expect(nextNumber(db)).toBe(800006);
    insertReceipt(db, customer);
    expect(nextNumber(db)).toBe(800007);
  });

  it("rejects skipping or reusing a number for app receipts", () => {
    expect(() => insertReceipt(db, customer, { number: 800006 })).toThrow(/next number/);
    insertReceipt(db, customer);
    expect(() => insertReceipt(db, customer, { number: 800005 })).toThrow(/next number/);
  });

  it("rejects two receipts with the same series and number", () => {
    insertReceipt(db, customer, { source_system: "ypay", number: 800002 });
    expect(() => insertReceipt(db, customer, { source_system: "ypay", number: 800002 })).toThrow(/UNIQUE/);
  });

  it("keeps imported main-series numbers below the app counter", () => {
    insertReceipt(db, customer, { source_system: "ypay", number: 800004, issue_date: "2026-10-14" });
    expect(() => insertReceipt(db, customer, { source_system: "ypay", number: 800005 })).toThrow(/below the app counter/);
  });

  it("allows other series to have their own numbers", () => {
    insertReceipt(db, customer, { source_system: "yeshinvoice", number: 1, issue_date: "2025-08-04" });
    insertReceipt(db, customer, { source_system: "invoice4u", number: 30001, issue_date: "2026-08-10" });
    expect(nextNumber(db)).toBe(800005);
  });

  it("never moves the counter backwards or onto an existing number", () => {
    const set = db.prepare("UPDATE receipt_counters SET next_number = ? WHERE series = 'main'");
    expect(() => set.run(800004)).toThrow(/forward/);
    insertReceipt(db, customer); // 800005
    set.run(800010); // forward is allowed
    expect(nextNumber(db)).toBe(800010);
    expect(() => set.run(800009)).toThrow(/forward/);
    expect(() => db.prepare("DELETE FROM receipt_counters").run()).toThrow(/cannot be deleted/);
  });

  it("rolls back the counter when the insert fails inside a transaction", () => {
    const tx = db.transaction(() => {
      insertReceipt(db, customer);
      throw new Error("PDF move failed");
    });
    expect(() => tx()).toThrow(/PDF move failed/);
    expect(nextNumber(db)).toBe(800005);
    expect(db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(0);
  });
});

describe("immutability (I4, I5, I8)", () => {
  it("rejects any update to an issued receipt", () => {
    const id = insertReceipt(db, customer);
    expect(() => db.prepare("UPDATE receipts SET amount_agorot = 1 WHERE id = ?").run(id)).toThrow(/immutable/);
    expect(() => db.prepare("UPDATE receipts SET internal_note = 'x' WHERE id = ?").run(id)).toThrow(/immutable/);
  });

  it("rejects deleting an issued receipt", () => {
    const id = insertReceipt(db, customer);
    expect(() => db.prepare("DELETE FROM receipts WHERE id = ?").run(id)).toThrow(/cannot be deleted/);
  });

  it("rejects INSERT OR REPLACE over an existing receipt", () => {
    insertReceipt(db, customer, { source_system: "ypay", number: 800001, issue_date: "2025-10-22" });
    // REPLACE resolves conflicts by deleting the old row; recursive_triggers makes that hit the delete guard.
    expect(() =>
      db.prepare("INSERT OR REPLACE INTO receipts SELECT * FROM receipts WHERE number = 800001").run(),
    ).toThrow(/cannot be deleted/);
    expect(() =>
      db
        .prepare(
          "INSERT INTO receipts SELECT * FROM receipts WHERE number = 800001 ON CONFLICT (series, number) DO UPDATE SET amount_agorot = 1",
        )
        .run(),
    ).toThrow(/immutable|UNIQUE/);
  });

  it("requires an issue token for app receipts and rejects reusing one", () => {
    expect(() => insertReceipt(db, customer, { issue_token: null })).toThrow(/CHECK/);
    insertReceipt(db, customer, { issue_token: "same" });
    expect(() => insertReceipt(db, customer, { issue_token: "same" })).toThrow(/UNIQUE/);
  });

  it("validates dates and amounts", () => {
    expect(() => insertReceipt(db, customer, { payment_date: "2026-02-30" })).toThrow(/CHECK/);
    expect(() => insertReceipt(db, customer, { issue_date: "17/10/2026" })).toThrow(/CHECK/);
    expect(() => insertReceipt(db, customer, { amount_agorot: 0 })).toThrow(/CHECK/);
  });

  it("rejects an issue date earlier than the last receipt in the series", () => {
    insertReceipt(db, customer, { source_system: "ypay", number: 800004, issue_date: "2026-10-14" });
    expect(() => insertReceipt(db, customer, { issue_date: "2026-10-13" })).toThrow(/issue date/);
    insertReceipt(db, customer, { issue_date: "2026-10-14" });
  });
});

describe("payment fields per method", () => {
  it("database rules match shared/payment-methods.ts", () => {
    for (const method of PAYMENT_METHODS) {
      const allowed = allowedFields(method);
      const bankOk = allowed.has("bank_code");
      const refOk = allowed.has("payment_reference");
      const withBank = () => insertReceipt(db, customer, { payment_method: method, bank_code: "10", branch: "783" });
      const withRef = () => insertReceipt(db, customer, { payment_method: method, payment_reference: "1925" });
      if (bankOk) withBank();
      else expect(withBank, method).toThrow(/CHECK/);
      if (refOk) withRef();
      else expect(withRef, method).toThrow(/CHECK/);
      insertReceipt(db, customer, { payment_method: method }); // no extra fields is always valid
    }
  });
});

describe("cancellation (I6)", () => {
  it("is a linked record; the original stays untouched and counts drop out of income", () => {
    const id = insertReceipt(db, customer);
    const before = db.prepare("SELECT * FROM receipts WHERE id = ?").get(id);
    cancel(db, id);
    expect(db.prepare("SELECT * FROM receipts WHERE id = ?").get(id)).toEqual(before);
    const v = db.prepare("SELECT status, counts_in_income FROM receipts_view WHERE id = ?").get(id);
    expect(v).toEqual({ status: "cancelled", counts_in_income: 0 });
  });

  it("allows only one cancellation, never edited or deleted", () => {
    const id = insertReceipt(db, customer);
    const c = cancel(db, id);
    expect(() => cancel(db, id)).toThrow(/UNIQUE/);
    expect(() => db.prepare("UPDATE cancellations SET reason = 'x' WHERE id = ?").run(c)).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM cancellations WHERE id = ?").run(c)).toThrow(/cannot be deleted/);
  });

  it("does not cancel imported receipts", () => {
    const id = insertReceipt(db, customer, { source_system: "ypay", number: 800003, issue_date: "2026-09-16" });
    expect(() => cancel(db, id)).toThrow(/only receipts issued by this app/);
  });

  it("does not free the number for reuse", () => {
    const id = insertReceipt(db, customer);
    cancel(db, id);
    expect(nextNumber(db)).toBe(800006);
  });
});

describe("duplicate review (D4, I7)", () => {
  it("counts a possible-duplicate pair once and follows the latest review", () => {
    const counted = insertReceipt(db, customer, { source_system: "ypay", number: 800002, issue_date: "2026-08-12" });
    const flagged = insertReceipt(db, customer, { source_system: "invoice4u", number: 30001, issue_date: "2026-08-10" });
    const review = db.prepare(
      "INSERT INTO duplicate_reviews (receipt_id, duplicate_of_id, status, created_at) VALUES (?, ?, ?, ?)",
    );
    const t = "2026-10-17T10:00:00.000Z";
    review.run(counted, null, "possible", t);
    review.run(flagged, counted, "possible", t);
    const income = () =>
      db.prepare("SELECT SUM(amount_agorot) FROM receipts_view WHERE counts_in_income = 1").pluck().get();
    expect(income()).toBe(192000);

    review.run(flagged, null, "confirmed_distinct", t);
    expect(income()).toBe(384000);
    expect(() => db.prepare("DELETE FROM duplicate_reviews").run()).toThrow(/append-only/);
  });
});

describe("work hours billing (I12)", () => {
  it("bills an entry once and locks it while the receipt stands", () => {
    const work = addWorkEntry(db, customer);
    const r1 = insertReceipt(db, customer);
    linkWork(db, r1, work);
    const r2 = insertReceipt(db, customer);
    expect(() => linkWork(db, r2, work)).toThrow(/already billed/);
    expect(() => db.prepare("UPDATE work_entries SET minutes = 60 WHERE id = ?").run(work)).toThrow(/cannot be changed/);
    expect(() => db.prepare("DELETE FROM work_entries WHERE id = ?").run(work)).toThrow(/cannot be deleted/);
    expect(db.prepare("SELECT billed_receipt_id FROM work_entries_view WHERE id = ?").pluck().get(work)).toBe(r1);
  });

  it("unlocks billed hours when their receipt is cancelled, and allows billing again", () => {
    const work = addWorkEntry(db, customer);
    const r1 = insertReceipt(db, customer);
    linkWork(db, r1, work);
    cancel(db, r1);
    expect(db.prepare("SELECT billed_receipt_id FROM work_entries_view WHERE id = ?").pluck().get(work)).toBeNull();
    db.prepare("UPDATE work_entries SET minutes = 60 WHERE id = ?").run(work);
    const r2 = insertReceipt(db, customer);
    linkWork(db, r2, work);
    expect(() => linkWork(db, r1, work)).toThrow(/already billed|cancelled/);
  });

  it("rejects billing another customer's hours", () => {
    const other = addCustomer(db, "לקוח שני");
    const work = addWorkEntry(db, other);
    const r = insertReceipt(db, customer);
    expect(() => linkWork(db, r, work)).toThrow(/different customer/);
  });

  it("stores hours as exact minutes and caps one entry at 24 hours", () => {
    expect(() => addWorkEntry(db, customer, 24 * 60 + 1)).toThrow(/CHECK/);
    expect(() => addWorkEntry(db, customer, 0)).toThrow(/CHECK/);
    // Brief example: 32 h × ₪60 = ₪1,920, as four 8-hour days.
    for (let i = 0; i < 4; i++) addWorkEntry(db, customer, 8 * 60, 6000);
    const total = db
      .prepare("SELECT SUM(minutes * hourly_rate_agorot) / 60 FROM work_entries WHERE customer_id = ?")
      .pluck()
      .get(customer);
    expect(total).toBe(192000);
    // Half hours stay exact: 7.5 h × ₪75 = ₪562.50.
    const half = addWorkEntry(db, customer, 7 * 60 + 30, 7500);
    const w = db.prepare("SELECT minutes, hourly_rate_agorot FROM work_entries WHERE id = ?").get(half) as {
      minutes: number;
      hourly_rate_agorot: number;
    };
    expect((w.minutes * w.hourly_rate_agorot) / 60).toBe(56250);
  });
});

describe("customers and audit (I13, I15)", () => {
  it("cannot delete a customer that has receipts", () => {
    insertReceipt(db, customer);
    expect(() => db.prepare("DELETE FROM customers WHERE id = ?").run(customer)).toThrow(/archive instead/);
  });

  it("cannot delete a customer that has work entries", () => {
    addWorkEntry(db, customer);
    expect(() => db.prepare("DELETE FROM customers WHERE id = ?").run(customer)).toThrow(/archive instead/);
  });

  it("requires a customer snapshot whose name matches the printed name", () => {
    expect(() => insertReceipt(db, customer, { customer_snapshot: null })).toThrow(/customer snapshot/);
    expect(() => insertReceipt(db, customer, { customer_snapshot: "[]" })).toThrow(/customer snapshot/);
    expect(() => insertReceipt(db, customer, { customer_snapshot: JSON.stringify({ name: "שם אחר" }) })).toThrow(
      /customer snapshot/,
    );
    expect(nextNumber(db)).toBe(800005);
  });

  it("keeps the receipt's customer snapshot when the customer is edited later", () => {
    const snapshot = JSON.stringify({ name: "לקוח לדוגמה", taxId: "000000018", address: "רחוב א 1", email: null, phone: null });
    const r = insertReceipt(db, customer, { customer_snapshot: snapshot });
    db.prepare("UPDATE customers SET name = 'שם חדש', tax_id = NULL, address = 'כתובת חדשה' WHERE id = ?").run(customer);
    const row = db.prepare("SELECT customer_name, customer_snapshot FROM receipts WHERE id = ?").get(r) as {
      customer_name: string;
      customer_snapshot: string;
    };
    expect(row.customer_name).toBe("לקוח לדוגמה");
    expect(row.customer_snapshot).toBe(snapshot);
  });

  it("can delete a customer with no documents", () => {
    const c = addCustomer(db, "לקוח זמני");
    db.prepare("DELETE FROM customers WHERE id = ?").run(c);
  });

  it("keeps the audit log append-only", () => {
    db.prepare("INSERT INTO audit_events (at, entity, action) VALUES ('2026-10-17T10:00:00Z', 'receipt', 'issued')").run();
    expect(() => db.prepare("UPDATE audit_events SET action = 'x'").run()).toThrow(/append-only/);
    expect(() => db.prepare("DELETE FROM audit_events").run()).toThrow(/append-only/);
  });

  it("keeps assets immutable", () => {
    db.prepare(
      "INSERT INTO assets VALUES (?, 'logo', 'image/png', 'assets/x.png', '2026-10-17T10:00:00Z')",
    ).run("c".repeat(64));
    expect(() => db.prepare("DELETE FROM assets").run()).toThrow(/cannot be deleted/);
  });
});
