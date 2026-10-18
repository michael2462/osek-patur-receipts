/**
 * Step 7: a receipt built from hours (I12). The draft endpoint, the check, and issuing with work
 * entries linked atomically, over an in-memory DB with a fake PDF renderer. Synthetic data only.
 */
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { issueReceipt } from "../server/domain/receipts.js";
import { commonDescription, hoursText, monthRangeLabel, suggestedDescription, summarize } from "../server/domain/hours-billing.js";
import { entryAmountAgorot } from "../shared/hours.js";
import { todayInIsrael } from "../shared/format.js";
import type { HoursDraft, IssueResult, Receipt, ReceiptCheck, WorkEntry } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { cancel } from "./helpers/db.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const today = todayInIsrael();
const daysAgo = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
let customerId: number;
let otherCustomerId: number;

async function setup() {
  fake = new FakePdfRenderer();
  t = testApp({ pdf: fake });
  await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  customerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה לדוגמה", hourlyRateAgorot: 6000 } })).json().id;
  otherCustomerId = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוח אחר" } })).json().id;
}

/** Inserts directly: any date (the API refuses future dates, and "today" is fine but variable). */
function entry(o: { customer?: number; date: string; minutes: number; rate?: number | null; description?: string | null }): number {
  const ts = "2026-10-17T10:00:00.000Z";
  const r = t.db
    .prepare(
      `INSERT INTO work_entries (work_date, customer_id, minutes, description, hourly_rate_agorot, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(o.date, o.customer ?? customerId, o.minutes, o.description === undefined ? "אימוני קרוספיט" : o.description, o.rate === undefined ? 6000 : o.rate, ts, ts);
  return Number(r.lastInsertRowid);
}

/** Four 8-hour days in September 2026 at ₪60: 32 h = ₪1,920.00 (the plan's example). */
function septemberWeek(): number[] {
  return [1, 2, 3, 4].map((d) => entry({ date: `2026-09-0${d}`, minutes: 480 }));
}

function form(overrides: Record<string, unknown> = {}) {
  return {
    issueToken: crypto.randomUUID(),
    customerId,
    paymentDate: daysAgo(1),
    amountAgorot: 192_000,
    paymentMethod: "bank_transfer",
    bankCode: null,
    branch: null,
    accountNumber: null,
    paymentReference: null,
    description: "אימוני קרוספיט, ספטמבר 2026, 32 שעות",
    internalNote: null,
    ...overrides,
  };
}

const issue = (payload: unknown) => t.app.inject({ method: "POST", url: "/api/receipts", payload: payload as object });
const check = (payload: unknown) => t.app.inject({ method: "POST", url: "/api/receipts/check", payload: payload as object });
const draft = (ids: number[], customer = customerId) =>
  t.app.inject({ method: "GET", url: `/api/receipts/hours-draft?customerId=${customer}&ids=${ids.join(",")}` });
const getEntry = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/work-entries/${id}` })).json() as WorkEntry;
const counter = () => t.db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
const receiptCount = () => t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number;
const linkCount = () => t.db.prepare("SELECT COUNT(*) FROM receipt_work_entries").pluck().get() as number;
const archiveFiles = () => t.files.list("archive");
const pendingFiles = () => t.files.list("tmp/issuing");

beforeEach(() => setup());
afterEach(() => t.cleanup());

// ---------------------------------------------------------------------------------------------

