/**
 * Receipt issuing (Step 5) through the API, over an in-memory DB and a throwaway data directory.
 * Chrome is replaced by FakePdfRenderer except in the last block, which renders real PDFs.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../server/app.js";
import { issueReceipt, archivePath, fileSlug } from "../server/domain/receipts.js";
import { ChromePdfRenderer, findBrowserExecutable } from "../server/pdf/renderer.js";
import { LocalFileStore } from "../server/storage/file-store.js";
import { todayInIsrael } from "../shared/format.js";
import type { IssueResult, Receipt, ReceiptCheck } from "../shared/api-types.js";
import { testApp, TINY_PNG, VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";
import { hasPdftotext, inspectPdf, pdftotext } from "./helpers/pdf.js";

const today = todayInIsrael();
const daysAgo = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
let customerId: number;

async function setup(pdf = new FakePdfRenderer()) {
  fake = pdf;
  t = testApp({ pdf });
  await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  const res = await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: 'לקוחה לדוגמה בע"מ' } });
  customerId = res.json().id;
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
    internalNote: "הערה פרטית לבדיקה",
    ...overrides,
  };
}

const issue = (payload: unknown) => t.app.inject({ method: "POST", url: "/api/receipts", payload: payload as object });
const counter = () => t.db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
const receiptCount = () => t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number;
const archiveFiles = () => t.files.list("archive");
const pendingFiles = () => t.files.list("tmp/issuing");

beforeEach(() => setup());
afterEach(() => t.cleanup());

describe("issuing a receipt", () => {
  it("assigns the next number, stores the original once, read-only, with its hash and snapshots", async () => {
    const res = await issue(form());
    expect(res.statusCode).toBe(201);
    const { receipt, replayed } = res.json() as IssueResult;
    expect(replayed).toBe(false);
    expect(receipt).toMatchObject({
      number: 800005,
      status: "issued",
      sourceSystem: "app",
      issueDate: today,
      paymentDate: daysAgo(2),
      amountAgorot: 320_000,
      paymentMethod: "bank_transfer",
      bankCode: "12",
      branch: "0345",
      accountNumber: "0067890123",
      paymentReference: "4455",
      customerName: 'לקוחה לדוגמה בע"מ',
      description: "ליווי ועיצוב (חודש ספטמבר)",
      internalNote: "הערה פרטית לבדיקה",
      withholdingAgorot: 0,
    });
    expect(receipt.business).toMatchObject({ name: VALID_SETTINGS.businessName, businessId: VALID_SETTINGS.businessId, customerLabel: "עבור" });
    expect(receipt.customer).toEqual({ name: 'לקוחה לדוגמה בע"מ', taxId: null, address: null, email: null, phone: null });
    expect(counter()).toBe(800006);

    // The file: filed by payment month, exclusive name, read-only, matching the stored hash.
    const rel = archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ');
    expect(rel).toBe(`archive/${daysAgo(2).slice(0, 4)}/${daysAgo(2).slice(5, 7)}/800005_לקוחה-לדוגמה-בעמ.pdf`);
    expect(archiveFiles()).toEqual([rel]);
    expect(receipt.pdfFileName).toBe("800005_לקוחה-לדוגמה-בעמ.pdf");
    const abs = path.join(t.dataDir, rel);
    expect(fs.statSync(abs).mode & 0o222).toBe(0);
    expect(sha256(fs.readFileSync(abs))).toBe(receipt.pdfSha256);

    // Rendered once, as the original, with what was entered; the private note is never printed.
    expect(fake.calls).toBe(1);
    expect(fake.lastHtml).toContain('קבלה <bdi dir="ltr">800005</bdi> (מקור)');
    expect(fake.lastHtml).not.toContain("טיוטה");
    expect(fake.lastHtml).not.toContain("הערה פרטית");

    const events = t.db.prepare("SELECT action FROM audit_events WHERE entity = 'receipt' AND entity_id = ?").pluck().all(receipt.id);
    expect(events).toEqual(["issued"]);
  });

  it("takes the issue date from the server clock, never from the request", async () => {
    const res = await issue(form({ issueDate: "2020-01-01" }));
    expect(res.json().receipt.issueDate).toBe(today);
  });

  it("drops payment fields the method doesn't use", async () => {
    const res = await issue(form({ paymentMethod: "bit", paymentReference: "BIT-1" }));
    expect(res.json().receipt).toMatchObject({ paymentMethod: "bit", bankCode: null, branch: null, accountNumber: null, paymentReference: "BIT-1" });
    const cash = await issue(form({ paymentMethod: "cash", amountAgorot: 1000 }));
    expect(cash.json().receipt).toMatchObject({ paymentMethod: "cash", paymentReference: null, bankCode: null });
  });

  it("numbers receipts sequentially, with no gap after a failed attempt", async () => {
    expect((await issue(form())).json().receipt.number).toBe(800005);
    fake.fail = true;
    expect((await issue(form())).statusCode).toBe(500);
    fake.fail = false;
    expect((await issue(form({ amountAgorot: 1000 }))).json().receipt.number).toBe(800006);
    expect((await issue(form({ amountAgorot: 2000 }))).json().receipt.number).toBe(800007);
    expect(archiveFiles()).toHaveLength(3);
  });

  it("makes the receipt available in the list, the details and the customer's count", async () => {
    const { receipt } = (await issue(form())).json() as IssueResult;
    const list = (await t.app.inject({ method: "GET", url: "/api/receipts" })).json();
    expect(list).toEqual([expect.objectContaining({ id: receipt.id, number: 800005, customerName: 'לקוחה לדוגמה בע"מ', status: "issued" })]);
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}` })).json()).toEqual(receipt);
    expect((await t.app.inject({ method: "GET", url: `/api/customers/${customerId}` })).json().receiptCount).toBe(1);
    expect((await t.app.inject({ method: "GET", url: "/api/receipts/999" })).statusCode).toBe(404);
  });
});

describe("validation", () => {
  it("lists every missing required field and issues nothing", async () => {
    const res = await issue({ issueToken: crypto.randomUUID() });
    expect(res.statusCode).toBe(400);
    expect(Object.keys(res.json().fields).sort()).toEqual(["amountAgorot", "customerId", "paymentDate", "paymentMethod"]);
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(archiveFiles()).toEqual([]);
    expect(fake.calls).toBe(0);
  });

  it("requires an issue token for issuing (but not for preview)", async () => {
    const { issueToken: _, ...noToken } = form();
    expect((await issue(noToken)).json().fields).toHaveProperty("issueToken");
    expect((await issue({ ...noToken, issueToken: "not-a-uuid" })).json().fields).toHaveProperty("issueToken");
  });

  it.each([
    ["zero", 0],
    ["negative", -100],
    ["fractional agorot", 12.5],
    ["a string", "100"],
    ["over ₪10,000,000", 1_000_000_001],
    ["NaN-like null", null],
  ])("rejects an amount that is %s", async (_label, amountAgorot) => {
    const res = await issue(form({ amountAgorot }));
    expect(res.statusCode).toBe(400);
    expect(res.json().fields).toHaveProperty("amountAgorot");
    expect(counter()).toBe(800005);
  });

  it("refuses a future payment date except for a post-dated cheque (which is flagged)", async () => {
    const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const res = await issue(form({ paymentDate: tomorrow }));
    expect(res.statusCode).toBe(400);
    expect(res.json().fields.paymentDate).toContain("צ'ק דחוי");
    const check = await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form({ paymentDate: tomorrow, paymentMethod: "cheque" }) });
    expect(check.statusCode).toBe(200);
    expect((check.json() as ReceiptCheck).warnings.join(" ")).toContain("צ'ק דחוי");
  });

  it("rejects invalid dates, unknown and archived customers", async () => {
    expect((await issue(form({ paymentDate: "2026-02-30" }))).json().fields).toHaveProperty("paymentDate");
    expect((await issue(form({ customerId: 9999 }))).json().fields.customerId).toBe("הלקוח לא נמצא");
    await t.app.inject({ method: "POST", url: `/api/customers/${customerId}/archive` });
    expect((await issue(form())).json().fields.customerId).toContain("בארכיון");
    expect(receiptCount()).toBe(0);
  });

  it("refuses to issue until the business details are complete", async () => {
    const fresh = testApp({ pdf: new FakePdfRenderer() });
    try {
      const c = (await fresh.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוח" } })).json();
      const res = await fresh.app.inject({ method: "POST", url: "/api/receipts", payload: form({ customerId: c.id }) });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe("settings_incomplete");
    } finally {
      await fresh.cleanup();
    }
  });
});

describe("validation messages", () => {
  it("answers malformed requests in Hebrew only", async () => {
    const english = /[a-z]{4,}/i;
    for (const payload of [undefined, [], { ...form(), description: 5 }, { ...form(), customerId: "x" }]) {
      const res = await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: payload as object });
      expect(res.statusCode).toBe(400);
      for (const msg of [res.json().message, ...Object.values(res.json().fields ?? {})]) expect(String(msg)).not.toMatch(english);
    }
  });

  it("calls a huge amount too high, not 'not whole'", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form({ amountAgorot: 1e21 }) });
    expect(res.json().fields.amountAgorot).toContain("גבוה");
  });

  it("accepts a post-dated cheque up to a year ahead, not beyond", async () => {
    const ahead = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const cheque = (date: string) =>
      t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form({ paymentMethod: "cheque", paymentDate: date }) });
    expect((await cheque(ahead(300))).statusCode).toBe(200);
    const far = await cheque(ahead(400));
    expect(far.statusCode).toBe(400);
    expect(far.json().fields.paymentDate).toContain("עד שנה");
    expect((await cheque("9999-12-31")).statusCode).toBe(400);
  });
});

describe("double clicks and retries (I8)", () => {
  it("two simultaneous requests with the same token issue one receipt", async () => {
    fake.delayMs = 50; // keep the first request busy rendering while the second arrives
    const payload = form();
    const [a, b] = await Promise.all([issue(payload), issue(payload)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().receipt.id).toBe(b.json().receipt.id);
    expect([a.json().replayed, b.json().replayed].sort()).toEqual([false, true]);
    expect(receiptCount()).toBe(1);
    expect(fake.calls).toBe(1);
    expect(counter()).toBe(800006);
  });

  it("a repeated request returns the original receipt; a reused token with other data is refused", async () => {
    const payload = form();
    const first = (await issue(payload)).json() as IssueResult;
    const again = await issue(payload);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ receipt: first.receipt, replayed: true });
    const changed = await issue({ ...payload, amountAgorot: 999 });
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ error: "token_conflict", fields: { receiptId: String(first.receipt.id) } });
    expect(receiptCount()).toBe(1);
  });

  it("a reused token with any stored field changed is refused, not answered with the old receipt", async () => {
    const payload = form();
    await issue(payload);
    const edits = {
      description: "תיאור אחר לגמרי",
      paymentReference: "9999",
      bankCode: "20",
      branch: "0999",
      accountNumber: "11111",
      internalNote: "הערה אחרת",
    };
    for (const [field, value] of Object.entries(edits)) {
      const res = await issue({ ...payload, [field]: value });
      expect(res.statusCode, field).toBe(409);
      expect(res.json().error).toBe("token_conflict");
    }
    // Whitespace the form trims anyway is not a difference.
    expect((await issue({ ...payload, description: ` ${payload.description} ` })).statusCode).toBe(200);
    expect(receiptCount()).toBe(1);
  });

  it("treats the same token in upper case as the same token", async () => {
    const payload = form();
    await issue(payload);
    const res = await issue({ ...payload, issueToken: payload.issueToken.toUpperCase() });
    expect(res.statusCode).toBe(200);
    expect(res.json().replayed).toBe(true);
    expect(receiptCount()).toBe(1);
  });

  it("simultaneous requests with different tokens get consecutive numbers", async () => {
    fake.delayMs = 20;
    const results = await Promise.all([1, 2, 3].map((i) => issue(form({ amountAgorot: i * 1000 }))));
    expect(results.map((r) => r.json().receipt.number).sort()).toEqual([800005, 800006, 800007]);
    expect(archiveFiles()).toHaveLength(3);
  });
});

describe("failures leave no trace and use no number", () => {
  const nothingChanged = () => {
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(archiveFiles()).toEqual([]);
    expect(pendingFiles()).toEqual([]);
  };

  it("PDF generation failure", async () => {
    fake.fail = true;
    const res = await issue(form());
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: "pdf_failed" });
    expect(res.json().message).toContain("לא נצרך מספר");
    nothingChanged();
    fake.fail = false;
    expect((await issue(form())).json().receipt.number).toBe(800005);
  });

  it("database failure on insert", async () => {
    t.db.exec("CREATE TEMP TRIGGER simulate_db_failure BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'simulated disk I/O error'); END");
    const res = await issue(form());
    expect(res.statusCode).toBe(409);
    nothingChanged();
    t.db.exec("DROP TRIGGER simulate_db_failure");
    expect((await issue(form())).json().receipt.number).toBe(800005);
  });

  it("failure after the file was written, before commit: the row rolls back and the file is deleted", async () => {
    const deps = { db: t.db, files: t.files, pdf: fake };
    let fileExisted = false;
    await expect(
      issueReceipt(deps, form(), {
        afterFileWritten: () => {
          // Not in the archive yet: only committed receipts' files ever get there.
          fileExisted = pendingFiles().length === 1 && archiveFiles().length === 0;
          throw new Error("simulated failure between file write and commit");
        },
      }),
    ).rejects.toMatchObject({ code: "issue_failed" });
    expect(fileExisted).toBe(true);
    nothingChanged();
    expect((await issueReceipt(deps, form())).receipt.number).toBe(800005);
  });

  it("the counter moving during rendering aborts the issue cleanly", async () => {
    fake.duringRender = () => t.db.prepare("UPDATE receipt_counters SET next_number = 800010").run();
    const res = await issue(form());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("number_changed");
    expect(receiptCount()).toBe(0);
    expect(archiveFiles()).toEqual([]);
    fake.duringRender = undefined;
    expect((await issue(form())).json().receipt.number).toBe(800010);
  });

  it("a disk failure while writing leaves no partial file and does not block the next attempt", async () => {
    const fsync = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
    });
    try {
      const res = await issue(form());
      expect(res.statusCode).toBe(500);
      expect(res.json().error).toBe("issue_failed");
      nothingChanged();
      expect((await issue(form())).json().receipt.number).toBe(800005);
    } finally {
      fsync.mockRestore();
    }
  });

  it("an existing file at the target path is never overwritten", async () => {
    const rel = archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ');
    // Simulate a file appearing during the issue.
    fake.duringRender = () => t.files.writeNew(rel, Buffer.from("someone else's file"));
    const res = await issue(form());
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("data_inconsistent");
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(t.files.read(rel).toString()).toBe("someone else's file");
  });
});

describe("snapshots and the stored original (I11)", () => {
  it("editing the customer afterwards changes neither the receipt nor its PDF", async () => {
    const { receipt } = (await issue(form())).json() as IssueResult;
    const before = (await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).rawPayload;
    await t.app.inject({ method: "PUT", url: `/api/customers/${customerId}`, payload: { name: "שם חדש לגמרי", email: "new@example.com" } });
    const after = (await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}` })).json() as Receipt;
    expect(after.customerName).toBe('לקוחה לדוגמה בע"מ');
    expect(after.customer.email).toBeNull();
    const pdfAfter = (await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).rawPayload;
    expect(pdfAfter.equals(before)).toBe(true);
  });

  it("downloads always return the stored bytes, also after settings and logo change", async () => {
    const { receipt } = (await issue(form())).json() as IssueResult;
    const stored = t.files.read(archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ'));
    const dl = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf?download=1` });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    expect(dl.headers["content-disposition"]).toMatch(/^attachment; filename="receipt-800005.pdf"; filename\*=UTF-8''800005_/);
    expect(dl.rawPayload.equals(stored)).toBe(true);
    expect(sha256(dl.rawPayload)).toBe(receipt.pdfSha256);

    await t.app.inject({ method: "PUT", url: "/api/settings", payload: { ...VALID_SETTINGS, businessName: "שם עסק אחר" } });
    await t.app.inject({ method: "PUT", url: "/api/settings/logo", payload: TINY_PNG, headers: { "content-type": "image/png" } });
    const callsBefore = fake.calls;
    const again = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` });
    expect(again.rawPayload.equals(stored)).toBe(true);
    expect(fake.calls).toBe(callsBefore); // never re-rendered
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}` })).json().business.name).toBe(VALID_SETTINGS.businessName);
  });

  it("has no way to edit or delete an issued receipt", async () => {
    const { receipt } = (await issue(form())).json() as IssueResult;
    for (const method of ["PUT", "PATCH", "DELETE"] as const) {
      expect((await t.app.inject({ method, url: `/api/receipts/${receipt.id}`, payload: {} })).statusCode).toBe(404);
    }
    expect(() => t.db.prepare("UPDATE receipts SET amount_agorot = 1 WHERE id = ?").run(receipt.id)).toThrow(/immutable/);
    expect(() => t.db.prepare("DELETE FROM receipts WHERE id = ?").run(receipt.id)).toThrow(/cannot be deleted/);
  });

  it("refuses to serve a stored original that was changed or removed, and reports it", async () => {
    const { receipt } = (await issue(form())).json() as IssueResult;
    const rel = archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ');
    const abs = path.join(t.dataDir, rel);
    fs.chmodSync(abs, 0o666);
    fs.appendFileSync(abs, "tampered");
    const res = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe("pdf_integrity");

    const restarted = buildApp({ db: t.db, files: t.files, pdf: fake });
    const health = (await restarted.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity.problems).toEqual([{ receiptId: receipt.id, number: 800005, path: rel, problem: "hash_mismatch", document: "original", acknowledged: null }]);
    expect(health.integrity.blocked).toBe(true);
    fs.unlinkSync(abs); // not fs.rmSync: on Windows, Node 24's rmSync silently skips Hebrew file names
    const again = buildApp({ db: t.db, files: t.files, pdf: fake });
    expect((await again.inject({ method: "GET", url: "/api/health" })).json().integrity.problems[0].problem).toBe("missing");
  });
});

describe("preview and check", () => {
  it("previews exactly what was entered, as a draft, without a number or any stored file", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/receipts/preview", payload: form() });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(fake.lastHtml).toContain('קבלה <bdi dir="ltr">000000</bdi> (טיוטה)');
    expect(fake.lastHtml).toContain("לקוחה לדוגמה בע&quot;מ");
    expect(fake.lastHtml).toContain("₪ 3,200.00");
    expect(fake.lastHtml).toContain("ליווי ועיצוב (חודש ספטמבר)");
    expect(fake.lastHtml).not.toContain("800005");
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(t.files.list("")).toEqual([]);
  });

  it("validates before previewing", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/receipts/preview", payload: form({ amountAgorot: 0 }) });
    expect(res.statusCode).toBe(400);
    expect(fake.calls).toBe(0);
  });

  it("summarises the receipt for confirmation and warns about likely duplicates", async () => {
    const check = (await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form() })).json() as ReceiptCheck;
    expect(check).toEqual({
      customerName: 'לקוחה לדוגמה בע"מ',
      amountAgorot: 320_000,
      issueDate: today,
      paymentDate: daysAgo(2),
      paymentMethod: "bank_transfer",
      nextNumber: 800005,
      warnings: [],
      hours: null,
    });
    await issue(form());
    const second = (await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form({ paymentDate: daysAgo(4) }) })).json();
    expect(second.nextNumber).toBe(800006);
    expect(second.warnings).toEqual([
      expect.stringContaining("כבר הופקה ללקוח הזה קבלה 800005 על אותו סכום"),
      expect.stringContaining("האסמכתא 4455 כבר מופיעה בקבלה 800005"),
    ]);
  });

  it("warns when the payment is more than 30 days old", async () => {
    const check = (await t.app.inject({ method: "POST", url: "/api/receipts/check", payload: form({ paymentDate: daysAgo(40) }) })).json();
    expect(check.warnings[0]).toContain("לפני 40 ימים");
  });

  it("offers the customer's last payment details", async () => {
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/last-payment?customerId=${customerId}` })).json()).toBeNull();
    await issue(form());
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/last-payment?customerId=${customerId}` })).json()).toEqual({
      paymentMethod: "bank_transfer",
      bankCode: "12",
      branch: "0345",
      accountNumber: "0067890123",
    });
  });
});

describe("startup recovery", () => {
  it("moves the pending file of an issue that never committed aside, so the number is free again", async () => {
    t.files.writeNew(`tmp/issuing/${crypto.randomUUID()}.pdf`, Buffer.from("%PDF-1.4 left behind by a crash"));
    const restarted = buildApp({ db: t.db, files: t.files, pdf: fake });
    const health = (await restarted.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity.quarantined).toHaveLength(1);
    expect(health.integrity.quarantined[0]).toMatch(/^quarantine\/NOT-ISSUED_/);
    expect(health.integrity).toMatchObject({ problems: [], unrecorded: [], recovered: [] });
    expect(pendingFiles()).toEqual([]);
    const res = await restarted.inject({ method: "POST", url: "/api/receipts", payload: form() });
    expect(res.json().receipt.number).toBe(800005);
    expect(t.db.prepare("SELECT COUNT(*) FROM audit_events WHERE action = 'orphan_quarantined'").pluck().get()).toBe(1);
  });

  it("a committed receipt whose file was not yet moved: issued normally, the file is moved on download", async () => {
    const deps = { db: t.db, files: t.files, pdf: fake };
    const { receipt } = await issueReceipt(deps, form(), {
      afterCommit: () => {
        throw new Error("simulated locked archive folder");
      },
    });
    expect(receipt.number).toBe(800005);
    expect(archiveFiles()).toEqual([]);
    expect(pendingFiles()).toHaveLength(1);

    const dl = await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` });
    expect(dl.statusCode).toBe(200);
    expect(sha256(dl.rawPayload)).toBe(receipt.pdfSha256);
    expect(archiveFiles()).toHaveLength(1);
    expect(pendingFiles()).toEqual([]);
  });

  it("finishes the move into the archive at startup after a crash right after commit", async () => {
    const deps = { db: t.db, files: t.files, pdf: fake };
    const { receipt } = await issueReceipt(deps, form(), {
      afterCommit: () => {
        throw new Error("simulated crash point");
      },
    });
    const restarted = buildApp({ db: t.db, files: t.files, pdf: fake });
    const { integrity } = (await restarted.inject({ method: "GET", url: "/api/health" })).json();
    const rel = archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ');
    expect(integrity).toMatchObject({ recovered: [rel], quarantined: [], unrecorded: [], problems: [] });
    expect(archiveFiles()).toEqual([rel]);
    expect(sha256(t.files.read(rel))).toBe(receipt.pdfSha256);
  });

  it("blocks issuing when the database is older than the archive, and never reuses a number", async () => {
    // What restoring an older app.db leaves: receipt files in the archive with no row.
    const rel = archivePath(daysAgo(2), 800005, 'לקוחה לדוגמה בע"מ');
    t.files.writeNew(rel, Buffer.from("%PDF-1.4 an issued receipt the restored database does not know"));
    t.files.writeNew("archive/2026/10/desktop.ini", Buffer.from("[.ShellClassInfo]")); // not a receipt: ignored
    const restarted = buildApp({ db: t.db, files: t.files, pdf: fake });
    const { integrity } = (await restarted.inject({ method: "GET", url: "/api/health" })).json();
    expect(integrity).toMatchObject({
      unrecorded: [{ path: rel, number: 800005, acknowledged: null }],
      quarantined: [],
      problems: [],
      blocked: true,
    });

    // Left exactly where it is, and both the check and the issue are refused. Nothing moves the counter on its own.
    const check = await restarted.inject({ method: "POST", url: "/api/receipts/check", payload: form() });
    expect(check.statusCode).toBe(409);
    expect(check.json().error).toBe("data_inconsistent");
    expect(check.json().message).toContain("800005");
    const res = await restarted.inject({ method: "POST", url: "/api/receipts", payload: form() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("data_inconsistent");
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(t.files.read(rel).toString()).toContain("an issued receipt");

    // Jumping the counter over the gap is refused too: that would hide the missing record (RECOVERY.md).
    const jump = await restarted.inject({ method: "PUT", url: "/api/settings/receipt-counter", payload: { nextNumber: 800006 } });
    expect(jump.statusCode).toBe(409);
    expect(jump.json().error).toBe("data_inconsistent");
    expect(counter()).toBe(800005);
  });

  it("leaves committed receipts alone", async () => {
    await issue(form());
    const restarted = buildApp({ db: t.db, files: t.files, pdf: fake });
    const { integrity } = (await restarted.inject({ method: "GET", url: "/api/health" })).json();
    expect(integrity).toMatchObject({ receiptsChecked: 1, quarantined: [], recovered: [], unrecorded: [], problems: [] });
  });

  it("makes safe file names", () => {
    expect(fileSlug('מרפאת השקד בע"מ')).toBe("מרפאת-השקד-בעמ");
    expect(fileSlug("Acme / Design: Ltd.")).toBe("Acme-Design-Ltd");
    expect(fileSlug("שָׁלוֹם")).toBe("שלום");
    expect(fileSlug("???")).toBe("customer");
    expect(fileSlug("א".repeat(80))).toHaveLength(40);
  });
});

const browser = findBrowserExecutable(process.env.CHROME_PATH);

describe.skipIf(!browser)("issued PDF (Chrome/Edge)", () => {
  it("is the approved template with the real data, marked מקור, Hebrew in reading order", async () => {
    await t.cleanup();
    const chrome = new ChromePdfRenderer(browser);
    await setup(chrome as unknown as FakePdfRenderer);
    const { receipt } = (await issue(form())).json() as IssueResult;
    const pdf = (await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).rawPayload;
    const s = inspectPdf(pdf);
    expect(s.pageCount).toBe(1);
    expect(s.info.title).toBe("קבלה 800005 (מקור)");
    expect(s.info.author).toBe(VALID_SETTINGS.businessName);
    expect(s.fonts.every((f) => /Heebo/.test(f.baseFont) && f.embedded)).toBe(true);
    if (hasPdftotext) {
      const text = pdftotext(pdf)!;
      for (const s of ["קבלה", "800005", "מקור", 'לקוחה לדוגמה בע"מ', "₪ 3,200.00", "העברה בנקאית", "ליווי ועיצוב (חודש ספטמבר)", VALID_SETTINGS.businessName]) {
        expect(text, s).toContain(s);
      }
      expect(text).not.toContain("טיוטה");
      expect(text).not.toContain("הערה פרטית");
    }
  }, 30_000);
});
