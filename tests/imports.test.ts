/**
 * Step 10: recording receipts issued earlier in another system, with their original PDF, and the
 * duplicate review (D1, D4). Synthetic data only: fictional customers, made-up PDFs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMPORT_PENDING_DIR, importPendingPath, recoverAndVerifyArchive } from "../server/domain/issue-recovery.js";
import type { IssueResult, Receipt, ReceiptArchive } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";
import { todayInIsrael } from "../shared/format.js";

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
/** A made-up "original" PDF; each label gives different bytes. */
const fakeOriginal = (label: string) => Buffer.from(`%PDF-1.4\n% historical receipt ${label}\n${"%".repeat(120)}\n%%EOF\n`, "latin1");

let t: ReturnType<typeof testApp>;
let customerId: number;

beforeEach(async () => {
  t = testApp({ pdf: new FakePdfRenderer() });
  await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  customerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה היסטורית" } })).json().id;
});
afterEach(() => t.cleanup());

function input(overrides: Record<string, unknown> = {}) {
  return {
    sourceSystem: "ypay",
    number: 800002,
    issueDate: "2025-10-02",
    paymentDate: "2025-09-28",
    customerId,
    amountAgorot: 150_000,
    paymentMethod: "bank_transfer",
    bankCode: "12",
    branch: "345",
    accountNumber: "0067890123",
    paymentReference: "998",
    description: "ליווי (ספטמבר)",
    pdfBase64: fakeOriginal(String(overrides.number ?? 800002)).toString("base64"),
    ...overrides,
  };
}

const importIt = (payload: unknown) => t.app.inject({ method: "POST", url: "/api/receipts/import", payload: payload as object });
const ok = async (payload: unknown) => {
  const res = await importIt(payload);
  expect(res.statusCode, res.payload).toBe(201);
  return (res.json() as IssueResult).receipt;
};
const archive = async () => (await t.app.inject({ method: "GET", url: "/api/receipts/archive?year=all" })).json() as ReceiptArchive;
const counter = () => t.db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;