describe("suggested description (pure)", () => {
  it("writes whole hours as a number and the rest as H:MM", () => {
    expect(hoursText(1920)).toBe("32");
    expect(hoursText(1950)).toBe("32:30");
    expect(hoursText(20)).toBe("0:20");
    expect(hoursText(60)).toBe("1");
  });

  it("labels one month, a range within a year and a range across years", () => {
    expect(monthRangeLabel(["2026-09", "2026-09"])).toBe("ספטמבר 2026");
    expect(monthRangeLabel(["2026-10", "2026-09"])).toBe("ספטמבר–אוקטובר 2026");
    expect(monthRangeLabel(["2025-12", "2026-01"])).toBe("דצמבר 2025–ינואר 2026");
    expect(monthRangeLabel([])).toBeNull();
  });

  it("picks the most frequent description, ignoring blanks, with a generic fallback", () => {
    expect(commonDescription(["אימון", " ", null, "ייעוץ", "אימון"])).toBe("אימון");
    expect(commonDescription(["א", "ב"])).toBe("א"); // tie: first seen
    expect(commonDescription([null, "", undefined])).toBe("שעות עבודה");
  });

  it("composes the plan's example: 'אימוני קרוספיט, ספטמבר 2026, 32 שעות'", () => {
    const lines = [1, 2, 3, 4].map((d) => ({ workDate: `2026-09-0${d}`, minutes: 480, description: "אימוני קרוספיט" }));
    expect(suggestedDescription(lines)).toBe("אימוני קרוספיט, ספטמבר 2026, 32 שעות");
    expect(suggestedDescription([{ workDate: "2026-09-30", minutes: 90, description: null }, { workDate: "2026-10-01", minutes: 60, description: null }])).toBe(
      "שעות עבודה, ספטמבר–אוקטובר 2026, 2:30 שעות",
    );
  });

  it("totals are sums of per-line amounts, rounded half-up per line", () => {
    // 32 h × ₪60 = ₪1,920.00; 20 min × ₪1.00 = 33.33… → 33 agorot.
    expect(entryAmountAgorot(1920, 6000)).toBe(192_000);
    expect(entryAmountAgorot(20, 100)).toBe(33);
    const line = (minutes: number, rate: number) => ({ workEntryId: 1, workDate: "2026-09-01", minutes, hourlyRateAgorot: rate, amountAgorot: entryAmountAgorot(minutes, rate), description: null });
    const s = summarize([line(20, 100), line(20, 100), line(20, 100)]);
    expect(s).toMatchObject({ entryCount: 3, minutes: 60, amountAgorot: 99, month: "2026-09" }); // 3 × 33, not round(60 × 100 / 60) = 100
  });
});

// ---------------------------------------------------------------------------------------------

describe("GET /api/receipts/hours-draft", () => {
  it("returns the billable lines, totals and a suggested description", async () => {
    const ids = septemberWeek();
    const res = await draft(ids);
    expect(res.statusCode).toBe(200);
    const d = res.json() as HoursDraft;
    expect(d).toMatchObject({
      customerId,
      customerName: "לקוחה לדוגמה",
      entryCount: 4,
      minutes: 1920,
      amountAgorot: 192_000,
      month: "2026-09",
      suggestedDescription: "אימוני קרוספיט, ספטמבר 2026, 32 שעות",
      problems: [],
    });
    expect(d.entries.map((l) => l.workEntryId)).toEqual(ids);
    expect(d.entries[0]).toEqual({ workEntryId: ids[0], workDate: "2026-09-01", minutes: 480, hourlyRateAgorot: 6000, amountAgorot: 48_000, description: "אימוני קרוספיט" });
  });

  it("reports problems per entry and leaves them out of the totals", async () => {
    const ok = entry({ date: "2026-09-01", minutes: 480 });
    const unrated = entry({ date: "2026-09-02", minutes: 60, rate: null });
    const foreign = entry({ date: "2026-09-03", minutes: 60, customer: otherCustomerId });
    const billedId = entry({ date: "2026-09-04", minutes: 60 });
    const first = (await issue(form({ amountAgorot: 6000, workEntryIds: [billedId], description: null }))).json() as IssueResult;
    expect(first.receipt.number).toBe(800005);

    const d = (await draft([ok, unrated, foreign, billedId, 9999])).json() as HoursDraft;
    expect(d.entries.map((l) => l.workEntryId)).toEqual([ok]);
    expect(d).toMatchObject({ entryCount: 1, minutes: 480, amountAgorot: 48_000, suggestedDescription: "אימוני קרוספיט, ספטמבר 2026, 8 שעות" });
    expect(d.problems.map((p) => p.workEntryId)).toEqual([unrated, foreign, billedId, 9999]);
    expect(d.problems[0]!.reason).toContain("אין תעריף");
    expect(d.problems[1]!.reason).toContain("לקוח אחר");
    expect(d.problems[2]!.reason).toContain("קבלה 800005");
    expect(d.problems[3]!.reason).toContain("לא נמצא");
  });

  it("validates its query", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/receipts/hours-draft?customerId=999&ids=1" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: `/api/receipts/hours-draft?customerId=${customerId}&ids=1,x` })).statusCode).toBe(400);
    const empty = (await t.app.inject({ method: "GET", url: `/api/receipts/hours-draft?customerId=${customerId}&ids=` })).json() as HoursDraft;
    expect(empty).toMatchObject({ entries: [], entryCount: 0, amountAgorot: 0, month: null, suggestedDescription: "", problems: [] });
  });
});

// ---------------------------------------------------------------------------------------------

