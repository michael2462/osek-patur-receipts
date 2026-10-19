/**
 * Step 7 QA: "create receipt from hours", tested black-box through the HTTP API against the contract
 * agreed with the implementers (see the Step 7 notes), plus a few DB-level checks of the I12 rules.
 *
 * Contract under test:
 *   GET  /api/receipts/hours-draft?customerId=&ids=1,2,3  → HoursDraft (entries, totals, problems)
 *   POST /api/receipts/check  { ..., workEntryIds }         → ReceiptCheck + hours; 400 hours_amount_mismatch unless
 *                                                            amountAgorot equals the hours value exactly
 *   POST /api/receipts        { ..., workEntryIds }
 *        201 and the links are written inside the issue transaction (snapshot rows);
 *        409 hours_already_billed | hours_other_customer | token_conflict; 400 hours_unrated | hours_amount_mismatch
 *   GET  /api/receipts/:id                                  → receipt.workEntries: ReceiptHoursLine[]
 *
 * Everything here is synthetic: fictional customers, 2026 dates, the bank account 12/0345/0067890123.
 * The response shapes are typed locally and loosely so this file compiles before the feature lands.
 */
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LightMyRequestResponse } from "fastify";
import { issueReceipt } from "../server/domain/receipts.js";
import type { ReceiptCheck, WorkEntry } from "../shared/api-types.js";
import { formatMoney, todayInIsrael } from "../shared/format.js";
import { entryAmountAgorot, monthLabel } from "../shared/hours.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { addCustomer, addWorkEntry, cancel, freshDb, insertReceipt, linkWork } from "./helpers/db.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

// ---------------------------------------------------------------------------------------------
// Local, loose types for the Step 7 shapes (the shared types gain them when the feature lands)
// ---------------------------------------------------------------------------------------------

interface HoursLine {
  workEntryId: number;
  workDate: string;
  minutes: number;
  hourlyRateAgorot: number;
  amountAgorot: number;
  description: string | null;
}

interface HoursDraft {
  customerId: number;
  customerName: string;
  entries: HoursLine[];
  entryCount: number;
  minutes: number;
  amountAgorot: number;
  month: string | null;
  suggestedDescription: string;
  problems: { workEntryId: number; reason: string }[];
}

interface ReceiptHours {
  entries: HoursLine[];
  entryCount: number;
  minutes: number;
  amountAgorot: number;
  month: string | null;
  suggestedDescription: string;
}

type HoursCheck = ReceiptCheck & { hours: ReceiptHours | null };

interface IssuedReceipt {
  id: number;
  number: number;
  status: string;
  amountAgorot: number;
  customerId: number;
  description: string | null;
  paymentReference: string | null;
  workEntries: HoursLine[];
}

interface IssueBody {
  receipt: IssuedReceipt;
  replayed: boolean;
}

interface ErrorBody {
  error: string;
  message: string;
  fields?: Record<string, string>;
}