describe("recording a historical receipt", () => {
  it("stores the original PDF byte for byte, read-only, filed by payment month, and never re-renders it", async () => {
    const pdf = fakeOriginal("800002");
    const r = await ok(input({ pdfBase64: pdf.toString("base64") }));
    expect(r.sourceSystem).toBe("ypay");
    expect(r.number).toBe(800002);
    expect(r.issuedAt).toBeNull();
    expect(r.pdfSha256).toBe(sha256(pdf));
    const row = t.db.prepare("SELECT pdf_path, series FROM receipts WHERE id = ?").get(r.id) as { pdf_path: string; series: string };
    expect(row.series).toBe("main");
    expect(row.pdf_path).toBe("archive/2025/09/800002_לקוחה-היסטורית.pdf");
    expect(t.files.read(row.pdf_path).equals(pdf)).toBe(true);
    expect(() => fs.accessSync(path.join(t.dataDir, row.pdf_path), fs.constants.W_OK)).toThrow();
    expect(t.files.list(IMPORT_PENDING_DIR)).toEqual([]);

    const download = await t.app.inject({ method: "GET", url: `/api/receipts/${r.id}/pdf` });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.equals(pdf)).toBe(true);
  });

  it("leaves the app's numbering alone: the next issued receipt is still 800005", async () => {
    await ok(input());
    expect(counter()).toBe(800005);
    const issued = await t.app.inject({
      method: "POST",
      url: "/api/receipts",
      payload: { issueToken: crypto.randomUUID(), customerId, paymentDate: todayInIsrael(), amountAgorot: 10_000, paymentMethod: "cash" },
    });
    expect(issued.statusCode, issued.payload).toBe(201);
    expect((issued.json() as IssueResult).receipt.number).toBe(800005);
  });

  it("refuses ypay numbers at or above the app counter, taken numbers, and the same file twice", async () => {
    let res = await importIt(input({ number: 800005 }));
    expect(res.statusCode).toBe(400);
    expect(res.json().fields.number).toMatch(/800005/);

    await ok(input());
    res = await importIt(input({ pdfBase64: fakeOriginal("other").toString("base64") }));
    expect(res.statusCode).toBe(400);
    expect(res.json().fields.number).toMatch(/כבר רשומה/);

    // The 800002 file again, under another number.
    const again = await importIt({ ...input({ number: 800003 }), pdfBase64: fakeOriginal("800002").toString("base64") });
    expect(again.statusCode).toBe(400);
    expect(again.json().fields.pdfBase64).toMatch(/800002/);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(1);
  });

  it("refuses a file that is not a PDF, a future issue date and an unknown customer, storing nothing", async () => {
    const bad = await importIt(input({ pdfBase64: Buffer.from("hello, not a pdf at all".repeat(10)).toString("base64") }));
    expect(bad.json().fields.pdfBase64).toBeTruthy();
    const future = await importIt(input({ issueDate: "2099-01-01" }));
    expect(future.json().fields.issueDate).toBeTruthy();
    const noCustomer = await importIt(input({ customerId: 9999 }));
    expect(noCustomer.json().fields.customerId).toBeTruthy();
    expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(0);
    expect(t.files.list("archive")).toEqual([]);
    expect(t.files.list(IMPORT_PENDING_DIR)).toEqual([]);
  });

  it("keeps number order and issue-date order together within the main series (I14)", async () => {
    await ok(input({ number: 800004, issueDate: "2025-10-05" }));
    const res = await importIt(input({ number: 800003, issueDate: "2025-10-10" }));
    expect(res.statusCode).toBe(400);
    expect(res.json().fields.issueDate).toMatch(/800004/);
  });

  it("keeps other systems' series apart: YeshInvoice 1 and Invoice4U 1 coexist with the main series", async () => {
    const a = await ok(input({ sourceSystem: "yeshinvoice", number: 1, pdfBase64: fakeOriginal("y1").toString("base64") }));
    const b = await ok(input({ sourceSystem: "invoice4u", number: 1, pdfBase64: fakeOriginal("i1").toString("base64") }));
    expect(a.pdfFileName).toBe("yeshinvoice-1_לקוחה-היסטורית.pdf");
    expect(b.pdfFileName).toBe("invoice4u-1_לקוחה-היסטורית.pdf");
    expect(counter()).toBe(800005);
  });

  it("is append-only and can't be cancelled here: it belongs to the system that issued it", async () => {
    const r = await ok(input());
    expect(() => t.db.prepare("UPDATE receipts SET amount_agorot = 1 WHERE id = ?").run(r.id)).toThrow(/immutable/);
    const res = await t.app.inject({ method: "POST", url: `/api/receipts/${r.id}/cancel`, payload: { cancelToken: crypto.randomUUID(), reason: "בדיקה" } });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
  });

  it("is refused while the data directory is inconsistent", async () => {
    fs.mkdirSync(path.join(t.dataDir, "archive", "2026", "10"), { recursive: true });
    fs.writeFileSync(path.join(t.dataDir, "archive", "2026", "10", "800009_unknown.pdf"), fakeOriginal("stray"));
    const res = await importIt(input());
    expect(res.statusCode).toBe(409);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(0);
  });
});