describe("POST /api/receipts/check with hours", () => {
  it("returns the hours block, with no difference when the amount matches", async () => {
    const ids = septemberWeek();
    const res = await check(form({ workEntryIds: ids }));
    expect(res.statusCode).toBe(200);
    const c = res.json() as ReceiptCheck;
    expect(c.hours).toMatchObject({ entryCount: 4, minutes: 1920, amountAgorot: 192_000, differenceAgorot: 0, month: "2026-09" });
    expect(c.hours!.entries).toHaveLength(4);
    expect(c.warnings).toEqual([]);
    expect(linkCount()).toBe(0);
  });

  it("has hours: null without work entries", async () => {
    expect(((await check(form())).json() as ReceiptCheck).hours).toBeNull();
    expect(((await check(form({ workEntryIds: [] }))).json() as ReceiptCheck).hours).toBeNull();
  });

  it("states the difference explicitly in both directions", async () => {
    const ids = septemberWeek();
    const low = (await check(form({ amountAgorot: 180_000, workEntryIds: ids }))).json() as ReceiptCheck;
    expect(low.hours!.differenceAgorot).toBe(-12_000);
    expect(low.warnings).toEqual([
      "הסכום שהוזן (₪ 1,800.00) נמוך ב־₪ 120.00 משווי השעות שנבחרו (₪ 1,920.00). כל השעות שנבחרו יסומנו כמחויבות במלואן.",
    ]);
    const high = (await check(form({ amountAgorot: 200_000, workEntryIds: ids }))).json() as ReceiptCheck;
    expect(high.hours!.differenceAgorot).toBe(8_000);
    expect(high.warnings[0]).toContain("גבוה ב־₪ 80.00 משווי השעות שנבחרו");
  });

  it("refuses entries that can't be billed", async () => {
    const foreign = entry({ date: "2026-09-03", minutes: 60, customer: otherCustomerId });
    const other = await check(form({ workEntryIds: [foreign] }));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: "hours_other_customer" });

    const unrated = entry({ date: "2026-09-02", minutes: 60, rate: null });
    const res = await check(form({ workEntryIds: [unrated] }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "hours_unrated" });
    expect(res.json().message).toContain("02/09/2026");

    const missing = await check(form({ workEntryIds: [424242] }));
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ error: "hours_not_found" });
  });

  it("validates the ids themselves", async () => {
    expect((await check(form({ workEntryIds: [0] }))).statusCode).toBe(400);
    expect((await check(form({ workEntryIds: ["1"] }))).statusCode).toBe(400);
    expect((await check(form({ workEntryIds: Array.from({ length: 501 }, (_, i) => i + 1) }))).json()).toMatchObject({ error: "validation" });
    expect((await check(form({ workEntryIds: [1, 2], acceptHoursDifference: "yes" }))).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------------

describe("issuing a receipt from hours", () => {
  it("links the entries atomically with their snapshot, locks them, and audits the ids", async () => {
    const ids = septemberWeek();
    const res = await issue(form({ workEntryIds: [...ids, ids[0]!] })); // a duplicate id is harmless
    expect(res.statusCode).toBe(201);
    const { receipt } = res.json() as IssueResult;
    expect(receipt.number).toBe(800005);
    expect(receipt.amountAgorot).toBe(192_000);
    expect(receipt.workEntries).toHaveLength(4);
    expect(receipt.workEntries[0]).toEqual({ workEntryId: ids[0], workDate: "2026-09-01", minutes: 480, hourlyRateAgorot: 6000, amountAgorot: 48_000, description: "אימוני קרוספיט" });
    expect(receipt.workEntries.reduce((s, l) => s + l.amountAgorot, 0)).toBe(192_000);

    // The entries are billed by this receipt and locked.
    for (const id of ids) {
      expect(await getEntry(id)).toMatchObject({ billedReceiptId: receipt.id, billedReceiptNumber: 800005, everBilled: true });
    }
    const locked = await t.app.inject({ method: "PUT", url: `/api/work-entries/${ids[0]}`, payload: { workDate: "2026-09-01", customerId, minutes: 60, description: null } });
    expect(locked.statusCode).toBe(409);

    // The snapshot lives on the link, independent of the entry row.
    const row = t.db.prepare("SELECT * FROM receipt_work_entries WHERE work_entry_id = ?").get(ids[1]) as Record<string, unknown>;
    expect(row).toMatchObject({ receipt_id: receipt.id, work_date: "2026-09-02", minutes: 480, hourly_rate_agorot: 6000, amount_agorot: 48_000, description: "אימוני קרוספיט" });

    const detail = JSON.parse(t.db.prepare("SELECT detail FROM audit_events WHERE entity = 'receipt' AND action = 'issued'").pluck().get() as string);
    expect(detail).toMatchObject({ number: 800005, workEntryIds: ids, hoursMinutes: 1920, hoursAmountAgorot: 192_000 });

    // The PDF template is untouched: hours appear only through the description.
    expect(fake.lastHtml).toContain("אימוני קרוספיט, ספטמבר 2026, 32 שעות");

    // GET /api/receipts/:id carries the lines; a receipt without hours has [].
    const fetched = (await t.app.inject({ method: "GET", url: `/api/receipts/${receipt.id}` })).json() as Receipt;
    expect(fetched.workEntries).toEqual(receipt.workEntries);
    const plain = (await issue(form({ amountAgorot: 1000, description: null }))).json() as IssueResult;
    expect(plain.receipt.workEntries).toEqual([]);
  });

  it("stores the odd rounding example: 20 min × ₪1 = 33 agorot", async () => {
    const id = entry({ date: "2026-09-10", minutes: 20, rate: 100 });
    const { receipt } = (await issue(form({ amountAgorot: 33, workEntryIds: [id] }))).json() as IssueResult;
    expect(receipt.workEntries).toEqual([{ workEntryId: id, workDate: "2026-09-10", minutes: 20, hourlyRateAgorot: 100, amountAgorot: 33, description: "אימוני קרוספיט" }]);
  });

  it("refuses double billing: 409, no receipt, no number, no file", async () => {
    const ids = septemberWeek();
    expect((await issue(form({ workEntryIds: ids }))).statusCode).toBe(201);
    const again = await issue(form({ workEntryIds: [ids[2]!] , amountAgorot: 48_000 }));
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: "hours_already_billed" });
    expect(again.json().message).toContain("קבלה 800005");
    expect(receiptCount()).toBe(1);
    expect(counter()).toBe(800006);
    expect(archiveFiles()).toHaveLength(1);
    expect(linkCount()).toBe(4);
    expect(fake.calls).toBe(1); // refused before rendering
  });

  it("refuses another customer's entries and unrated entries, issuing nothing", async () => {
    const foreign = entry({ date: "2026-09-03", minutes: 60, customer: otherCustomerId });
    const other = await issue(form({ workEntryIds: [foreign], amountAgorot: 6000 }));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ error: "hours_other_customer" });

    const unrated = entry({ date: "2026-09-02", minutes: 60, rate: null });
    const res = await issue(form({ workEntryIds: [unrated], amountAgorot: 6000 }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "hours_unrated" });

    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(archiveFiles()).toEqual([]);
    expect(linkCount()).toBe(0);
    expect(fake.calls).toBe(0);
  });

  it("refuses an amount that differs from the hours value unless accepted explicitly", async () => {
    const ids = septemberWeek();
    const refused = await issue(form({ amountAgorot: 180_000, workEntryIds: ids }));
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "hours_amount_mismatch" });
    expect(refused.json().fields.amountAgorot).toContain("נמוך ב־₪ 120.00");
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(fake.calls).toBe(0);
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBeNull();

    const accepted = await issue(form({ amountAgorot: 180_000, workEntryIds: ids, acceptHoursDifference: true }));
    expect(accepted.statusCode).toBe(201);
    const { receipt } = accepted.json() as IssueResult;
    expect(receipt.amountAgorot).toBe(180_000);
    expect(receipt.workEntries).toHaveLength(4); // every selected entry is billed in full
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBe(receipt.id);
    const detail = JSON.parse(t.db.prepare("SELECT detail FROM audit_events WHERE entity = 'receipt' AND action = 'issued'").pluck().get() as string);
    expect(detail.warnings[0]).toContain("נמוך ב־₪ 120.00");
  });

  it("a failure before commit leaves the entries unbilled and the number unused", async () => {
    const ids = septemberWeek();
    const deps = { db: t.db, files: t.files, pdf: fake };
    let linkedInsideTransaction = 0;
    await expect(
      issueReceipt(deps, form({ workEntryIds: ids }), {
        afterFileWritten: () => {
          linkedInsideTransaction = linkCount();
          throw new Error("simulated failure between file write and commit");
        },
      }),
    ).rejects.toMatchObject({ code: "issue_failed" });
    expect(linkedInsideTransaction).toBe(4); // written in the transaction…
    expect(linkCount()).toBe(0); // …and rolled back with the row
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(archiveFiles()).toEqual([]);
    expect(pendingFiles()).toEqual([]);
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBeNull();

    // Nothing is stuck: the same hours issue fine next time.
    const ok = await issueReceipt(deps, form({ workEntryIds: ids }));
    expect(ok.receipt.number).toBe(800005);
    expect(ok.receipt.workEntries).toHaveLength(4);
  });

  it("a database rule violation on the link rolls the receipt back too", async () => {
    const ids = septemberWeek();
    t.db.exec("CREATE TEMP TRIGGER simulate_link_failure BEFORE INSERT ON receipt_work_entries BEGIN SELECT RAISE(ABORT, 'simulated disk I/O error'); END");
    const res = await issue(form({ workEntryIds: ids }));
    expect(res.statusCode).toBe(409);
    expect(receiptCount()).toBe(0);
    expect(counter()).toBe(800005);
    expect(pendingFiles()).toEqual([]);
    t.db.exec("DROP TRIGGER simulate_link_failure");
    expect((await issue(form({ workEntryIds: ids }))).statusCode).toBe(201);
  });

  it("replays the same token with the same hours, linking nothing twice", async () => {
    const ids = septemberWeek();
    const payload = form({ workEntryIds: ids });
    const first = await issue(payload);
    expect(first.statusCode).toBe(201);
    const again = await issue({ ...payload, workEntryIds: [...ids].reverse() }); // order doesn't matter
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ replayed: true });
    expect(again.json().receipt.id).toBe(first.json().receipt.id);
    expect(again.json().receipt.workEntries).toHaveLength(4);
    expect(receiptCount()).toBe(1);
    expect(linkCount()).toBe(4);
    expect(fake.calls).toBe(1);
  });

  it("a token reused with different hours is a token_conflict", async () => {
    const ids = septemberWeek();
    const extra = entry({ date: "2026-09-05", minutes: 480 });
    const payload = form({ workEntryIds: ids });
    const first = (await issue(payload)).json() as IssueResult;

    const more = await issue({ ...payload, workEntryIds: [...ids, extra] });
    expect(more.statusCode).toBe(409);
    expect(more.json()).toMatchObject({ error: "token_conflict", fields: { receiptId: String(first.receipt.id) } });
    const fewer = await issue({ ...payload, workEntryIds: ids.slice(1) });
    expect(fewer.json()).toMatchObject({ error: "token_conflict" });
    const none = await issue({ ...payload, workEntryIds: [] });
    expect(none.json()).toMatchObject({ error: "token_conflict" });

    // And the other way round: a plain receipt's token reused with hours.
    const plain = form({ amountAgorot: 1000, description: null });
    expect((await issue(plain)).statusCode).toBe(201);
    expect((await issue({ ...plain, workEntryIds: [extra] })).json()).toMatchObject({ error: "token_conflict" });
    expect(receiptCount()).toBe(2);
    expect((await getEntry(extra)).billedReceiptId).toBeNull();
  });

  it("cancelling the receipt frees the entries, which can then go on a new receipt", async () => {
    const ids = septemberWeek();
    const first = (await issue(form({ workEntryIds: ids }))).json() as IssueResult;
    cancel(t.db, first.receipt.id);
    for (const id of ids) expect(await getEntry(id)).toMatchObject({ billedReceiptId: null, everBilled: true });
    expect(((await draft(ids)).json() as HoursDraft).problems).toEqual([]);

    const second = (await issue(form({ workEntryIds: ids }))).json() as IssueResult;
    expect(second.receipt.number).toBe(800006);
    expect(second.receipt.workEntries).toHaveLength(4);
    for (const id of ids) expect((await getEntry(id)).billedReceiptId).toBe(second.receipt.id);
    expect(linkCount()).toBe(8); // the cancelled receipt keeps its history
    expect(((await t.app.inject({ method: "GET", url: `/api/receipts/${first.receipt.id}` })).json() as Receipt).workEntries).toHaveLength(4);
  });

  it("concurrent issues for the same hours: exactly one succeeds", async () => {
    const ids = septemberWeek();
    fake.delayMs = 20;
    const [a, b] = await Promise.all([issue(form({ workEntryIds: ids })), issue(form({ workEntryIds: ids }))]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([201, 409]);
    const failed = a.statusCode === 409 ? a : b;
    expect(failed.json()).toMatchObject({ error: "hours_already_billed" });
    expect(receiptCount()).toBe(1);
    expect(counter()).toBe(800006);
    expect(linkCount()).toBe(4);
    expect(archiveFiles()).toHaveLength(1);
    expect(pendingFiles()).toEqual([]);
  });
});
