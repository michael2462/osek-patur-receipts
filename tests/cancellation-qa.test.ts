/**
 * Step 8 QA: receipt cancellation beyond tests/cancellation.test.ts. Input edges (reason, token, ids),
 * isolation between receipts, the hours a cancellation releases, duplicate warnings, archive and
 * customer views, retries and races, the audit record, and recovery when the ORIGINAL of a cancelled
 * receipt is tampered with. Synthetic data only; fictional customers, 2026 dates.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancellationPath } from "../server/domain/cancellations.js";
import { CANCEL_PENDING_DIR, recoverAndVerifyArchive } from "../server/domain/issue-recovery.js";
import { todayInIsrael } from "../shared/format.js";
import type { CancelResult, IssueResult, Receipt, ReceiptArchive, ReceiptCheck, WorkEntry } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { insertReceipt, linkWork } from "./helpers/db.js";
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
  customerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה בדיונית", hourlyRateAgorot: 6000 } })).json().id;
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
const cancel = (id: number | string, payload: unknown) => t.app.inject({ method: "POST", url: `/api/receipts/${id}/cancel`, payload: payload as object });
const cancelInput = (reason = "טעות בסכום", cancelToken: string = crypto.randomUUID()) => ({ cancelToken, reason });
const check = async (payload: unknown) => (await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: payload as object })).json() as ReceiptCheck;
const getReceipt = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/receipts/${id}` })).json() as Receipt;
const getEntry = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/work-entries/${id}` })).json() as WorkEntry;
const archive = async (query = "year=all") => (await t.app.inject({ method: "GET", url: `/api/receipts/archive?${query}` })).json() as ReceiptArchive;
const cancellationCount = () => t.db.prepare("SELECT COUNT(*) FROM cancellations").pluck().get() as number;
const cancelDocs = () => t.files.list("archive").filter((f) => f.endsWith("_cancel.pdf"));
const pendingCancelFiles = () => t.files.list(CANCEL_PENDING_DIR);
const receiptRow = (id: number) => t.db.prepare("SELECT * FROM receipts WHERE id = ?").get(id) as Record<string, unknown>;
const audits = (action: string) =>
  t.db.prepare("SELECT detail FROM audit_events WHERE entity = 'receipt' AND action = ?").pluck().all(action) as (string | null)[];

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

describe("the reason", () => {
  it("is stored verbatim (trimmed) with its line breaks, quotes and HTML, and escaped in the document", async () => {
    const receipt = await issue();
    const raw = `  סיבה "ראשונה" <b>&</b>\nשורה שנייה: 'סוף'\t\n`;
    const stored = `סיבה "ראשונה" <b>&</b>\nשורה שנייה: 'סוף'`;
    const res = await cancel(receipt.id, cancelInput(raw));
    expect(res.statusCode, res.payload).toBe(201);
    expect((res.json() as CancelResult).receipt.cancellation!.reason).toBe(stored);
    expect(t.db.prepare("SELECT reason FROM cancellations").pluck().get()).toBe(stored);
    expect(JSON.parse(audits("cancelled")[0]!).reason).toBe(stored);
    expect(fake.lastHtml).toContain("<bdi>סיבה &quot;ראשונה&quot; &lt;b&gt;&amp;&lt;/b&gt;</bdi><br><bdi>שורה שנייה: &#39;סוף&#39;</bdi>");
    expect(fake.lastHtml).not.toContain("<b>&</b>");
  });

  it("accepts exactly 500 characters (after trimming) and refuses 501, blanks and non-text", async () => {
    const receipt = await issue();
    const max = "א".repeat(500);
    for (const reason of ["א".repeat(501), " \t\n ", "", 42, null, ["טעות"]]) {
      const res = await cancel(receipt.id, { cancelToken: crypto.randomUUID(), reason });
      expect(res.statusCode, JSON.stringify(reason)).toBe(400);
      expect(res.json().error).toBe("validation");
      expect(res.json().fields.reason).toBeTruthy();
    }
    expect((await cancel(receipt.id, cancelInput("א".repeat(501)))).json().fields.reason).toContain("500");
    expect(cancellationCount()).toBe(0);

    const ok = await cancel(receipt.id, cancelInput(`  ${max}  `));
    expect(ok.statusCode, ok.payload).toBe(201);
    expect((ok.json() as CancelResult).receipt.cancellation!.reason).toBe(max);
  });
});

describe("the token", () => {
  it("must be 8–64 characters; the field is named in the validation error", async () => {
    const receipt = await issue();
    for (const cancelToken of ["abcdefg", "x".repeat(65), "", 12345678, null]) {
      const res = await cancel(receipt.id, { cancelToken, reason: "טעות" });
      expect(res.statusCode, JSON.stringify(cancelToken)).toBe(400);
      expect(res.json().fields.cancelToken).toBeTruthy();
      expect(res.json().fields.reason).toBeUndefined();
    }
    for (const body of [[], null, ["a".repeat(8), "טעות"]]) {
      const res = await cancel(receipt.id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error).toBe("validation");
    }
    expect(cancellationCount()).toBe(0);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
  });

  it("is matched case-insensitively and trimmed: the same UUID in upper case is a replay", async () => {
    const receipt = await issue();
    const token = crypto.randomUUID();
    expect((await cancel(receipt.id, cancelInput("טעות", token.toLowerCase()))).statusCode).toBe(201);
    const upper = await cancel(receipt.id, cancelInput("טעות", `  ${token.toUpperCase()} `));
    expect(upper.statusCode).toBe(200);
    expect((upper.json() as CancelResult).replayed).toBe(true);
    expect(cancellationCount()).toBe(1);
    expect(t.db.prepare("SELECT cancel_token FROM cancellations").pluck().get()).toBe(token.toLowerCase());
  });

  it("the same token with another reason for the same receipt is a conflict; the recorded reason stands", async () => {
    const receipt = await issue();
    const token = crypto.randomUUID();
    expect((await cancel(receipt.id, cancelInput("סיבה א", token))).statusCode).toBe(201);
    const res = await cancel(receipt.id, cancelInput("סיבה ב", token));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("token_conflict");
    expect((await getReceipt(receipt.id)).cancellation!.reason).toBe("סיבה א");
    expect(audits("cancelled")).toHaveLength(1);
  });

  it("a replay is answered even while the data directory is inconsistent (a lost response is never a second refusal)", async () => {
    const receipt = await issue();
    const input = cancelInput();
    expect((await cancel(receipt.id, input)).statusCode).toBe(201);
    t.files.writeNew("archive/2026/10/800099_unknown.pdf", Buffer.from("%PDF-1.4 unrecorded"));
    const again = await cancel(receipt.id, input);
    expect(again.statusCode).toBe(200);
    expect((again.json() as CancelResult).replayed).toBe(true);
  });
});

describe("ids and the document route", () => {
  it("rejects malformed and unknown ids with 404 on both the cancel and the document routes", async () => {
    const receipt = await issue();
    for (const id of ["0", "-1", "abc", "1.5", "99999999"]) {
      const res = await cancel(id, cancelInput());
      expect(res.statusCode, id).toBe(404);
      expect(res.json().error).toBe("not_found");
      expect((await t.app.inject({ method: "GET", url: `/api/receipts/${id}/cancellation.pdf` })).statusCode, id).toBe(404);
    }
    expect(cancellationCount()).toBe(0);
    expect((await getReceipt(receipt.id)).status).toBe("issued");
  });

  it("serves the document inline by default with both file names, and records the download", async () => {
    const receipt = await issue();
    await cancel(receipt.id, cancelInput());
    const inline = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf` });
    expect(inline.statusCode).toBe(200);
    expect(inline.headers["content-disposition"]).toContain(`inline; filename="receipt-${receipt.number}-cancelled.pdf"`);
    expect(inline.headers["content-disposition"]).toContain(encodeURIComponent(receipt.pdfFileName.replace(/\.pdf$/, "_cancel.pdf")));
    expect(inline.headers["x-content-type-options"]).toBe("nosniff");
    expect(inline.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(audits("cancellation_downloaded")).toHaveLength(1);
  });
});

describe("isolation and the hours", () => {
  it("cancelling one receipt leaves the customer's other receipt, its hours and its file untouched", async () => {
    const idsA = [entry("2026-09-01", 480)];
    const idsB = [entry("2026-09-02", 480)];
    const a = await issue(form({ amountAgorot: 48_000, workEntryIds: idsA }));
    const b = await issue(form({ amountAgorot: 48_000, workEntryIds: idsB, paymentReference: "4456" }));
    const rowB = receiptRow(b.id);
    const bytesB = t.files.read(rowB.pdf_path as string);

    expect((await cancel(a.id, cancelInput())).statusCode).toBe(201);
    const bAfter = await getReceipt(b.id);
    expect(bAfter.status).toBe("issued");
    expect(bAfter.cancellation).toBeNull();
    expect(receiptRow(b.id)).toEqual(rowB);
    expect(t.files.read(rowB.pdf_path as string).equals(bytesB)).toBe(true);
    expect((await getEntry(idsB[0]!)).billedReceiptId).toBe(b.id);
    expect((await getEntry(idsA[0]!)).billedReceiptId).toBeNull();
    expect(cancelDocs()).toEqual([cancellationPath(receiptRow(a.id).pdf_path as string)]);
    expect((await archive()).totals).toMatchObject({ receiptCount: 2, countedCount: 1, incomeAgorot: 48_000, cancelledCount: 1, cancelledAgorot: 48_000 });

    // B can still be cancelled on its own afterwards.
    expect((await cancel(b.id, cancelInput("גם זו"))).statusCode).toBe(201);
    expect(cancellationCount()).toBe(2);
  });

  it("a released entry can be edited but never deleted; while billed it is locked", async () => {
    const id = entry("2026-09-03", 120);
    const receipt = await issue(form({ amountAgorot: 12_000, workEntryIds: [id] }));
    const edit = { workDate: "2026-09-03", customerId, minutes: 90, description: "אימון קצר", hourlyRateAgorot: 6000 };
    const locked = await t.app.inject({ method: "PUT", url: `/api/work-entries/${id}`, payload: edit });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error).toBe("entry_locked");
    expect(locked.json().message).toContain("ביטול הקבלה ישחרר אותו");

    await cancel(receipt.id, cancelInput());
    const edited = await t.app.inject({ method: "PUT", url: `/api/work-entries/${id}`, payload: edit });
    expect(edited.statusCode, edited.payload).toBe(200);
    expect((edited.json() as WorkEntry).minutes).toBe(90);
    const unbilled = (await t.app.inject({ method: "GET", url: `/api/work-entries?month=2026-09&status=unbilled` })).json() as { entries: WorkEntry[] };
    expect(unbilled.entries.map((e) => e.id)).toContain(id);

    const del = await t.app.inject({ method: "DELETE", url: `/api/work-entries/${id}` });
    expect(del.statusCode).toBe(409);
    expect(del.json().error).toBe("entry_history");
    expect(del.json().message).toBe("הרישום הופיע בקבלה שבוטלה, ולכן נשמר להיסטוריה ואי אפשר למחוק אותו. אפשר לערוך אותו.");
    expect(() => t.db.prepare("DELETE FROM work_entries WHERE id = ?").run(id)).toThrow(/has been billed and cannot be deleted/);
    // The link keeps the snapshot as billed (120 minutes), not the edit.
    expect((await getReceipt(receipt.id)).workEntries).toEqual([expect.objectContaining({ workEntryId: id, minutes: 120 })]);
  });

  it("a cancelled receipt can never take hours (DB trigger), and the database refuses to cancel an imported one", async () => {
    const receipt = await issue();
    await cancel(receipt.id, cancelInput());
    expect(() => linkWork(t.db, receipt.id, entry("2026-09-04", 60))).toThrow(/cannot bill hours on a cancelled receipt/);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipt_work_entries").pluck().get()).toBe(0);

    const imported = insertReceipt(t.db, customerId, { source_system: "ypay", number: 700001, pdf_path: "archive/2025/09/700001_x_ypay.pdf" });
    expect(() =>
      t.db
        .prepare(
          `INSERT INTO cancellations (receipt_id, cancel_token, cancel_date, cancelled_at, reason, pdf_path, pdf_sha256, created_at)
           VALUES (?, 'imported-token', ?, '2026-10-19T10:00:00.000Z', 'x', 'archive/2025/09/700001_x_ypay_cancel.pdf', ?, '2026-10-19T10:00:00.000Z')`,
        )
        .run(imported, today, "d".repeat(64)),
    ).toThrow(/only receipts issued by this app can be cancelled/);
  });

  it("the duplicate warnings of a new receipt ignore a cancelled one, and the payment can be re-issued", async () => {
    const receipt = await issue();
    const before = await check(form({ paymentDate: daysAgo(4) }));
    expect(before.warnings).toHaveLength(2); // same amount within 7 days + same reference
    await cancel(receipt.id, cancelInput("הופקה בטעות"));
    const after = await check(form({ paymentDate: daysAgo(4) }));
    expect(after.warnings).toEqual([]);
    const reissued = await issue(form());
    expect(reissued.number).toBe(receipt.number + 1);
    expect((await check(form({ paymentDate: daysAgo(4) }))).warnings.join(" ")).toContain(`קבלה ${reissued.number}`);
  });
});

describe("archive and customer views", () => {
  it("the status filter separates cancelled from issued; the customer's history lists both and its figures leave the cancelled one out", async () => {
    const kept = await issue(form({ paymentDate: daysAgo(3) }));
    const gone = await issue(form({ paymentDate: daysAgo(1), amountAgorot: 50_000, paymentReference: "4456" }));
    await cancel(gone.id, cancelInput());

    const cancelled = await archive("year=all&status=cancelled");
    expect(cancelled.receipts.map((r) => r.id)).toEqual([gone.id]);
    expect(cancelled.receipts[0]).toMatchObject({ status: "cancelled", countsInIncome: false });
    expect(cancelled.totals).toMatchObject({ receiptCount: 1, countedCount: 0, incomeAgorot: 0, cancelledCount: 1, cancelledAgorot: 50_000 });
    const issued = await archive("year=all&status=issued");
    expect(issued.receipts.map((r) => r.id)).toEqual([kept.id]);

    const history = await archive(`year=all&customerId=${customerId}`);
    expect(history.receipts.map((r) => [r.id, r.status])).toEqual([
      [gone.id, "cancelled"],
      [kept.id, "issued"],
    ]);
    const customer = (await t.app.inject({ method: "GET", url: `/api/customers/${customerId}` })).json();
    expect(customer).toMatchObject({ receiptCount: 2, countedReceiptCount: 1, cancelledReceiptCount: 1, incomeAgorot: 320_000, lastPaymentDate: daysAgo(3) });
    const list = (await t.app.inject({ method: "GET", url: "/api/receipts" })).json() as Receipt[];
    expect(list.find((r) => r.id === gone.id)?.status).toBe("cancelled");
  });

  it("the cancellation document is rendered from the snapshots taken at issue, not from today's settings or customer record", async () => {
    const receipt = await issue();
    await t.app.inject({ method: "PUT", url: "/api/settings", payload: { ...VALID_SETTINGS, businessName: "שם עסק חדש" } });
    const renamed = await t.app.inject({
      method: "PUT",
      url: `/api/customers/${customerId}`,
      payload: { name: "לקוחה בשם חדש", taxId: null, email: null, phone: null, address: null, notes: null, hourlyRateAgorot: 6000 },
    });
    expect(renamed.statusCode, renamed.payload).toBe(200);

    expect((await cancel(receipt.id, cancelInput())).statusCode).toBe(201);
    expect(fake.lastHtml).toContain(VALID_SETTINGS.businessName);
    expect(fake.lastHtml).toContain("לקוחה בדיונית");
    expect(fake.lastHtml).not.toContain("שם עסק חדש");
    expect(fake.lastHtml).not.toContain("לקוחה בשם חדש");
    expect(fake.lastHtml).toContain(String(receipt.number));
  });
});

describe("retries and races", () => {
  it("after a PDF failure the same token succeeds on retry", async () => {
    const receipt = await issue();
    const input = cancelInput();
    fake.fail = true;
    expect((await cancel(receipt.id, input)).statusCode).toBe(500);
    fake.fail = false;
    const res = await cancel(receipt.id, input);
    expect(res.statusCode, res.payload).toBe(201);
    expect((res.json() as CancelResult).replayed).toBe(false);
    expect(cancellationCount()).toBe(1);
    expect(cancelDocs()).toHaveLength(1);
    expect(pendingCancelFiles()).toEqual([]);
  });

  it("three parallel requests with different tokens: exactly one cancels, the others are told it is already cancelled", async () => {
    const receipt = await issue();
    fake.calls = 0; // the issue above rendered once
    fake.delayMs = 20;
    const results = await Promise.all(["א", "ב", "ג"].map((r) => cancel(receipt.id, cancelInput(r))));
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    for (const r of results.filter((r) => r.statusCode === 409)) expect(r.json().error).toBe("already_cancelled");
    expect(fake.calls).toBe(1);
    expect(cancellationCount()).toBe(1);
    expect(cancelDocs()).toHaveLength(1);
    expect(pendingCancelFiles()).toEqual([]);
    expect(audits("cancelled")).toHaveLength(1);
  });

  it("three parallel requests with the same token: one 201 and two replays, one row", async () => {
    const receipt = await issue();
    fake.calls = 0;
    fake.delayMs = 20;
    const input = cancelInput("לחיצה כפולה");
    const results = await Promise.all([cancel(receipt.id, input), cancel(receipt.id, input), cancel(receipt.id, input)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
    expect(results.filter((r) => (r.json() as CancelResult).replayed)).toHaveLength(2);
    const hashes = new Set(results.map((r) => (r.json() as CancelResult).receipt.cancellation!.pdfSha256));
    expect(hashes.size).toBe(1);
    expect(fake.calls).toBe(1);
    expect(cancellationCount()).toBe(1);
    expect(cancelDocs()).toHaveLength(1);
  });
});

describe("the record on disk and in the audit log", () => {
  it("the audit event carries exactly the documented fields, consistent with the row and both files", async () => {
    const receipt = await issue();
    const res = await cancel(receipt.id, cancelInput("סיבה לדוגמה"));
    const cancellation = (res.json() as CancelResult).receipt.cancellation!;
    const originalPath = receiptRow(receipt.id).pdf_path as string;
    const detail = JSON.parse(audits("cancelled")[0]!);
    expect(Object.keys(detail).sort()).toEqual(["cancelDate", "number", "originalPath", "originalSha256", "path", "reason", "releasedWorkEntryIds", "sha256"]);
    expect(detail).toEqual({
      number: receipt.number,
      reason: "סיבה לדוגמה",
      cancelDate: today,
      path: cancellationPath(originalPath),
      sha256: cancellation.pdfSha256,
      originalPath,
      originalSha256: receipt.pdfSha256,
      releasedWorkEntryIds: [],
    });
    expect(sha256(t.files.read(detail.path))).toBe(detail.sha256);
    expect(detail.sha256).not.toBe(detail.originalSha256);
    expect(cancellation.cancelledAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(t.db.prepare("SELECT COUNT(*) FROM audit_events WHERE entity = 'receipt' AND entity_id = ? AND action = 'cancelled'").pluck().get(receipt.id)).toBe(1);
  });

  it("a tampered ORIGINAL of a cancelled receipt is reported as its original; the cancellation document is still served", async () => {
    const receipt = await issue();
    await cancel(receipt.id, cancelInput());
    const originalPath = receiptRow(receipt.id).pdf_path as string;
    const abs = path.join(t.dataDir, originalPath);
    fs.chmodSync(abs, 0o666);
    fs.appendFileSync(abs, "tampered");

    const report = recoverAndVerifyArchive(t.db, t.files);
    expect(report.problems).toEqual([{ receiptId: receipt.id, number: receipt.number, path: originalPath, problem: "hash_mismatch", document: "original" }]);
    const original = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` });
    expect(original.json().error).toBe("pdf_integrity");
    expect(original.statusCode).toBeGreaterThanOrEqual(400);
    const doc = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/cancellation.pdf` });
    expect(doc.statusCode).toBe(200);
    expect(sha256(doc.rawPayload)).toBe((await getReceipt(receipt.id)).cancellation!.pdfSha256);
  });

  // Regression (fixed): the already_cancelled message once took its date from cancelled_at (UTC) instead of
  // cancel_date (Israel). A cancellation made after midnight Israel time but before midnight UTC
  // shows yesterday's date to the user.
  it("the already_cancelled message shows the Israel cancellation date, not the UTC one", async () => {
    const receipt = await issue();
    t.db
      .prepare(
        `INSERT INTO cancellations (receipt_id, cancel_token, cancel_date, cancelled_at, reason, pdf_path, pdf_sha256, created_at)
         VALUES (?, 'late-night-token', '2026-10-19', '2026-10-18T22:30:00.000Z', 'טעות', ?, ?, '2026-10-18T22:30:00.000Z')`,
      )
      .run(receipt.id, cancellationPath(receiptRow(receipt.id).pdf_path as string), "e".repeat(64));
    const res = await cancel(receipt.id, cancelInput("שוב"));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("already_cancelled");
    expect(res.json().message).toContain("19/10/2026");
  });
});
