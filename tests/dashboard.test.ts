/**
 * The dashboard (Step 9): its money figures are the archive's own (payment date, D2; cancelled and
 * duplicate receipts left out, D4), its hours figures are the work-entries' own, and it never mixes
 * issue dates with payment dates. In-memory DB, fictional data, a fixed clock (19 October 2026).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDashboard } from "../server/domain/dashboard.js";
import { getReceiptArchive, parseArchiveQuery } from "../server/domain/receipt-archive.js";
import { listWorkEntries } from "../server/domain/work-entries.js";
import type { Dashboard } from "../shared/api-types.js";
import { todayInIsrael } from "../shared/format.js";
import { testApp } from "./helpers/app.js";
import { addCustomer, cancel, insertReceipt, linkWork } from "./helpers/db.js";
import { flagDuplicate, seedArchive } from "./helpers/archive.js";

const NOW = new Date("2026-10-19T09:00:00Z"); // 2026-10-19 in Israel
const TODAY = "2026-10-19";

let t: ReturnType<typeof testApp>;
beforeEach(() => {
  t = testApp();
});
afterEach(() => t.cleanup());

const dash = (raw: Record<string, unknown> = {}) => getDashboard(t.db, raw, NOW);
const archive = (raw: Record<string, unknown>) => getReceiptArchive(t.db, parseArchiveQuery(raw, NOW), NOW);

/** A work entry on a given day; the shared helper fixes the date, which the month figures here depend on. */
function entry(customerId: number, workDate: string, minutes: number, rateAgorot: number | null = 20_000): number {
  const r = t.db
    .prepare(
      `INSERT INTO work_entries (work_date, customer_id, minutes, description, hourly_rate_agorot, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, '2026-10-01T08:00:00.000Z', '2026-10-01T08:00:00.000Z')`,
    )
    .run(workDate, customerId, minutes, rateAgorot);
  return Number(r.lastInsertRowid);
}

describe("an empty dashboard", () => {
  it("shows zeros, no receipts, no hours, and the current year alone", () => {
    const d = dash();
    expect(d.today).toBe(TODAY);
    expect(d.month).toBe("2026-10");
    expect(d.income.month.incomeAgorot).toBe(0);
    expect(d.income.month.receiptCount).toBe(0);
    expect(d.income.year.incomeAgorot).toBe(0);
    expect(d.income.issuedThisMonth).toEqual({ count: 0, cancelledCount: 0 });
    expect(d.chart).toMatchObject({ year: 2026, years: [2026] });
    expect(d.chart.months).toHaveLength(12);
    expect(d.chart.months.every((m) => m.receiptCount === 0 && m.incomeAgorot === 0)).toBe(true);
    expect(d.hours.month).toEqual({ entryCount: 0, minutes: 0, amountAgorot: 0, unratedMinutes: 0 });
    expect(d.hours.unbilled).toEqual({ entryCount: 0, minutes: 0, amountAgorot: 0, unratedMinutes: 0 });
    expect(d.hours.unbilledByCustomer).toEqual([]);
    expect(d.recent).toEqual([]);
    expect(d.coverage).toEqual({ receiptCount: 0, importedCount: 0, firstPaymentDate: null });
  });
});

