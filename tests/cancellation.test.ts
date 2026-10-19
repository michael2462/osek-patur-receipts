/**
 * Step 8: receipt cancellation (I6) through the API, over an in-memory DB and a throwaway data
 * directory with a fake PDF renderer. Synthetic data only.
 *
 * The rules under test: the original row and file are byte-identical afterwards; one append-only
 * cancellation row and one separate document; the number stays used; at most one cancellation per
 * receipt (replay by token, refusal otherwise); totals exclude it; the hours it billed are released;
 * a failure anywhere leaves the receipt issued and nothing behind; an interruption after the commit
 * is finished by the startup pass or the first download.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelReceipt, cancellationPath } from "../server/domain/cancellations.js";
import { CANCEL_PENDING_DIR, recoverAndVerifyArchive } from "../server/domain/issue-recovery.js";
import { renderReceiptFooter, renderReceiptHtml, receiptTitle, type ReceiptDocument } from "../server/pdf/receipt-template.js";
import { todayInIsrael } from "../shared/format.js";
import type { CancelResult, IssueResult, Receipt, ReceiptArchive, WorkEntry } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { insertReceipt } from "./helpers/db.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const today = todayInIsrael();
const daysAgo = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
let customerId: number;

async function setup() {
  fake = new FakePdfRenderer();
  t = testApp({ pdf: fake });
  await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  customerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה לדוגמה", hourlyRateAgorot: 6000 } })).json().id;
}

function form(overrides: Record<string, unknown> = {}) {
  return {
    issueToken: crypto.randomUUID(),
    customerId,
    paymentDate: daysAgo(2),
    amountAgorot: 320_000,
    paymentMethod: "bank_transfer",
    bankCode: "12",
    branch: "0345",
    accountNumber: "0067890123",
    paymentReference: "4455",
    description: "ליווי ועיצוב (חודש ספטמבר)",
    internalNote: null,
    ...overrides,
  };
}

const issue = async (payload: unknown = form()) => {
  const res = await t.app.inject({ method: "POST", url: "/api/receipts", payload: payload as object });
  expect(res.statusCode, res.payload).toBe(201);
  return (res.json() as IssueResult).receipt;
};
const cancel = (id: number, payload: unknown) => t.app.inject({ method: "POST", url: `/api/receipts/${id}/cancel`, payload: payload as object });
const cancelInput = (reason = "טעות בסכום", cancelToken = crypto.randomUUID()) => ({ cancelToken, reason });
const getReceipt = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/receipts/${id}` })).json() as Receipt;
const getEntry = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/work-entries/${id}` })).json() as WorkEntry;
const archive = async (query = "year=all") => (await t.app.inject({ method: "GET", url: `/api/receipts/archive?${query}` })).json() as ReceiptArchive;
const counter = () => t.db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
const cancellationCount = () => t.db.prepare("SELECT COUNT(*) FROM cancellations").pluck().get() as number;
const archiveFiles = () => t.files.list("archive");
const pendingCancelFiles = () => t.files.list(CANCEL_PENDING_DIR);
const receiptRow = (id: number) => t.db.prepare("SELECT * FROM receipts WHERE id = ?").get(id) as Record<string, unknown>;
const audits = (action: string) =>
  t.db.prepare("SELECT detail FROM audit_events WHERE entity = 'receipt' AND action = ?").pluck().all(action) as string[];

function entry(date: string, minutes: number): number {
  const ts = "2026-10-17T10:00:00.000Z";
  const r = t.db
    .prepare(
      `INSERT INTO work_entries (work_date, customer_id, minutes, description, hourly_rate_agorot, created_at, updated_at)
       VALUES (?, ?, ?, 'אימוני קרוספיט', 6000, ?, ?)`,
    )
    .run(date, customerId, minutes, ts, ts);
  return Number(r.lastInsertRowid);
}

beforeEach(() => setup());
afterEach(() => t.cleanup());

// ---------------------------------------------------------------------------------------------

describe("cancelling an issued receipt", () => {
  it("adds one record and one separate document; the original row and file are byte-identical", async () => {
    const receipt = await issue();
    const rowBefore = receiptRow(receipt.id);
    const originalBytes = t.files.read(rowBefore.pdf_path as string);
    const filesBefore = archiveFiles();
    const nextBefore = counter();
    fake.calls = 0;

    const res = await cancel(receipt.id, cancelInput("טעות בסכום: הלקוח שילם 3,000 ולא 3,200"));
    expect(res.statusCode, res.payload).toBe(201);
    const { receipt: cancelled, replayed } = res.json() as CancelResult;
    expect(replayed).toBe(false);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.number).toBe(receipt.number);
    expect(cancelled.cancellation).toMatchObject({ cancelDate: today, reason: "טעות בסכום: הלקוח שילם 3,000 ולא 3,200" });
    expect(cancelled.cancellation!.pdfFileName).toBe(receipt.pdfFileName.replace(/\.pdf$/, "_cancel.pdf"));
    expect(fake.calls).toBe(1); // the cancellation document; the original is never re-rendered

    // The original: same row, same bytes, still read-only; the number stays used.
    expect(receiptRow(receipt.id)).toEqual(rowBefore);
    const originalPath = rowBefore.pdf_path as string;
    expect(t.files.read(originalPath).equals(originalBytes)).toBe(true);
    expect(sha256(t.files.read(originalPath))).toBe(receipt.pdfSha256);
    expect((fs.statSync(path.join(t.dataDir, originalPath)).mode & 0o222) === 0).toBe(true);
    expect(counter()).toBe(nextBefore);

    // The cancellation document: next to the original, read-only, hash recorded, waiting nowhere.
    const cancelPath = cancellationPath(originalPath);
    expect(archiveFiles()).toEqual([...filesBefore, cancelPath].sort());
    expect(sha256(t.files.read(cancelPath))).toBe(cancelled.cancellation!.pdfSha256);
    expect((fs.statSync(path.join(t.dataDir, cancelPath)).mode & 0o222) === 0).toBe(true);
    expect(pendingCancelFiles()).toEqual([]);
    expect(fake.lastHtml).toContain("(מבוטלת)");
    expect(fake.lastHtml).toContain("סיבת הביטול");

    // Audit: one "cancelled" event with the reason and both documents.
    const detail = JSON.parse(audits("cancelled")[0]!);
    expect(detail).toMatchObject({ number: receipt.number, reason: "טעות בסכום: הלקוח שילם 3,000 ולא 3,200", path: cancelPath, originalSha256: receipt.pdfSha256 });
  });

  it("the cancelled receipt stays accessible: its page, its original PDF and the cancellation document", async () => {
    const receipt = await issue();
    await cancel(receipt.id, cancelInput());

    const again = await getReceipt(receipt.id);
    expect(again.status).toBe("cancelled");
    expect(again.cancellation).not.toBeNull();

    const original = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` });
    expect(original.statusCode).toBe(200);
    expect(sha256(original.rawPayload)).toBe(receipt.pdfSha256);

    const doc = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf?download=1` });
    expect(doc.statusCode).toBe(200);
    expect(doc.headers["content-type"]).toBe("application/pdf");
    expect(doc.headers["content-disposition"]).toContain("attachment");
    expect(sha256(doc.rawPayload)).toBe(again.cancellation!.pdfSha256);
    expect(sha256(doc.rawPayload)).not.toBe(receipt.pdfSha256);

    const list = (await t.app.inject({ method: "GET", url: "/api/receipts" })).json() as Receipt[];
    expect(list.find((r) => r.id === receipt.id)!.status).toBe("cancelled");
  });

  it("a receipt that isn't cancelled has no cancellation document to download", async () => {
    const receipt = await issue();
    const doc = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf` });
    expect(doc.statusCode).toBe(404);
  });

  it("requires a written reason and a token, and refuses an unknown receipt", async () => {
    const receipt = await issue();
    for (const payload of [{ cancelToken: crypto.randomUUID() }, { cancelToken: crypto.randomUUID(), reason: "   " }, { reason: "טעות" }, {}]) {
      const res = await cancel(receipt.id, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error).toBe("validation");
    }
    expect((await cancel(receipt.id, cancelInput("x".repeat(501)))).statusCode).toBe(400);
    expect((await cancel(424242, cancelInput())).statusCode).toBe(404);
    expect(cancellationCount()).toBe(0);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
  });
});

describe("a receipt is cancelled at most once", () => {
  it("the same token again returns the existing cancellation (200, replayed) and records nothing new", async () => {
    const receipt = await issue();
    const input = cancelInput("הופקה ללקוח הלא נכון");
    const first = await cancel(receipt.id, input);
    expect(first.statusCode).toBe(201);
    const filesAfter = archiveFiles();
    fake.calls = 0;

    const again = await cancel(receipt.id, input);
    expect(again.statusCode).toBe(200);
    expect((again.json() as CancelResult).replayed).toBe(true);
    expect((again.json() as CancelResult).receipt.cancellation).toEqual((first.json() as CancelResult).receipt.cancellation);
    expect(cancellationCount()).toBe(1);
    expect(archiveFiles()).toEqual(filesAfter);
    expect(fake.calls).toBe(0);
    expect(audits("cancelled")).toHaveLength(1);
  });

  it("a different token is refused with 409 already_cancelled, and so is the same token for another receipt", async () => {
    const a = await issue();
    const b = await issue(form({ issueToken: crypto.randomUUID(), paymentReference: "4456" }));
    const input = cancelInput("טעות");
    expect((await cancel(a.id, input)).statusCode).toBe(201);

    const second = await cancel(a.id, cancelInput("סיבה אחרת"));
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe("already_cancelled");
    expect(second.json().message).toContain(`קבלה ${a.number} כבר בוטלה`);

    const reused = await cancel(b.id, input);
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error).toBe("token_conflict");
    expect((await getReceipt(b.id)).status).toBe("issued");
    expect(cancellationCount()).toBe(1);
  });

  it("two requests racing for the same receipt: one cancels, the other is refused, one document exists", async () => {
    const receipt = await issue();
    fake.delayMs = 30;
    const [r1, r2] = await Promise.all([cancel(receipt.id, cancelInput("א")), cancel(receipt.id, cancelInput("ב"))]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    expect(cancellationCount()).toBe(1);
    expect(archiveFiles().filter((f) => f.endsWith("_cancel.pdf"))).toHaveLength(1);
    expect(pendingCancelFiles()).toEqual([]);
  });

  it("the database refuses a second cancellation row outright", async () => {
    const receipt = await issue();
    expect((await cancel(receipt.id, cancelInput())).statusCode).toBe(201);
    expect(() =>
      t.db
        .prepare(
          `INSERT INTO cancellations (receipt_id, cancel_token, cancel_date, cancelled_at, reason, pdf_path, pdf_sha256, created_at)
           VALUES (?, 'other', ?, ?, 'x', 'archive/x.pdf', ?, ?)`,
        )
        .run(receipt.id, today, "2026-10-19T10:00:00.000Z", "c".repeat(64), "2026-10-19T10:00:00.000Z"),
    ).toThrow(/UNIQUE constraint failed: cancellations\.receipt_id/);
    expect(() => t.db.prepare("UPDATE cancellations SET reason = 'changed'").run()).toThrow(/immutable/);
    expect(() => t.db.prepare("DELETE FROM cancellations").run()).toThrow(/cannot be deleted/);
  });

  it("only receipts issued by this app can be cancelled here", async () => {
    const imported = insertReceipt(t.db, customerId, { source_system: "ypay", number: 700001, pdf_path: "archive/2025/09/700001_x_ypay.pdf" });
    const res = await cancel(imported, cancelInput());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("not_cancellable_here");
    expect(cancellationCount()).toBe(0);
  });
});

describe("effects on totals and hours", () => {
  it("the archive and the customer leave the cancelled receipt out of income but keep it listed", async () => {
    const kept = await issue();
    const gone = await issue(form({ issueToken: crypto.randomUUID(), amountAgorot: 100_000, paymentReference: "4456" }));
    await cancel(gone.id, cancelInput());

    const a = await archive("year=all");
    expect(a.totals).toMatchObject({ receiptCount: 2, countedCount: 1, incomeAgorot: 320_000, cancelledCount: 1, cancelledAgorot: 100_000 });
    const rows = a.receipts;
    expect(rows.find((r) => r.id === gone.id)).toMatchObject({ status: "cancelled", countsInIncome: false });
    expect(rows.find((r) => r.id === kept.id)).toMatchObject({ status: "issued", countsInIncome: true });
    expect(rows.find((r) => r.id === gone.id)!.cancelledAt).not.toBeNull();

    const customer = (await t.app.inject({ method: "GET", url: `/api/customers/${customerId}` })).json() as { incomeAgorot: number; cancelledReceiptCount: number };
    expect(customer.incomeAgorot).toBe(320_000);
    expect(customer.cancelledReceiptCount).toBe(1);
  });

  it("releases the hours it billed: they are unbilled again and can go on a new receipt; the snapshot stays", async () => {
    const ids = [entry("2026-09-01", 480), entry("2026-09-02", 480)];
    const receipt = await issue(form({ amountAgorot: 96_000, workEntryIds: ids }));
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBe(receipt.id);

    const res = await cancel(receipt.id, cancelInput("השעות חויבו בטעות"));
    expect(res.statusCode).toBe(201);
    for (const id of ids) {
      const e = await getEntry(id);
      expect(e.billedReceiptId).toBeNull();
      expect(e.everBilled).toBe(true);
    }
    expect(JSON.parse(audits("cancelled")[0]!).releasedWorkEntryIds).toEqual(ids);
    // The cancelled receipt still shows the lines as they were billed.
    expect((await getReceipt(receipt.id)).workEntries.map((l) => l.workEntryId)).toEqual(ids);

    const next = await issue(form({ issueToken: crypto.randomUUID(), amountAgorot: 96_000, workEntryIds: ids, paymentReference: "4456" }));
    expect(next.number).toBe(receipt.number + 1);
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBe(next.id);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipt_work_entries").pluck().get()).toBe(4);
  });
});

describe("failures leave the receipt issued and nothing behind", () => {
  it("a PDF failure changes nothing", async () => {
    const receipt = await issue();
    fake.fail = true;
    const res = await cancel(receipt.id, cancelInput());
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe("pdf_failed");
    expect(res.json().message).toContain("הקבלה לא בוטלה");
    expect(cancellationCount()).toBe(0);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
    expect(archiveFiles().some((f) => f.endsWith("_cancel.pdf"))).toBe(false);
    expect(pendingCancelFiles()).toEqual([]);
    expect(audits("cancelled")).toEqual([]);
  });

  it("a failure between the file write and the commit rolls back the row and removes the pending file", async () => {
    const receipt = await issue();
    const deps = { db: t.db, files: t.files, pdf: fake };
    let pendingInside = 0;
    await expect(
      cancelReceipt(deps, receipt.id, cancelInput(), {
        afterFileWritten: () => {
          pendingInside = pendingCancelFiles().length;
          throw new Error("simulated failure before commit");
        },
      }),
    ).rejects.toMatchObject({ code: "cancel_failed" });
    expect(pendingInside).toBe(1);
    expect(cancellationCount()).toBe(0);
    expect(pendingCancelFiles()).toEqual([]);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
    expect(archiveFiles().some((f) => f.endsWith("_cancel.pdf"))).toBe(false);
    expect(audits("cancelled")).toEqual([]);
  });

  it("an interruption after the commit: the receipt is cancelled, and the first download finishes the move", async () => {
    const receipt = await issue();
    const deps = { db: t.db, files: t.files, pdf: fake };
    const result = await cancelReceipt(deps, receipt.id, cancelInput(), {
      afterCommit: () => {
        throw new Error("simulated crash right after commit");
      },
    });
    expect(result.receipt.status).toBe("cancelled");
    expect(pendingCancelFiles()).toHaveLength(1);
    const cancelPath = cancellationPath(receiptRow(receipt.id).pdf_path as string);
    expect(t.files.exists(cancelPath)).toBe(false);

    const doc = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf` });
    expect(doc.statusCode).toBe(200);
    expect(sha256(doc.rawPayload)).toBe(result.receipt.cancellation!.pdfSha256);
    expect(t.files.exists(cancelPath)).toBe(true);
    expect(pendingCancelFiles()).toEqual([]);
  });

  it("the startup pass finishes a committed cancellation's move and quarantines a pending file with no row", async () => {
    const receipt = await issue();
    const deps = { db: t.db, files: t.files, pdf: fake };
    const result = await cancelReceipt(deps, receipt.id, cancelInput(), {
      afterCommit: () => {
        throw new Error("simulated crash right after commit");
      },
    });
    t.files.writeNew(`${CANCEL_PENDING_DIR}/${crypto.randomUUID()}.pdf`, Buffer.from("%PDF-1.4 orphan"));

    const report = recoverAndVerifyArchive(t.db, t.files);
    const cancelPath = cancellationPath(receiptRow(receipt.id).pdf_path as string);
    expect(report.recovered).toEqual([cancelPath]);
    expect(report.quarantined).toHaveLength(1);
    expect(report.quarantined[0]).toMatch(/^quarantine\/NOT-CANCELLED_/);
    expect(report.problems).toEqual([]);
    expect(pendingCancelFiles()).toEqual([]);
    expect(sha256(t.files.read(cancelPath))).toBe(result.receipt.cancellation!.pdfSha256);
  });

  it("a cancellation document that goes missing or changes is reported as a problem of that receipt", async () => {
    const receipt = await issue();
    await cancel(receipt.id, cancelInput());
    const cancelPath = cancellationPath(receiptRow(receipt.id).pdf_path as string);
    const abs = path.join(t.dataDir, cancelPath);
    fs.chmodSync(abs, 0o666);
    fs.writeFileSync(abs, "%PDF-1.4 tampered");

    const report = recoverAndVerifyArchive(t.db, t.files);
    expect(report.problems).toEqual([{ receiptId: receipt.id, number: receipt.number, path: cancelPath, problem: "hash_mismatch", document: "cancellation" }]);
    const doc = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf` });
    expect(doc.statusCode).toBe(409);
    expect(doc.json().error).toBe("pdf_integrity");
    // The original is still fine and still served.
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).statusCode).toBe(200);
  });

  it("is refused while the data directory is inconsistent", async () => {
    const receipt = await issue();
    t.files.writeNew("archive/2026/10/800099_unknown.pdf", Buffer.from("%PDF-1.4 unrecorded"));
    const res = await cancel(receipt.id, cancelInput());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("data_inconsistent");
    expect(res.json().message).toContain("הקבלה לא בוטלה");
    expect(cancellationCount()).toBe(0);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
  });
});

describe("the cancellation document (template)", () => {
  const base: ReceiptDocument = {
    variant: "cancelled",
    number: 800005,
    issueDate: "2026-10-01",
    business: { name: "עסק לדוגמה", idLabel: "עוסק פטור", businessId: "000000018", phone: null, email: "owner@example.com" },
    customerLabel: "עבור",
    customerName: "לקוחה לדוגמה",
    payments: [{ method: "cash", date: "2026-09-30", bankCode: null, branch: null, accountNumber: null, reference: null, amountAgorot: 320_000 }],
    withholdingAgorot: 0,
    description: "ליווי",
    logo: null,
    signature: null,
    cancellation: { date: "2026-10-19", reason: "טעות בסכום" },
  };

  it("keeps the number and layout, adds the (מבוטלת) title, the date/reason line, a watermark and a footer notice", () => {
    expect(receiptTitle(base)).toBe("קבלה 800005 (מבוטלת)");
    const html = renderReceiptHtml(base);
    expect(html).toContain("800005");
    expect(html).toContain("(מבוטלת)");
    expect(html).toContain("קבלה זו בוטלה ב: <bdi dir=\"ltr\">19/10/2026</bdi>");
    expect(html).toContain("סיבת הביטול: <bdi>טעות בסכום</bdi>");
    expect(html).not.toContain("קבלה <bdi dir=\"ltr\">000000");
    const footer = renderReceiptFooter(base);
    expect(footer).toContain(">מבוטל<");
    expect(footer).toContain("הודעת ביטול · הקבלה המקורית נשמרת ללא שינוי");
    expect(footer).not.toContain("טיוטה");
  });

  it("an original can't carry a cancellation line, and a cancellation needs a date and a reason", () => {
    expect(() => renderReceiptHtml({ ...base, variant: "original" })).toThrow(/only the cancelled variant/);
    expect(() => renderReceiptHtml({ ...base, cancellation: null })).toThrow(/needs a date and a reason/);
    expect(() => renderReceiptHtml({ ...base, cancellation: { date: "2026-10-19", reason: "  " } })).toThrow(/needs a date and a reason/);
    const original = renderReceiptHtml({ ...base, variant: "original", cancellation: undefined });
    expect(original).not.toContain("מבוטל");
    expect(renderReceiptFooter({ ...base, variant: "original", cancellation: undefined })).not.toContain("מבוטל");
  });
});