describe("duplicate review (D4)", () => {
  it("counts a flagged pair once, both again when confirmed distinct, and keeps every decision", async () => {
    const first = await ok(input({ sourceSystem: "invoice4u", number: 30001, pdfBase64: fakeOriginal("30001").toString("base64") }));
    const second = await ok(input({ possibleDuplicateOfId: first.id }));

    let a = await archive();
    expect(a.totals.receiptCount).toBe(2);
    expect(a.totals.countedCount).toBe(1);
    expect(a.totals.incomeAgorot).toBe(150_000);
    expect(a.totals.duplicateCount).toBe(1);

    let r = (await t.app.inject({ method: "GET", url: `/api/receipts/${second.id}` })).json() as Receipt;
    expect(r.duplicateReviews[0]).toMatchObject({ status: "possible", duplicateOfId: first.id, duplicateOfNumber: 30001 });
    const firstNow = (await t.app.inject({ method: "GET", url: `/api/receipts/${first.id}` })).json() as Receipt;
    expect(firstNow.duplicatedBy).toEqual([{ id: second.id, number: 800002, status: "possible" }]);

    const distinct = await t.app.inject({ method: "POST", url: `/api/receipts/${second.id}/duplicate-review`, payload: { status: "confirmed_distinct", note: "שני תשלומים שונים" } });
    expect(distinct.statusCode, distinct.payload).toBe(200);
    a = await archive();
    expect(a.totals.countedCount).toBe(2);
    expect(a.totals.incomeAgorot).toBe(300_000);

    const dup = await t.app.inject({ method: "POST", url: `/api/receipts/${second.id}/duplicate-review`, payload: { status: "confirmed_duplicate", duplicateOfId: first.id } });
    expect(dup.statusCode).toBe(200);
    a = await archive();
    expect(a.totals.countedCount).toBe(1);

    r = (await t.app.inject({ method: "GET", url: `/api/receipts/${second.id}` })).json() as Receipt;
    expect(r.duplicateReviews.map((d) => d.status)).toEqual(["confirmed_duplicate", "confirmed_distinct", "possible"]);
    expect(() => t.db.prepare("DELETE FROM duplicate_reviews").run()).toThrow(/append-only/);
  });

  it("refuses a pair that would count zero times, a receipt against itself, and a missing other receipt", async () => {
    const first = await ok(input({ sourceSystem: "invoice4u", number: 30001, pdfBase64: fakeOriginal("30001").toString("base64") }));
    const second = await ok(input({ possibleDuplicateOfId: first.id }));
    const review = (id: number, payload: object) => t.app.inject({ method: "POST", url: `/api/receipts/${id}/duplicate-review`, payload });

    const back = await review(first.id, { status: "possible", duplicateOfId: second.id });
    expect(back.statusCode).toBe(400);
    expect(back.json().fields.duplicateOfId).toMatch(/כבר מסומנת/);
    expect((await review(first.id, { status: "possible", duplicateOfId: first.id })).statusCode).toBe(400);
    expect((await review(first.id, { status: "possible" })).statusCode).toBe(400);
    expect((await review(first.id, { status: "possible", duplicateOfId: 999 })).statusCode).toBe(400);
    expect((await review(999, { status: "confirmed_distinct" })).statusCode).toBe(404);
  });

  it("applies the same rules when the flag is set while recording: the other receipt must be one that counts", async () => {
    const first = await ok(input({ sourceSystem: "invoice4u", number: 30001, pdfBase64: fakeOriginal("30001").toString("base64") }));
    const second = await ok(input({ possibleDuplicateOfId: first.id }));
    const third = await importIt(
      input({ sourceSystem: "yeshinvoice", number: 5, pdfBase64: fakeOriginal("y5").toString("base64"), possibleDuplicateOfId: second.id }),
    );
    expect(third.statusCode).toBe(400);
    expect(third.json().fields.possibleDuplicateOfId).toMatch(/כבר מסומנת/);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(2);
    expect(t.files.list(IMPORT_PENDING_DIR)).toEqual([]);
  });
});

describe("interrupted imports (same pattern as issuing, I10)", () => {
  it("finishes a recorded import whose file was still pending, and quarantines a pending file with no row", async () => {
    const pdf = fakeOriginal("800002");
    const r = await ok(input({ pdfBase64: pdf.toString("base64") }));
    const rel = t.db.prepare("SELECT pdf_path FROM receipts WHERE id = ?").pluck().get(r.id) as string;
    // Simulate a crash after the commit, before the move: put the file back where it waited.
    fs.chmodSync(path.join(t.dataDir, rel), 0o666);
    t.files.moveExclusive(rel, importPendingPath(sha256(pdf)));
    // …and an import that never committed.
    const orphan = fakeOriginal("never");
    t.files.writeNew(importPendingPath(sha256(orphan)), orphan);

    const report = recoverAndVerifyArchive(t.db, t.files);
    expect(report.recovered).toEqual([rel]);
    expect(report.quarantined).toHaveLength(1);
    expect(report.quarantined[0]).toMatch(/^quarantine\/NOT-IMPORTED_/);
    expect(report.problems).toEqual([]);
    expect(t.files.read(rel).equals(pdf)).toBe(true);
    expect(t.files.list(IMPORT_PENDING_DIR)).toEqual([]);
  });

  it("a download finishes the move too", async () => {
    const pdf = fakeOriginal("800002");
    const r = await ok(input({ pdfBase64: pdf.toString("base64") }));
    const rel = t.db.prepare("SELECT pdf_path FROM receipts WHERE id = ?").pluck().get(r.id) as string;
    fs.chmodSync(path.join(t.dataDir, rel), 0o666);
    t.files.moveExclusive(rel, importPendingPath(sha256(pdf)));
    const res = await t.app.inject({ method: "GET", url: `/api/receipts/${r.id}/pdf` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(pdf)).toBe(true);
    expect(t.files.exists(rel)).toBe(true);
  });
});