describe("income follows the archive", () => {
  let c: number;
  beforeEach(() => {
    c = addCustomer(t.db, "לקוח לדוגמה");
    // Payment dates around the month and year boundaries; issue dates must not go backwards (trigger).
    insertReceipt(t.db, c, { payment_date: "2025-12-31", amount_agorot: 100_000, issue_date: "2026-01-02" }); // last year
    insertReceipt(t.db, c, { payment_date: "2026-01-01", amount_agorot: 200_000, issue_date: "2026-01-02" }); // this year, January
    insertReceipt(t.db, c, { payment_date: "2026-09-30", amount_agorot: 300_000, issue_date: "2026-10-01" }); // last month, issued this month
    insertReceipt(t.db, c, { payment_date: "2026-10-01", amount_agorot: 400_000, issue_date: "2026-10-01" }); // first day of this month
    insertReceipt(t.db, c, { payment_date: "2026-10-19", amount_agorot: 500_000, issue_date: "2026-10-19" }); // today
  });

  it("this month and this year are the archive's totals by payment date, not by issue date", () => {
    const d = dash();
    expect(d.income.month).toEqual(archive({ month: "10" }).totals);
    expect(d.income.month.incomeAgorot).toBe(900_000); // 1 and 19 October; not the receipt paid on 30 September
    expect(d.income.month.countedCount).toBe(2);
    expect(d.income.year).toEqual(archive({ year: "2026" }).totals);
    expect(d.income.year.incomeAgorot).toBe(1_400_000); // January, September, October; not 31 December 2025
    expect(d.income.year.countedCount).toBe(4);
  });

  it("counts receipts issued this month by their issue date, apart from income", () => {
    // Issued in October: the one paid on 30 September and the two paid in October.
    expect(dash().income.issuedThisMonth).toEqual({ count: 3, cancelledCount: 0 });
  });

  it("the monthly chart is the archive's month series, with every year that has receipts", () => {
    const d = dash();
    expect(d.chart.year).toBe(2026);
    expect(d.chart.years).toEqual([2026, 2025]);
    expect(d.chart.months).toEqual(archive({ year: "2026" }).months);
    expect(d.chart.months.map((m) => m.incomeAgorot)).toEqual([200_000, 0, 0, 0, 0, 0, 0, 0, 300_000, 900_000, 0, 0]);
    expect(d.chart.total).toEqual(archive({ year: "2026" }).totals);
  });

  it("another year can be selected for the chart; this month and this year stay the current ones", () => {
    const d = dash({ year: "2025" });
    expect(d.chart.year).toBe(2025);
    expect(d.chart.months).toEqual(archive({ year: "2025" }).months);
    expect(d.chart.months[11]!.incomeAgorot).toBe(100_000);
    expect(d.chart.total.incomeAgorot).toBe(100_000);
    expect(d.income.month.incomeAgorot).toBe(900_000);
    expect(d.income.year.incomeAgorot).toBe(1_400_000);
  });

  it("refuses a year that is not a year", () => {
    expect(() => dash({ year: "20x6" })).toThrow(/שנה לא תקינה/);
    expect(() => dash({ year: "all" })).toThrow(/שנה לא תקינה/);
    expect(() => dash({ year: "1900" })).toThrow(/לא תקינ/);
    expect(dash({ year: "" }).chart.year).toBe(2026);
  });

  it("a cancelled receipt is never income, but it was issued and it is listed", () => {
    const id = insertReceipt(t.db, c, { payment_date: "2026-10-10", amount_agorot: 999_900, issue_date: "2026-10-19" });
    cancel(t.db, id);
    const d = dash();
    expect(d.income.month.incomeAgorot).toBe(900_000);
    expect(d.income.month.cancelledCount).toBe(1);
    expect(d.income.month.cancelledAgorot).toBe(999_900);
    expect(d.income.month).toEqual(archive({ month: "10" }).totals);
    expect(d.income.issuedThisMonth).toEqual({ count: 4, cancelledCount: 1 });
    expect(d.chart.months[9]!.incomeAgorot).toBe(900_000);
    expect(d.recent.find((r) => r.id === id)).toMatchObject({ status: "cancelled", countsInIncome: false });
  });

  it("a possible duplicate is counted once, through the original", () => {
    const original = insertReceipt(t.db, c, { payment_date: "2026-10-05", amount_agorot: 250_000, issue_date: "2026-10-19" });
    const twin = insertReceipt(t.db, c, { payment_date: "2026-10-05", amount_agorot: 250_000, issue_date: "2026-10-19" });
    flagDuplicate(t.db, twin, original, "possible");
    const d = dash();
    expect(d.income.month.incomeAgorot).toBe(1_150_000);
    expect(d.income.month.duplicateCount).toBe(1);
    expect(d.income.month).toEqual(archive({ month: "10" }).totals);
    expect(d.recent.find((r) => r.id === twin)).toMatchObject({ status: "issued", countsInIncome: false, duplicateStatus: "possible" });
  });

  it("reports what the archive covers: how many receipts, how many imported, since when", () => {
    insertReceipt(t.db, c, { source_system: "yeshinvoice", number: 3001, payment_date: "2024-06-15", issue_date: "2024-06-15", amount_agorot: 10_000 });
    const d = dash();
    expect(d.coverage).toEqual({ receiptCount: 6, importedCount: 1, firstPaymentDate: "2024-06-15" });
    expect(d.chart.years).toEqual([2026, 2025, 2024]);
  });
});