interface LinkRow {
  receipt_id: number;
  work_entry_id: number;
  work_date: string;
  minutes: number;
  hourly_rate_agorot: number;
  amount_agorot: number;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const today = todayInIsrael();
const daysAgo = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
const SEPT = "2026-09";
const AUG = "2026-08";

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
/** "לקוחה לדוגמה", default rate ₪60/h. */
let clientA: number;
/** "Demo Client Ltd.", default rate ₪90/h. */
let clientB: number;

const inject = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  t.app.inject({ method, url, payload: payload as object | undefined });
const body = <T>(res: LightMyRequestResponse) => res.json() as T;

async function setup() {
  fake = new FakePdfRenderer();
  t = testApp({ pdf: fake });
  await inject("PUT", "/api/settings", VALID_SETTINGS);
  clientA = body<{ id: number }>(await inject("POST", "/api/customers", { name: "לקוחה לדוגמה", hourlyRateAgorot: 6000 })).id;
  clientB = body<{ id: number }>(await inject("POST", "/api/customers", { name: "Demo Client Ltd.", hourlyRateAgorot: 9000 })).id;
}

/** One work entry through the API; `rate` null = no rate, undefined = the customer's default. */
async function addHours(
  customerId: number,
  workDate: string,
  minutes: number,
  opts: { rate?: number | null; description?: string | null } = {},
): Promise<number> {
  const payload: Record<string, unknown> = { customerId, workDate, minutes, description: opts.description ?? "אימוני קרוספיט" };
  if (opts.rate !== undefined) payload.hourlyRateAgorot = opts.rate;
  const res = await inject("POST", "/api/work-entries", payload);
  expect(res.statusCode, res.payload).toBe(201);
  return body<WorkEntry>(res).id;
}

/** The brief's example: 4 × 8 h in September at ₪60/h = 32 h = ₪1,920.00. */
async function septemberBlock(customerId = clientA): Promise<number[]> {
  const ids: number[] = [];
  for (const day of ["2026-09-03", "2026-09-10", "2026-09-17", "2026-09-24"]) ids.push(await addHours(customerId, day, 8 * 60));
  return ids;
}

const entry = async (id: number) => body<WorkEntry>(await inject("GET", `/api/work-entries/${id}`));

async function hoursValue(ids: number[]): Promise<number> {
  let sum = 0;
  for (const id of ids) sum += (await entry(id)).amountAgorot ?? 0;
  return sum;
}

const draft = (customerId: number, ids: (number | string)[]) =>
  inject("GET", `/api/receipts/hours-draft?customerId=${customerId}&ids=${ids.join(",")}`);

function form(overrides: Record<string, unknown> = {}) {
  return {
    issueToken: crypto.randomUUID(),
    customerId: clientA,
    paymentDate: daysAgo(1),
    amountAgorot: 192_000,
    paymentMethod: "bank_transfer",
    bankCode: "12",
    branch: "0345",
    accountNumber: "0067890123",
    paymentReference: "5566",
    description: "אימוני קרוספיט, ספטמבר 2026",
    internalNote: null,
    ...overrides,
  };
}

const issue = (payload: unknown) => inject("POST", "/api/receipts", payload);
const check = (payload: unknown) => inject("POST", "/api/receipts/check", payload);
const getReceipt = async (id: number) => body<IssuedReceipt>(await inject("GET", `/api/receipts/${id}`));

const counter = () => t.db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
const receiptCount = () => t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get() as number;
const linkCount = () => t.db.prepare("SELECT COUNT(*) FROM receipt_work_entries").pluck().get() as number;
const linksOf = (receiptId: number) =>
  t.db
    .prepare(
      `SELECT receipt_id, work_entry_id, work_date, minutes, hourly_rate_agorot, amount_agorot
       FROM receipt_work_entries WHERE receipt_id = ? ORDER BY work_entry_id`,
    )
    .all(receiptId) as LinkRow[];
const archiveFiles = () => t.files.list("archive");
const pendingFiles = () => t.files.list("tmp/issuing");
const sortedIds = (lines: HoursLine[]) => lines.map((l) => l.workEntryId).sort((a, b) => a - b);

/** The snapshot a line must carry: exactly the entry as it is now. */
async function expectedLine(id: number): Promise<HoursLine> {
  const e = await entry(id);
  return {
    workEntryId: id,
    workDate: e.workDate,
    minutes: e.minutes,
    hourlyRateAgorot: e.hourlyRateAgorot as number,
    amountAgorot: e.amountAgorot as number,
    description: e.description,
  };
}

async function expectLinesFor(lines: HoursLine[], ids: number[]) {
  const expected = await Promise.all([...ids].sort((a, b) => a - b).map(expectedLine));
  const actual = [...lines].sort((a, b) => a.workEntryId - b.workEntryId);
  expect(actual).toEqual(expected.map((l) => expect.objectContaining(l)));
}

/** The DB rows behind the API lines: the same snapshot, nothing more. */
function expectDbLinks(receiptId: number, lines: HoursLine[]) {
  const rows = linksOf(receiptId);
  expect(rows.map((r) => r.work_entry_id)).toEqual(sortedIds(lines));
  for (const r of rows) {
    const line = lines.find((l) => l.workEntryId === r.work_entry_id)!;
    expect(r).toMatchObject({
      work_date: line.workDate,
      minutes: line.minutes,
      hourly_rate_agorot: line.hourlyRateAgorot,
      amount_agorot: line.amountAgorot,
    });
    expect(r.amount_agorot).toBe(entryAmountAgorot(r.minutes, r.hourly_rate_agorot));
  }
}

async function expectUnbilled(ids: number[]) {
  for (const id of ids) {
    expect(await entry(id)).toMatchObject({ billedReceiptId: null, billedReceiptNumber: null });
  }
}

function nothingIssued() {
  expect(receiptCount()).toBe(0);
  expect(linkCount()).toBe(0);
  expect(counter()).toBe(800005);
  expect(archiveFiles()).toEqual([]);
  expect(pendingFiles()).toEqual([]);
}

beforeEach(() => setup());
afterEach(() => t.cleanup());

// ---------------------------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------------------------

describe("hours draft (GET /api/receipts/hours-draft)", () => {
  it("reflects exactly the ids given, in the order given, and sums the per-entry amounts", async () => {
    const [a, b, c, d] = (await septemberBlock()) as [number, number, number, number];

    const all = body<HoursDraft>(await draft(clientA, [a, b, c, d]));
    expect(all).toMatchObject({ customerId: clientA, customerName: "לקוחה לדוגמה", entryCount: 4, minutes: 32 * 60, amountAgorot: 192_000, month: SEPT });
    expect(all.problems).toEqual([]);
    await expectLinesFor(all.entries, [a, b, c, d]);

    // Deselecting b and d: only a and c remain, with their totals.
    const two = body<HoursDraft>(await draft(clientA, [a, c]));
    expect(two.entries.map((l) => l.workEntryId)).toEqual([a, c]);
    expect(two).toMatchObject({ entryCount: 2, minutes: 16 * 60, amountAgorot: 96_000 });

    // The lines come back in work-date order whatever order the client sent (the form reads top-down).
    const reversed = body<HoursDraft>(await draft(clientA, [d, a]));
    expect(reversed.entries.map((l) => l.workEntryId)).toEqual([a, d]);
  });

  it("counts a duplicated id once and reports unknown ids as problems", async () => {
    const [a, b] = (await septemberBlock()) as [number, number, number, number];
    const res = await draft(clientA, [a, a, b, 987_654]);
    expect(res.statusCode).toBe(200);
    const d = body<HoursDraft>(res);
    expect(d.entries.map((l) => l.workEntryId)).toEqual([a, b]);
    expect(d).toMatchObject({ entryCount: 2, minutes: 16 * 60, amountAgorot: 96_000 });
    expect(d.problems.map((p) => p.workEntryId)).toEqual([987_654]);
    expect(d.problems[0]!.reason.length).toBeGreaterThan(0);
  });

  it("suggests a description with the month and the whole hours: 'אימוני קרוספיט, ספטמבר 2026, 32 שעות'", async () => {
    const ids = await septemberBlock();
    const d = body<HoursDraft>(await draft(clientA, ids));
    expect(d.month).toBe(SEPT);
    expect(d.suggestedDescription).toContain(monthLabel(SEPT)); // ספטמבר 2026
    expect(d.suggestedDescription).toMatch(/32 שעות/);
    expect(d.suggestedDescription).toContain("אימוני קרוספיט");
  });

  it("spans two months: both months are named in the description and the totals cover both", async () => {
    const aug = await addHours(clientA, "2026-08-27", 3 * 60);
    const sep1 = await addHours(clientA, "2026-09-02", 2 * 60);
    const sep2 = await addHours(clientA, "2026-09-30", 5 * 60);
    const d = body<HoursDraft>(await draft(clientA, [aug, sep1, sep2]));
    expect(d).toMatchObject({ entryCount: 3, minutes: 10 * 60, amountAgorot: 60_000 });
    expect(d.suggestedDescription).toContain(monthLabel(AUG).split(" ")[0]); // אוגוסט
    expect(d.suggestedDescription).toContain(monthLabel(SEPT).split(" ")[0]); // ספטמבר
    expect(d.suggestedDescription).toMatch(/10 שעות/);
    // Several work dates inside one month are one block, not one line per date in the description.
    expect(d.entries.map((l) => l.workDate)).toEqual(["2026-08-27", "2026-09-02", "2026-09-30"]);
  });

  it("uses each entry's own rate: lines are rounded one by one and summed (not rate × total minutes)", async () => {
    const hi = await addHours(clientA, "2026-09-07", 90, { rate: 12_000 }); // 1.5 h × ₪120 = ₪180.00
    const lo = await addHours(clientA, "2026-09-08", 45, { rate: 6_000 }); // 0.75 h × ₪60 = ₪45.00
    const odd = await addHours(clientA, "2026-09-09", 20, { rate: 100 }); // 20 min × ₪1 = 33.33 → 33 agorot
    const d = body<HoursDraft>(await draft(clientA, [hi, lo, odd]));
    const byId = new Map(d.entries.map((l) => [l.workEntryId, l]));
    expect(byId.get(hi)).toMatchObject({ hourlyRateAgorot: 12_000, amountAgorot: 18_000 });
    expect(byId.get(lo)).toMatchObject({ hourlyRateAgorot: 6_000, amountAgorot: 4_500 });
    expect(byId.get(odd)).toMatchObject({ hourlyRateAgorot: 100, amountAgorot: 33 });
    expect(d.amountAgorot).toBe(18_000 + 4_500 + 33);
    expect(d.minutes).toBe(155);
  });

  it("rounds per line: 3 × 20 min at ₪1/h is 99 agorot, although 60 min at ₪1/h would be 100", async () => {
    const ids = [
      await addHours(clientA, "2026-09-14", 20, { rate: 100 }),
      await addHours(clientA, "2026-09-15", 20, { rate: 100 }),
      await addHours(clientA, "2026-09-16", 20, { rate: 100 }),
    ];
    const d = body<HoursDraft>(await draft(clientA, ids));
    expect(d.entries.map((l) => l.amountAgorot)).toEqual([33, 33, 33]);
    expect(d.amountAgorot).toBe(99);
    expect(entryAmountAgorot(60, 100)).toBe(100); // what a naive total would have shown
    // And the two canonical examples.
    expect(entryAmountAgorot(32 * 60, 6000)).toBe(192_000);
    expect(entryAmountAgorot(20, 100)).toBe(33);
  });

  it("leaves entries without a rate out of the draft, with a reason, and out of the amount", async () => {
    const rated = await addHours(clientA, "2026-09-01", 2 * 60);
    const unrated = await addHours(clientA, "2026-09-02", 3 * 60, { rate: null });
    const d = body<HoursDraft>(await draft(clientA, [rated, unrated]));
    expect(d.entries.map((l) => l.workEntryId)).toEqual([rated]);
    expect(d.amountAgorot).toBe(12_000);
    expect(d.problems.map((p) => p.workEntryId)).toEqual([unrated]);
    expect(d.problems[0]!.reason).toMatch(/תעריף/);
  });

  it("does not list another customer's entries or already-billed entries as billable", async () => {
    const mine = await addHours(clientA, "2026-09-01", 60);
    const theirs = await addHours(clientB, "2026-09-01", 60);
    const billedId = await addHours(clientA, "2026-09-02", 60);
    const earlier = insertReceipt(t.db, clientA, { customer_name: "לקוחה לדוגמה" });
    linkWork(t.db, earlier, billedId);

    const res = await draft(clientA, [mine, theirs, billedId]);
    if (res.statusCode === 200) {
      const d = body<HoursDraft>(res);
      expect(d.entries.map((l) => l.workEntryId)).toEqual([mine]);
      expect(d.problems.map((p) => p.workEntryId).sort((a, b) => a - b)).toEqual([theirs, billedId].sort((a, b) => a - b));
    } else {
      // Also acceptable: refusing the whole draft for a foreign entry, as issuing does.
      expect(res.statusCode).toBe(409);
      expect(body<ErrorBody>(res).error).toBe("hours_other_customer");
    }
  });

  it("rejects a malformed request", async () => {
    expect((await inject("GET", "/api/receipts/hours-draft")).statusCode).toBe(400);
    expect((await inject("GET", `/api/receipts/hours-draft?customerId=${clientA}&ids=a,b`)).statusCode).toBe(400);
    expect((await inject("GET", "/api/receipts/hours-draft?customerId=0&ids=1")).statusCode).toBeGreaterThanOrEqual(400);
  });
});

// ---------------------------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------------------------

describe("check (POST /api/receipts/check) with hours", () => {
  it("returns the hours block and no difference when the amount equals the hours value", async () => {
    const ids = await septemberBlock();
    const res = await check(form({ workEntryIds: ids }));
    expect(res.statusCode).toBe(200);
    const c = body<HoursCheck>(res);
    expect(c.hours).not.toBeNull();
    expect(c.hours).toMatchObject({ entryCount: 4, minutes: 32 * 60, amountAgorot: 192_000, month: SEPT });
    expect(c.hours!.suggestedDescription).toMatch(/32 שעות/);
    await expectLinesFor(c.hours!.entries, ids);
    expect(c.amountAgorot).toBe(192_000);
    expect(c.warnings.filter((w) => /שעות|תעריף/.test(w))).toEqual([]);
  });

  it("returns hours: null for a receipt without hours (existing behaviour)", async () => {
    const res = await check(form());
    expect(res.statusCode).toBe(200);
    expect(body<HoursCheck>(res).hours).toBeNull();
  });

  it("refuses an amount higher than the hours value, naming both figures", async () => {
    const ids = await septemberBlock();
    const res = await check(form({ amountAgorot: 200_000, workEntryIds: ids }));
    expect(res.statusCode).toBe(400);
    const e = body<ErrorBody>(res);
    expect(e.error).toBe("hours_amount_mismatch");
    expect(e.fields?.amountAgorot).toContain(formatMoney(192_000));
    expect(e.fields?.amountAgorot).toContain(formatMoney(8_000));
  });

  it("refuses an amount lower than the hours value (a partial payment) and says what to do instead", async () => {
    const ids = await septemberBlock();
    const res = await check(form({ amountAgorot: 150_000, workEntryIds: ids }));
    expect(res.statusCode).toBe(400);
    const e = body<ErrorBody>(res);
    expect(e.error).toBe("hours_amount_mismatch");
    expect(e.fields?.amountAgorot).toContain(formatMoney(42_000));
    expect(e.fields?.amountAgorot).toContain("תשלום חלקי");
    expect(e.fields?.amountAgorot).toContain("להסיר את השעות");
  });

  it("refuses hours of another customer and unrated hours in the check as well", async () => {
    const theirs = await addHours(clientB, "2026-09-01", 60);
    const other = await check(form({ amountAgorot: 9_000, workEntryIds: [theirs] }));
    expect(other.statusCode).toBe(409);
    expect(body<ErrorBody>(other).error).toBe("hours_other_customer");

    const unrated = await addHours(clientA, "2026-09-02", 60, { rate: null });
    const res = await check(form({ amountAgorot: 1_000, workEntryIds: [unrated] }));
    expect(res.statusCode).toBe(400);
    expect(body<ErrorBody>(res).error).toBe("hours_unrated");
  });
});

// ---------------------------------------------------------------------------------------------
// Issue
// ---------------------------------------------------------------------------------------------

describe("issuing from hours (POST /api/receipts with workEntryIds)", () => {
  it("links exactly the entries sent, as snapshot lines, and locks them", async () => {
    const [a, b, c, d] = (await septemberBlock()) as [number, number, number, number];
    const spare = await addHours(clientA, "2026-09-28", 60); // same customer, not selected

    const res = await issue(form({ workEntryIds: [a, b, d] , amountAgorot: 144_000 }));
    expect(res.statusCode, res.payload).toBe(201);
    const { receipt, replayed } = body<IssueBody>(res);
    expect(replayed).toBe(false);
    expect(receipt).toMatchObject({ number: 800005, status: "issued", amountAgorot: 144_000, customerId: clientA });
    expect(sortedIds(receipt.workEntries)).toEqual([a, b, d]);
    await expectLinesFor(receipt.workEntries, [a, b, d]);
    expectDbLinks(receipt.id, receipt.workEntries);
    expect(linkCount()).toBe(3);
    expect(counter()).toBe(800006);
    expect(archiveFiles()).toHaveLength(1);

    // GET returns the same lines.
    const fetched = await getReceipt(receipt.id);
    expect(fetched.workEntries).toEqual(receipt.workEntries);

    // The hours list shows the receipt on the billed entries only, and they are locked.
    const list = body<{ entries: WorkEntry[] }>(await inject("GET", `/api/work-entries?month=${SEPT}&customerId=${clientA}`));
    const byId = new Map(list.entries.map((e) => [e.id, e]));
    for (const id of [a, b, d]) {
      expect(byId.get(id)).toMatchObject({ billedReceiptId: receipt.id, billedReceiptNumber: 800005, everBilled: true });
    }
    for (const id of [c, spare]) expect(byId.get(id)).toMatchObject({ billedReceiptId: null, everBilled: false });

    const locked = await entry(a);
    const edit = await inject("PUT", `/api/work-entries/${a}`, { workDate: locked.workDate, customerId: clientA, minutes: 30 });
    expect(edit.statusCode).toBe(409);
    expect((await inject("DELETE", `/api/work-entries/${a}`)).statusCode).toBe(409);
    expect((await entry(a)).minutes).toBe(8 * 60);

    const unselected = await entry(c);
    const editFree = await inject("PUT", `/api/work-entries/${c}`, { workDate: unselected.workDate, customerId: clientA, minutes: 30 });
    expect(editFree.statusCode).toBe(200);

    const events = t.db.prepare("SELECT action FROM audit_events WHERE entity = 'receipt' AND entity_id = ?").pluck().all(receipt.id);
    expect(events).toEqual(["issued"]);
  });

  it("keeps different rates and odd minutes exact on the lines; the total is the sum of the lines", async () => {
    const hi = await addHours(clientA, "2026-09-07", 90, { rate: 12_000 });
    const lo = await addHours(clientA, "2026-09-08", 45, { rate: 6_000 });
    const odd = await addHours(clientA, "2026-09-09", 20, { rate: 100 });
    const res = await issue(form({ workEntryIds: [hi, lo, odd], amountAgorot: 22_533 }));
    expect(res.statusCode, res.payload).toBe(201);
    const { receipt } = body<IssueBody>(res);
    expect(receipt.workEntries.map((l) => [l.workEntryId, l.amountAgorot]).sort((x, y) => x[0]! - y[0]!)).toEqual([
      [hi, 18_000],
      [lo, 4_500],
      [odd, 33],
    ]);
    expectDbLinks(receipt.id, receipt.workEntries);
  });

  it("accepts entries from two months on one receipt", async () => {
    const aug = await addHours(clientA, "2026-08-27", 3 * 60);
    const sep = await addHours(clientA, "2026-09-02", 2 * 60);
    const res = await issue(form({ workEntryIds: [aug, sep], amountAgorot: 30_000, description: "אימוני קרוספיט, אוגוסט–ספטמבר 2026" }));
    expect(res.statusCode, res.payload).toBe(201);
    expect(sortedIds(body<IssueBody>(res).receipt.workEntries)).toEqual([aug, sep]);
  });

  it("treats a repeated id as one entry (one link), or refuses the request; never two links", async () => {
    const [a] = (await septemberBlock()) as [number, number, number, number];
    const res = await issue(form({ workEntryIds: [a, a], amountAgorot: 48_000 }));
    if (res.statusCode === 201) {
      expect(linksOf(body<IssueBody>(res).receipt.id).map((r) => r.work_entry_id)).toEqual([a]);
    } else {
      expect(res.statusCode).toBe(400);
      nothingIssued();
    }
  });

  it("still issues a plain receipt exactly as before, with workEntries: []", async () => {
    const res = await issue(form());
    expect(res.statusCode).toBe(201);
    const { receipt } = body<IssueBody>(res);
    expect(receipt).toMatchObject({
      number: 800005,
      amountAgorot: 192_000,
      paymentReference: "5566",
      description: "אימוני קרוספיט, ספטמבר 2026",
      workEntries: [],
    });
    expect((await getReceipt(receipt.id)).workEntries).toEqual([]);
    expect(linkCount()).toBe(0);
    // An explicit empty list is the same as none.
    const res2 = await issue(form({ workEntryIds: [], amountAgorot: 1_000 }));
    expect(res2.statusCode).toBe(201);
    expect(body<IssueBody>(res2).receipt.workEntries).toEqual([]);
  });

  it("refuses an entry without a rate (400 hours_unrated) and issues nothing", async () => {
    const rated = await addHours(clientA, "2026-09-01", 60);
    const unrated = await addHours(clientA, "2026-09-02", 60, { rate: null });
    const res = await issue(form({ workEntryIds: [rated, unrated], amountAgorot: 6_000 }));
    expect(res.statusCode).toBe(400);
    expect(body<ErrorBody>(res).error).toBe("hours_unrated");
    nothingIssued();
    await expectUnbilled([rated, unrated]);
  });

  it("refuses another customer's hours (409 hours_other_customer), also when mixed with the customer's own", async () => {
    const mine = await addHours(clientA, "2026-09-01", 60);
    const theirs = await addHours(clientB, "2026-09-01", 60);

    const only = await issue(form({ workEntryIds: [theirs], amountAgorot: 9_000 }));
    expect(only.statusCode).toBe(409);
    expect(body<ErrorBody>(only).error).toBe("hours_other_customer");

    const mixed = await issue(form({ workEntryIds: [mine, theirs], amountAgorot: 15_000 }));
    expect(mixed.statusCode).toBe(409);
    expect(body<ErrorBody>(mixed).error).toBe("hours_other_customer");

    nothingIssued();
    await expectUnbilled([mine, theirs]);
    expect(fake.calls).toBe(0); // refused before any rendering
  });

  it("refuses an entry that is already on an issued receipt (409 hours_already_billed)", async () => {
    const [a, b] = (await septemberBlock()) as [number, number, number, number];
    const first = await issue(form({ workEntryIds: [a], amountAgorot: 48_000 }));
    expect(first.statusCode).toBe(201);

    const again = await issue(form({ workEntryIds: [a, b], amountAgorot: 96_000 }));
    expect(again.statusCode).toBe(409);
    expect(body<ErrorBody>(again).error).toBe("hours_already_billed");
    expect(receiptCount()).toBe(1);
    expect(linkCount()).toBe(1);
    expect(counter()).toBe(800006);
    await expectUnbilled([b]);
  });

  it("refuses an unknown entry id and issues nothing", async () => {
    const res = await issue(form({ workEntryIds: [424_242], amountAgorot: 1_000 }));
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    nothingIssued();
  });

  describe("amount different from the hours value (partial payment is out of scope)", () => {
    it("is refused in both directions: nothing issued, every entry still unbilled", async () => {
      const ids = await septemberBlock();
      for (const amountAgorot of [200_000, 150_000, 192_001]) {
        const res = await issue(form({ workEntryIds: ids, amountAgorot }));
        expect(res.statusCode).toBe(400);
        expect(body<ErrorBody>(res).error).toBe("hours_amount_mismatch");
      }
      nothingIssued();
      await expectUnbilled(ids);
    });

    it("the former acceptHoursDifference override is gone: a partial payment never marks the hours as fully billed", async () => {
      const ids = await septemberBlock();
      const res = await issue(form({ workEntryIds: ids, amountAgorot: 150_000, acceptHoursDifference: true }));
      expect(res.statusCode).toBe(400);
      expect(body<ErrorBody>(res).error).toBe("hours_amount_mismatch");
      nothingIssued();
      await expectUnbilled(ids);

      const more = await addHours(clientA, "2026-09-29", 60);
      const higher = await issue(form({ workEntryIds: [more], amountAgorot: 7_000, acceptHoursDifference: true }));
      expect(higher.statusCode).toBe(400);
      nothingIssued();
    });

    it("the exact value issues; a stray acceptHoursDifference key is simply ignored", async () => {
      const ids = await septemberBlock();
      const res = await issue(form({ workEntryIds: ids, amountAgorot: 192_000, acceptHoursDifference: false }));
      expect(res.statusCode, res.payload).toBe(201);
      const { receipt } = body<IssueBody>(res);
      expect(receipt.amountAgorot).toBe(192_000);
      expect(receipt.workEntries.reduce((s, l) => s + l.amountAgorot, 0)).toBe(192_000);
      expectDbLinks(receipt.id, receipt.workEntries);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Failures: all or nothing (I10) for the links too
// ---------------------------------------------------------------------------------------------

describe("a failed issue leaves the hours unbilled", () => {
  it("PDF rendering fails: no receipt, no links, no number, no file; the retry links them", async () => {
    const ids = await septemberBlock();
    fake.fail = true;
    const res = await issue(form({ workEntryIds: ids }));
    expect(res.statusCode).toBe(500);
    expect(body<ErrorBody>(res).error).toBe("pdf_failed");
    nothingIssued();
    await expectUnbilled(ids);
    // Still editable: nothing was locked.
    const e = await entry(ids[0]!);
    expect((await inject("PUT", `/api/work-entries/${ids[0]}`, { workDate: e.workDate, customerId: clientA, minutes: 8 * 60, description: "אימוני קרוספיט (תוקן)" })).statusCode).toBe(200);

    fake.fail = false;
    const retry = await issue(form({ workEntryIds: ids }));
    expect(retry.statusCode, retry.payload).toBe(201);
    const { receipt } = body<IssueBody>(retry);
    expect(receipt.number).toBe(800005);
    expect(sortedIds(receipt.workEntries)).toEqual([...ids].sort((a, b) => a - b));
    expect(receipt.workEntries.find((l) => l.workEntryId === ids[0])!.description).toBe("אימוני קרוספיט (תוקן)");
    expect(linkCount()).toBe(4);
  });

  it("failure after the file is written, before commit: receipt and links roll back together", async () => {
    const ids = await septemberBlock();
    const deps = { db: t.db, files: t.files, pdf: fake };
    let linksDuringTx = -1;
    await expect(
      issueReceipt(deps, form({ workEntryIds: ids }), {
        afterFileWritten: () => {
          linksDuringTx = linkCount(); // inside the transaction the links must already be there
          throw new Error("simulated failure between file write and commit");
        },
      }),
    ).rejects.toMatchObject({ code: "issue_failed" });
    expect(linksDuringTx).toBe(4);
    nothingIssued();
    await expectUnbilled(ids);

    const { receipt } = await issueReceipt(deps, form({ workEntryIds: ids }));
    expect(receipt.number).toBe(800005);
    expect(linksOf(receipt.id)).toHaveLength(4);
  });

  it("a link insert that the database refuses rolls back the receipt row as well (links live inside the issue transaction)", async () => {
    const ids = await septemberBlock();
    t.db.exec(
      "CREATE TEMP TRIGGER qa_link_failure BEFORE INSERT ON receipt_work_entries BEGIN SELECT RAISE(ABORT, 'simulated disk I/O error on links'); END",
    );
    try {
      const res = await issue(form({ workEntryIds: ids }));
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      nothingIssued();
      expect(t.db.prepare("SELECT COUNT(*) FROM audit_events WHERE entity = 'receipt'").pluck().get()).toBe(0);
    } finally {
      t.db.exec("DROP TRIGGER qa_link_failure");
    }
    const retry = await issue(form({ workEntryIds: ids }));
    expect(retry.statusCode, retry.payload).toBe(201);
    expect(body<IssueBody>(retry).receipt.number).toBe(800005);
  });
});

// ---------------------------------------------------------------------------------------------
// Double clicks and concurrency (I8, I12)
// ---------------------------------------------------------------------------------------------

describe("double submit and concurrent issues", () => {
  it("two simultaneous requests with the same token: one receipt, one link set, one number", async () => {
    const ids = await septemberBlock();
    fake.delayMs = 20;
    const payload = form({ workEntryIds: ids });
    const [r1, r2] = await Promise.all([issue(payload), issue(payload)]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 201]);
    const b1 = body<IssueBody>(r1);
    const b2 = body<IssueBody>(r2);
    expect(b1.receipt.id).toBe(b2.receipt.id);
    expect([b1.replayed, b2.replayed].sort()).toEqual([false, true]);
    expect(b1.receipt.workEntries).toEqual(b2.receipt.workEntries);
    expect(receiptCount()).toBe(1);
    expect(linkCount()).toBe(4);
    expect(counter()).toBe(800006);
    expect(archiveFiles()).toHaveLength(1);
    expect(fake.calls).toBe(1);
  });

  it("a sequential replay with the same token and the same hours returns the same receipt (200, replayed)", async () => {
    const ids = await septemberBlock();
    const payload = form({ workEntryIds: ids });
    const first = body<IssueBody>(await issue(payload));
    const again = await issue(payload);
    expect(again.statusCode).toBe(200);
    expect(body<IssueBody>(again)).toMatchObject({ replayed: true, receipt: { id: first.receipt.id } });
    expect(linkCount()).toBe(4);
  });

  it("the same token with a different set of hours is a conflict (409 token_conflict), nothing new is issued", async () => {
    const [a, b, c] = (await septemberBlock()) as [number, number, number, number];
    const token = crypto.randomUUID();
    const first = await issue(form({ issueToken: token, workEntryIds: [a, b], amountAgorot: 96_000 }));
    expect(first.statusCode).toBe(201);
    const firstId = body<IssueBody>(first).receipt.id;

    // Same money, different entries: not the same request.
    const conflict = await issue(form({ issueToken: token, workEntryIds: [a, c], amountAgorot: 96_000 }));
    expect(conflict.statusCode).toBe(409);
    expect(body<ErrorBody>(conflict)).toMatchObject({ error: "token_conflict", fields: { receiptId: String(firstId) } });

    // Same token, hours dropped: also a conflict.
    const dropped = await issue(form({ issueToken: token, amountAgorot: 96_000 }));
    expect(dropped.statusCode).toBe(409);
    expect(body<ErrorBody>(dropped).error).toBe("token_conflict");

    expect(receiptCount()).toBe(1);
    expect(linkCount()).toBe(2);
    await expectUnbilled([c]);
  });

  it("two simultaneous requests with different tokens for the same hours: exactly one wins", async () => {
    const ids = await septemberBlock();
    fake.delayMs = 20;
    const [r1, r2] = await Promise.all([issue(form({ workEntryIds: ids })), issue(form({ workEntryIds: ids }))]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = r1.statusCode === 409 ? r1 : r2;
    expect(body<ErrorBody>(loser).error).toBe("hours_already_billed");
    expect(receiptCount()).toBe(1);
    expect(linkCount()).toBe(4);
    expect(counter()).toBe(800006);
    expect(archiveFiles()).toHaveLength(1);
    expect(pendingFiles()).toEqual([]);
    const winner = body<IssueBody>(r1.statusCode === 201 ? r1 : r2);
    for (const id of ids) expect((await entry(id)).billedReceiptId).toBe(winner.receipt.id);
  });

  it("two simultaneous requests for disjoint hours both succeed, with consecutive numbers", async () => {
    const [a, b, c, d] = (await septemberBlock()) as [number, number, number, number];
    fake.delayMs = 20;
    const [r1, r2] = await Promise.all([
      issue(form({ workEntryIds: [a, b], amountAgorot: 96_000 })),
      issue(form({ workEntryIds: [c, d], amountAgorot: 96_000 })),
    ]);
    expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]);
    expect([body<IssueBody>(r1).receipt.number, body<IssueBody>(r2).receipt.number].sort()).toEqual([800005, 800006]);
    expect(linkCount()).toBe(4);
  });
});

// ---------------------------------------------------------------------------------------------
// Cancellation frees the hours; the cancelled receipt keeps its lines
// ---------------------------------------------------------------------------------------------

describe("after the linked receipt is cancelled", () => {
  it("the entries are free again, can be edited and billed anew; the cancelled receipt keeps its snapshot", async () => {
    const ids = await septemberBlock();
    const first = body<IssueBody>(await issue(form({ workEntryIds: ids }))).receipt;
    expect(first.number).toBe(800005);

    cancel(t.db, first.id);

    // Free: no live receipt, but history is kept.
    for (const id of ids) expect(await entry(id)).toMatchObject({ billedReceiptId: null, billedReceiptNumber: null, everBilled: true });
    const list = body<{ entries: WorkEntry[] }>(await inject("GET", `/api/work-entries?month=${SEPT}&status=unbilled`));
    expect(list.entries.map((e) => e.id).sort((a, b) => a - b)).toEqual([...ids].sort((a, b) => a - b));

    // Editable again, deletable never (it was on a receipt).
    const first0 = await entry(ids[0]!);
    const edit = await inject("PUT", `/api/work-entries/${ids[0]}`, { workDate: first0.workDate, customerId: clientA, minutes: 7 * 60 });
    expect(edit.statusCode).toBe(200);
    expect((await inject("DELETE", `/api/work-entries/${ids[0]}`)).statusCode).toBe(409);

    // The cancelled receipt still shows the lines as they were billed (8 h, not 7).
    const cancelled = await getReceipt(first.id);
    expect(cancelled.status).toBe("cancelled");
    expect(sortedIds(cancelled.workEntries)).toEqual([...ids].sort((a, b) => a - b));
    expect(cancelled.workEntries.find((l) => l.workEntryId === ids[0])!.minutes).toBe(8 * 60);
    expect(linksOf(first.id)).toHaveLength(4);

    // Billing again, now 31 h = ₪1,860.00.
    const draftNow = body<HoursDraft>(await draft(clientA, ids));
    expect(draftNow.problems).toEqual([]);
    expect(draftNow).toMatchObject({ minutes: 31 * 60, amountAgorot: 186_000 });

    const second = await issue(form({ workEntryIds: ids, amountAgorot: 186_000 }));
    expect(second.statusCode, second.payload).toBe(201);
    const r2 = body<IssueBody>(second).receipt;
    expect(r2.number).toBe(800006);
    expect(r2.workEntries.find((l) => l.workEntryId === ids[0])!.minutes).toBe(7 * 60);
    for (const id of ids) expect((await entry(id)).billedReceiptId).toBe(r2.id);
    expect(linkCount()).toBe(8); // 4 historical + 4 live
    expect((await getReceipt(first.id)).workEntries.find((l) => l.workEntryId === ids[0])!.minutes).toBe(8 * 60);

    // And locked again.
    expect((await inject("PUT", `/api/work-entries/${ids[0]}`, { workDate: first0.workDate, customerId: clientA, minutes: 60 })).statusCode).toBe(409);
  });

  it("an entry on a cancelled receipt is not reported as a problem in the draft", async () => {
    const [a] = (await septemberBlock()) as [number, number, number, number];
    const r = body<IssueBody>(await issue(form({ workEntryIds: [a], amountAgorot: 48_000 }))).receipt;
    expect(body<HoursDraft>(await draft(clientA, [a])).problems.map((p) => p.workEntryId)).toEqual([a]);
    cancel(t.db, r.id);
    expect(body<HoursDraft>(await draft(clientA, [a])).problems).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// DB-level rules (freshDb, no HTTP)
// ---------------------------------------------------------------------------------------------

describe("DB-level billing rules (I12)", () => {
  it("with a cancelled link and a live link, the view reports the live receipt and never the cancelled one", () => {
    const db = freshDb();
    const customer = addCustomer(db, "לקוחה לדוגמה");
    const work = addWorkEntry(db, customer);
    const r1 = insertReceipt(db, customer);
    linkWork(db, r1, work);
    cancel(db, r1);
    const r2 = insertReceipt(db, customer);
    linkWork(db, r2, work);
    expect(db.prepare("SELECT billed_receipt_id FROM work_entries_view WHERE id = ?").pluck().get(work)).toBe(r2);
    // Exactly one live link can exist per entry: a third receipt is refused.
    const r3 = insertReceipt(db, customer);
    expect(() => linkWork(db, r3, work)).toThrow(/already billed/);
    expect(db.prepare("SELECT COUNT(*) FROM receipt_work_entries WHERE work_entry_id = ?").pluck().get(work)).toBe(2);
    db.close();
  });

  it("link rows are immutable and undeletable even for a cancelled receipt", () => {
    const db = freshDb();
    const customer = addCustomer(db, "לקוחה לדוגמה");
    const work = addWorkEntry(db, customer);
    const r1 = insertReceipt(db, customer);
    linkWork(db, r1, work);
    cancel(db, r1);
    expect(() => db.prepare("UPDATE receipt_work_entries SET minutes = 1 WHERE receipt_id = ?").run(r1)).toThrow(/immutable/);
    expect(() => db.prepare("DELETE FROM receipt_work_entries WHERE receipt_id = ?").run(r1)).toThrow(/cannot be deleted/);
    db.close();
  });

  // The two tests below document gaps found in the review of 001_init.sql. They stay red until the
  // schema gains the rule (a new migration); see the QA report for the recommended triggers.
  describe("gaps found in review (red until the schema adds the rule)", () => {
    it("GAP: a link whose snapshot disagrees with the entry (minutes, rate, date or amount) must be refused", () => {
      const db = freshDb();
      const customer = addCustomer(db, "לקוחה לדוגמה");
      const work = addWorkEntry(db, customer, 90, 12_000); // 1.5 h × ₪120 = ₪180.00
      const r = insertReceipt(db, customer);
      const link = (minutes: number, rate: number, amount: number, date = "2026-10-01") =>
        db
          .prepare(
            `INSERT INTO receipt_work_entries (receipt_id, work_entry_id, work_date, minutes, hourly_rate_agorot, amount_agorot)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(r, work, date, minutes, rate, amount);
      expect(() => link(480, 12_000, 96_000)).toThrow(); // wrong minutes
      expect(() => link(90, 6_000, 9_000)).toThrow(); // wrong rate
      expect(() => link(90, 12_000, 18_001)).toThrow(); // amount ≠ round(minutes × rate / 60)
      expect(() => link(90, 12_000, 18_000, "2026-09-01")).toThrow(); // wrong date
      link(90, 12_000, 18_000); // the faithful snapshot is accepted
      db.close();
    });

    it("GAP: hours cannot be linked to an imported receipt (it can never be cancelled here, so the entry would be locked forever)", () => {
      const db = freshDb();
      const customer = addCustomer(db, "לקוחה לדוגמה");
      const work = addWorkEntry(db, customer);
      const imported = insertReceipt(db, customer, { source_system: "yeshinvoice", number: 3001, issue_date: "2025-06-15" });
      expect(() => linkWork(db, imported, work)).toThrow();
      db.close();
    });
  });
});