describe("recent receipts", () => {
  it("lists the five most recently issued receipts, newest first, whatever their status", () => {
    const c = addCustomer(t.db, "לקוח");
    const ids = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07"].map((d) =>
      insertReceipt(t.db, c, { issue_date: d, payment_date: d, amount_agorot: 1000, customer_name: "לקוח" }),
    );
    cancel(t.db, ids[6]!);
    const d = dash();
    expect(d.recent.map((r) => r.id)).toEqual([ids[6], ids[5], ids[4], ids[3], ids[2]]);
    expect(d.recent[0]).toMatchObject({ status: "cancelled", customerName: "לקוח", amountAgorot: 1000, paymentDate: "2026-10-07" });
    expect(d.recent[1]).toMatchObject({ status: "issued", countsInIncome: true });
  });
});

describe("hours", () => {
  let a: number;
  let b: number;
  let unrated: number;
  beforeEach(() => {
    a = addCustomer(t.db, "אלפא");
    b = addCustomer(t.db, "בטא");
    unrated = addCustomer(t.db, "גמא");
  });

  it("this month's hours and their calculated value are the work-entries totals, billed or not", () => {
    entry(a, "2026-10-01", 90); // 1:30 × ₪200 = ₪300
    entry(a, "2026-10-19", 60); // today
    entry(b, "2026-10-31", 30, 15_000); // last day of the month: ₪75
    entry(a, "2026-09-30", 480); // last month
    entry(a, "2026-11-01", 480); // next month
    entry(unrated, "2026-10-10", 120, null); // no rate: hours without a value
    const d = dash();
    expect(d.hours.month).toEqual(listWorkEntries(t.db, { month: "2026-10" }).totals);
    expect(d.hours.month).toEqual({ entryCount: 4, minutes: 300, amountAgorot: 57_500, unratedMinutes: 120 }); // ₪300 + ₪200 + ₪75
  });

  it("hours not on an issued receipt: every month, grouped by customer, with where a receipt can start", () => {
    const w1 = entry(a, "2026-08-10", 120);
    entry(a, "2026-10-05", 60);
    entry(b, "2026-09-15", 240);
    entry(b, "2026-09-16", 30, null);
    entry(unrated, "2026-10-01", 60, null);

    // A receipt that billed one of אלפא's entries: that entry is out of the unbilled figures.
    const r = insertReceipt(t.db, a, { payment_date: "2026-08-31", amount_agorot: 40_000, issue_date: "2026-09-01" });
    linkWork(t.db, r, w1);

    const d = dash();
    expect(d.hours.unbilled).toEqual(listWorkEntries(t.db, { status: "unbilled" }).totals);
    expect(d.hours.unbilled).toEqual({ entryCount: 4, minutes: 390, amountAgorot: 100_000, unratedMinutes: 90 });

    expect(d.hours.unbilledByCustomer.map((c) => c.customerName)).toEqual(["בטא", "אלפא", "גמא"]); // most minutes first
    expect(d.hours.unbilledByCustomer[0]).toMatchObject({
      customerId: b,
      entryCount: 2,
      minutes: 270,
      amountAgorot: 80_000,
      unratedMinutes: 30,
      billableMinutes: 240,
      months: ["2026-09"],
      billableMonth: "2026-09",
      archived: false,
    });
    expect(d.hours.unbilledByCustomer[1]).toMatchObject({ customerId: a, minutes: 60, billableMinutes: 60, months: ["2026-10"], billableMonth: "2026-10" });
    // Only unrated entries: nothing a receipt can be made from.
    expect(d.hours.unbilledByCustomer[2]).toMatchObject({ customerId: unrated, minutes: 60, amountAgorot: 0, billableMinutes: 0, billableMonth: null });
  });

  it("the newest month with rated entries is where the selection opens; months are listed newest first", () => {
    entry(a, "2026-07-01", 60);
    entry(a, "2026-09-01", 60);
    entry(a, "2026-10-01", 60, null);
    const [row] = dash().hours.unbilledByCustomer;
    expect(row).toMatchObject({ months: ["2026-10", "2026-09", "2026-07"], billableMonth: "2026-09", billableMinutes: 120 });
  });

  it("hours on a cancelled receipt are unbilled again; an archived customer has no receipt shortcut", () => {
    const w = entry(a, "2026-10-02", 120);
    const r = insertReceipt(t.db, a, { payment_date: "2026-10-02", amount_agorot: 40_000, issue_date: "2026-10-03" });
    linkWork(t.db, r, w);
    expect(dash().hours.unbilled.entryCount).toBe(0);
    cancel(t.db, r);
    expect(dash().hours.unbilled).toMatchObject({ entryCount: 1, minutes: 120, amountAgorot: 40_000 });
    expect(dash().hours.unbilledByCustomer[0]).toMatchObject({ customerId: a, billableMonth: "2026-10" });

    t.db.prepare("UPDATE customers SET archived_at = '2026-10-18T10:00:00.000Z' WHERE id = ?").run(a);
    expect(dash().hours.unbilledByCustomer[0]).toMatchObject({ customerId: a, archived: true, billableMinutes: 120, billableMonth: null });
  });
});

describe("over the seeded history", () => {
  it("matches the archive year by year and month by month", () => {
    seedArchive(t.db);
    for (const year of ["2024", "2025", "2026"]) {
      const d = dash({ year });
      const a = archive({ year });
      expect(d.chart.months).toEqual(a.months);
      expect(d.chart.total).toEqual(a.totals);
      expect(d.chart.years).toEqual(a.years.map((y) => y.year));
    }
    const d = dash();
    expect(d.income.year).toEqual(archive({ year: "2026" }).totals);
    expect(d.coverage).toMatchObject({ receiptCount: 8, importedCount: 1, firstPaymentDate: "2024-03-10" });
    expect(d.recent).toHaveLength(5);
  });
});

describe("GET /api/dashboard", () => {
  it("answers with the dashboard for the current date in Israel", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/dashboard" });
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json() as Dashboard;
    expect(d.today).toBe(todayInIsrael());
    expect(d.month).toBe(todayInIsrael().slice(0, 7));
    expect(d.chart.year).toBe(Number(todayInIsrael().slice(0, 4)));
    expect(Object.keys(d).sort()).toEqual(["chart", "coverage", "hours", "income", "month", "recent", "today"]);
  });

  it("selects the chart's year and refuses a bad one", async () => {
    const ok = await t.app.inject({ method: "GET", url: "/api/dashboard?year=2025" });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as Dashboard).chart.year).toBe(2025);
    const bad = await t.app.inject({ method: "GET", url: "/api/dashboard?year=abcd" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("validation");
    const all = await t.app.inject({ method: "GET", url: "/api/dashboard?year=all" });
    expect(all.statusCode).toBe(400);
  });
});
