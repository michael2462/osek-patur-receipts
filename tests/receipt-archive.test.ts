/**
 * The receipts archive (Step 6): year → month by payment date (D2), search, filters, totals that
 * leave out cancelled receipts and the second record of a duplicate pair (D4), customer history,
 * and downloading the stored original. In-memory DB, throwaway data directory, fictional data.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getReceiptArchive, parseArchiveQuery } from "../server/domain/receipt-archive.js";
import { todayInIsrael } from "../shared/format.js";
import type { ArchiveTotals, Customer, IssueResult, Receipt, ReceiptArchive } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";
import { flagDuplicate, seedArchive } from "./helpers/archive.js";

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const currentYear = Number(todayInIsrael().slice(0, 4));

let t: ReturnType<typeof testApp>;
let seed: ReturnType<typeof seedArchive>;

async function archive(query = ""): Promise<ReceiptArchive> {
  const res = await t.app.inject({ method: "GET", url: `/api/receipts/archive${query ? `?${query}` : ""}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ReceiptArchive;
}
const numbers = (a: ReceiptArchive) => a.receipts.map((r) => r.number);
const totals = (o: Partial<ArchiveTotals>): ArchiveTotals => ({
  receiptCount: 0,
  countedCount: 0,
  incomeAgorot: 0,
  cancelledCount: 0,
  cancelledAgorot: 0,
  duplicateCount: 0,
  duplicateAgorot: 0,
  ...o,
});
const pick = ({ receiptCount, countedCount, incomeAgorot, cancelledCount, cancelledAgorot, duplicateCount, duplicateAgorot }: ArchiveTotals) => ({
  receiptCount,
  countedCount,
  incomeAgorot,
  cancelledCount,
  cancelledAgorot,
  duplicateCount,
  duplicateAgorot,
});

describe("archive over seeded history", () => {
  beforeEach(() => {
    t = testApp({ pdf: new FakePdfRenderer() });
    seed = seedArchive(t.db);
  });
  afterEach(() => t.cleanup());

  describe("year → month by payment date", () => {
    it("defaults to the current year in Israel and still lists every year that has receipts", async () => {
      const a = await archive();
      expect(a.filters).toEqual({ year: currentYear, month: null, q: null, from: null, to: null, customerId: null, status: null, method: null });
      expect(a.currentYear).toBe(currentYear);
      expect(a.receipts).toEqual([]); // the seeded history is in 2024–2025
      expect(a.totals).toEqual(totals({}));
      expect(a.years.map((y) => y.year)).toEqual([...new Set([currentYear, 2025, 2024])].sort((x, y) => y - x));
      expect(a.months).toHaveLength(12);
      expect(a.months.every((m) => m.receiptCount === 0)).toBe(true);
    });

    it("groups a year by payment month, newest payment first, with empty months present", async () => {
      const a = await archive("year=2025");
      expect(numbers(a)).toEqual([800011, 3001, 800010, 800009, 800008, 800007, 800006]);
      expect(a.months.map((m) => m.month)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      const byMonth = Object.fromEntries(a.months.map((m) => [m.month, pick(m)]));
      expect(byMonth[1]).toEqual(totals({ receiptCount: 2, countedCount: 2, incomeAgorot: 640_050 }));
      expect(byMonth[2]).toEqual(totals({ receiptCount: 2, countedCount: 1, incomeAgorot: 200_000, cancelledCount: 1, cancelledAgorot: 98_000 }));
      expect(byMonth[3]).toEqual(totals({ receiptCount: 1, duplicateCount: 1, duplicateAgorot: 200_000 }));
      expect(byMonth[6]).toEqual(totals({ receiptCount: 1, countedCount: 1, incomeAgorot: 120_000 }));
      expect(byMonth[12]).toEqual(totals({ receiptCount: 1, countedCount: 1, incomeAgorot: 45_000 }));
      for (const m of [4, 5, 7, 8, 9, 10, 11]) expect(byMonth[m]).toEqual(totals({}));
      expect(a.totals).toEqual(
        totals({ receiptCount: 7, countedCount: 5, incomeAgorot: 1_005_050, cancelledCount: 1, cancelledAgorot: 98_000, duplicateCount: 1, duplicateAgorot: 200_000 }),
      );
    });

    it("selects one month; the year and month figures stay for navigation", async () => {
      const a = await archive("year=2025&month=2");
      expect(a.filters).toMatchObject({ year: 2025, month: 2 });
      expect(numbers(a)).toEqual([800009, 800008]);
      expect(a.totals).toEqual(totals({ receiptCount: 2, countedCount: 1, incomeAgorot: 200_000, cancelledCount: 1, cancelledAgorot: 98_000 }));
      expect(a.months.find((m) => m.month === 1)!.receiptCount).toBe(2);
      expect(pick(a.years.find((y) => y.year === 2025)!)).toEqual(
        totals({ receiptCount: 7, countedCount: 5, incomeAgorot: 1_005_050, cancelledCount: 1, cancelledAgorot: 98_000, duplicateCount: 1, duplicateAgorot: 200_000 }),
      );
      expect(pick(a.years.find((y) => y.year === 2024)!)).toEqual(totals({ receiptCount: 1, countedCount: 1, incomeAgorot: 150_000 }));
    });

    it("shows an empty month and an empty year as zeros, not errors", async () => {
      expect((await archive("year=2025&month=4")).receipts).toEqual([]);
      const old = await archive("year=2019");
      expect(old.receipts).toEqual([]);
      expect(old.years.map((y) => y.year)).toContain(2019); // the selected year is always navigable
    });

    it("year=all lists every receipt across years and has no month grid", async () => {
      const a = await archive("year=all");
      expect(a.months).toEqual([]);
      expect(numbers(a)).toEqual([800011, 3001, 800010, 800009, 800008, 800007, 800006, 800005]);
      expect(a.totals.incomeAgorot).toBe(1_155_050);
      expect(a.totals.receiptCount).toBe(a.totals.countedCount + a.totals.cancelledCount + a.totals.duplicateCount);
    });

    it("files a receipt by payment date even when it was issued in another year (D2)", async () => {
      // #3001 was issued 2025-06-15; #800005 was issued 2026-10-17 but paid 2024-03-10.
      expect(numbers(await archive("year=2024"))).toEqual([800005]);
      expect((await archive("year=2024")).receipts[0]).toMatchObject({ issueDate: "2026-10-17", paymentDate: "2024-03-10" });
    });
  });

  describe("cancelled and duplicate receipts", () => {
    it("lists them with their status but leaves them out of income", async () => {
      const a = await archive("year=2025");
      const cancelled = a.receipts.find((r) => r.number === 800008)!;
      expect(cancelled).toMatchObject({ status: "cancelled", countsInIncome: false });
      expect(cancelled.cancelledAt).not.toBeNull();
      const dup = a.receipts.find((r) => r.number === 800010)!;
      expect(dup).toMatchObject({ status: "issued", countsInIncome: false, duplicateStatus: "possible", duplicateOfId: seed.ids.r800009 });
      expect(a.receipts.find((r) => r.number === 800009)).toMatchObject({ countsInIncome: true, duplicateStatus: "none" });
      expect(a.receipts.find((r) => r.number === 3001)).toMatchObject({ sourceSystem: "yeshinvoice", countsInIncome: true });
    });

    it("follows the latest duplicate review: confirmed distinct counts again", async () => {
      flagDuplicate(t.db, seed.ids.r800010, null, "confirmed_distinct");
      const a = await archive("year=2025&month=3");
      expect(a.receipts[0]).toMatchObject({ countsInIncome: true, duplicateStatus: "confirmed_distinct" });
      expect(a.totals).toEqual(totals({ receiptCount: 1, countedCount: 1, incomeAgorot: 200_000 }));
    });

    it("counts a confirmed duplicate pair once", async () => {
      flagDuplicate(t.db, seed.ids.r800010, seed.ids.r800009, "confirmed_duplicate");
      const a = await archive("year=2025&customerId=" + seed.customers.acme);
      expect(a.totals).toEqual(totals({ receiptCount: 2, countedCount: 1, incomeAgorot: 200_000, duplicateCount: 1, duplicateAgorot: 200_000 }));
    });
  });

  describe("search", () => {
    it("finds a receipt by number, whole or partial", async () => {
      expect(numbers(await archive("year=all&q=800009"))).toEqual([800009]);
      expect(numbers(await archive("year=all&q=80001"))).toEqual([800011, 800010]);
      expect(numbers(await archive("year=all&q=3001"))).toEqual([3001]);
    });

    it("finds by Hebrew customer name, ignoring niqqud, final letters, quotes, case and בע\"מ", async () => {
      const q = (s: string) => archive(`year=all&q=${encodeURIComponent(s)}`);
      expect(numbers(await q("סטודיו אור"))).toEqual([3001, 800008, 800007]);
      expect(numbers(await q('סטודיו אור בע"מ'))).toEqual([3001, 800008, 800007]);
      expect(numbers(await q("סטודיו-אור"))).toEqual([3001, 800008, 800007]);
      expect(numbers(await q("כהנ"))).toEqual([800011, 800006, 800005]); // final letter typed as regular
      expect(numbers(await q("דָּנָה"))).toEqual([800011, 800006, 800005]); // with niqqud
      expect(numbers(await q("ACME"))).toEqual([800010, 800009]);
      expect(numbers(await q("אין כזה לקוח"))).toEqual([]);
    });

    it("finds by the customer's current name as well as the name printed on the receipt", async () => {
      const res = await t.app.inject({ method: "PUT", url: `/api/customers/${seed.customers.dana}`, payload: { name: "דנה כהן-לוי" } });
      expect(res.statusCode).toBe(200);
      const a = await archive(`year=all&q=${encodeURIComponent("לוי")}`);
      expect(numbers(a)).toEqual([800011, 800006, 800005]);
      expect(a.receipts[0]!.customerName).toBe("דנה כהן"); // the printed name never changes (I11)
    });

    it("finds by amount in the formats people type", async () => {
      const q = (s: string) => archive(`year=all&q=${encodeURIComponent(s)}`);
      expect(numbers(await q("3200"))).toEqual([800006]);
      expect(numbers(await q("3,200.00"))).toEqual([800006]);
      expect(numbers(await q("₪ 3,200.00"))).toEqual([800006]);
      expect(numbers(await q("3,200.50"))).toEqual([800007]);
      expect(numbers(await q("₪3200.5"))).toEqual([800007]);
      expect(numbers(await q("2000"))).toEqual([800010, 800009]);
    });

    it("searches inside the selected period and reports matches in other years", async () => {
      const a = await archive(`year=${currentYear}&q=${encodeURIComponent("סטודיו")}`);
      expect(a.receipts).toEqual([]);
      expect(a.years.find((y) => y.year === 2025)!.receiptCount).toBe(3);
      expect(a.years.find((y) => y.year === 2024)!.receiptCount).toBe(0);
    });
  });

  describe("filters", () => {
    it("by customer", async () => {
      const a = await archive(`year=2025&customerId=${seed.customers.dana}`);
      expect(numbers(a)).toEqual([800011, 800006]);
      expect(a.months.filter((m) => m.receiptCount).map((m) => [m.month, m.incomeAgorot])).toEqual([
        [1, 320_000],
        [12, 45_000],
      ]);
      expect((await archive(`year=all&customerId=${seed.customers.empty}`)).receipts).toEqual([]);
      expect((await archive("year=all&customerId=99999")).receipts).toEqual([]);
    });

    it("by status", async () => {
      expect(numbers(await archive("year=all&status=cancelled"))).toEqual([800008]);
      const issued = await archive("year=all&status=issued");
      expect(numbers(issued)).not.toContain(800008);
      expect(numbers(issued)).toContain(800010); // a possible duplicate is still an issued receipt
      expect(issued.totals.cancelledCount).toBe(0);
    });

    it("by payment method", async () => {
      expect(numbers(await archive("year=all&method=cheque"))).toEqual([800010, 800009]);
      expect(numbers(await archive("year=all&method=cash"))).toEqual([800007]);
      expect(numbers(await archive("year=all&method=credit_card"))).toEqual([]);
    });

    it("by payment-date range, inclusive at both ends", async () => {
      expect(numbers(await archive("year=all&from=2025-01-20&to=2025-02-28"))).toEqual([800009, 800008, 800007]);
      expect(numbers(await archive("year=all&from=2025-06-15"))).toEqual([800011, 3001]);
      expect(numbers(await archive("year=all&to=2024-12-31"))).toEqual([800005]);
      // The range narrows the selected year rather than replacing it.
      expect(numbers(await archive("year=2024&from=2025-01-01"))).toEqual([]);
    });

    it("combines filters, search and period", async () => {
      expect(numbers(await archive(`year=2025&customerId=${seed.customers.studio}&status=issued`))).toEqual([3001, 800007]);
      expect(numbers(await archive(`year=all&method=bank_transfer&q=${encodeURIComponent("סטודיו")}`))).toEqual([3001, 800008]);
      expect(numbers(await archive("year=2025&month=1&q=3200"))).toEqual([800006]);
      expect(numbers(await archive(`year=all&method=cheque&status=issued&from=2025-03-01&q=acme`))).toEqual([800010]);
      const a = await archive(`year=2025&customerId=${seed.customers.studio}`);
      expect(a.totals).toEqual(totals({ receiptCount: 3, countedCount: 2, incomeAgorot: 440_050, cancelledCount: 1, cancelledAgorot: 98_000 }));
    });

    it("treats empty parameters as not set", async () => {
      const a = await archive("year=&month=&q=%20&from=&to=&customerId=&status=&method=");
      expect(a.filters).toEqual({ year: currentYear, month: null, q: null, from: null, to: null, customerId: null, status: null, method: null });
    });
  });

  describe("customer history and totals", () => {
    it("adds receipt totals to the customer, by the same rule", async () => {
      const get = async (id: number) => (await t.app.inject({ method: "GET", url: `/api/customers/${id}` })).json() as Customer;
      expect(await get(seed.customers.studio)).toMatchObject({
        receiptCount: 3,
        countedReceiptCount: 2,
        incomeAgorot: 440_050,
        cancelledReceiptCount: 1,
        lastPaymentDate: "2025-06-15",
      });
      expect(await get(seed.customers.acme)).toMatchObject({ receiptCount: 2, countedReceiptCount: 1, incomeAgorot: 200_000, cancelledReceiptCount: 0 });
      expect(await get(seed.customers.dana)).toMatchObject({ receiptCount: 3, countedReceiptCount: 3, incomeAgorot: 515_000, lastPaymentDate: "2025-12-31" });
      expect(await get(seed.customers.empty)).toMatchObject({
        receiptCount: 0,
        countedReceiptCount: 0,
        incomeAgorot: 0,
        cancelledReceiptCount: 0,
        lastPaymentDate: null,
      });
    });

    it("includes the totals in the customers list", async () => {
      const list = (await t.app.inject({ method: "GET", url: "/api/customers?status=all" })).json() as Customer[];
      const byName = Object.fromEntries(list.map((c) => [c.name, c]));
      expect(byName["Acme Ltd"]).toMatchObject({ incomeAgorot: 200_000, countedReceiptCount: 1 });
      expect(byName["לקוח בלי קבלות"]).toMatchObject({ incomeAgorot: 0, receiptCount: 0 });
      expect(list.reduce((s, c) => s + c.incomeAgorot, 0)).toBe((await archive("year=all")).totals.incomeAgorot);
    });

    it("lists a customer's whole history, cancelled included, newest payment first", async () => {
      const a = await archive(`year=all&customerId=${seed.customers.studio}`);
      expect(numbers(a)).toEqual([3001, 800008, 800007]);
      expect(a.receipts.map((r) => r.status)).toEqual(["issued", "cancelled", "issued"]);
      expect(a.years.filter((y) => y.receiptCount).map((y) => [y.year, y.incomeAgorot])).toEqual([[2025, 440_050]]);
    });
  });

  describe("invalid query parameters", () => {
    const bad: [string, string][] = [
      ["year=abc", "year"],
      ["year=1800", "year"],
      ["year=20255", "year"],
      ["month=13&year=2025", "month"],
      ["month=0&year=2025", "month"],
      ["month=x&year=2025", "month"],
      ["month=3&year=all", "month"],
      ["from=2025-02-30", "from"],
      ["to=31%2F12%2F2025", "to"],
      ["from=2025-03-01&to=2025-02-01", "to"],
      ["customerId=-1", "customerId"],
      ["customerId=abc", "customerId"],
      ["customerId=1.5", "customerId"],
      ["status=void", "status"],
      ["method=crypto", "method"],
      [`q=${encodeURIComponent("א".repeat(101))}`, "q"],
      ["q=a&q=b", "q"],
      ["year=2025&year=2024", "year"],
    ];
    it.each(bad)("%s → 400 on %s", async (query, field) => {
      const res = await t.app.inject({ method: "GET", url: `/api/receipts/archive?${query}` });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: "validation", fields: { [field]: expect.any(String) } });
    });
  });
});

describe("archive defaults and edge cases (domain)", () => {
  beforeEach(() => {
    t = testApp({ pdf: new FakePdfRenderer() });
  });
  afterEach(() => t.cleanup());

  it("takes the current year from Israel time, not UTC", () => {
    const newYearInIsrael = new Date("2026-12-31T22:30:00Z"); // 00:30 on 1 Jan 2027 in Israel
    expect(parseArchiveQuery({}, newYearInIsrael).year).toBe(2027);
    const a = getReceiptArchive(t.db, parseArchiveQuery({}, newYearInIsrael), newYearInIsrael);
    expect(a.currentYear).toBe(2027);
    expect(a.years.map((y) => y.year)).toEqual([2027]);
  });

  it("an empty archive has the current year, twelve empty months and no receipts", async () => {
    const a = await archive();
    expect(a.years).toEqual([{ year: currentYear, ...totals({}) }]);
    expect(a.months).toHaveLength(12);
    expect(a.receipts).toEqual([]);
  });
});

describe("downloading the stored original from the archive", () => {
  const today = todayInIsrael();
  const daysAgo = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

  beforeEach(async () => {
    t = testApp({ pdf: new FakePdfRenderer() });
    await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS });
  });
  afterEach(() => t.cleanup());

  it("returns bytes whose sha256 equals the stored pdfSha256, inline and as a download", async () => {
    const customer = (await t.app.inject({ method: "POST", url: "/api/customers", payload: { name: "לקוחה לדוגמה" } })).json() as Customer;
    const issued: Receipt[] = [];
    for (const [days, amount] of [[3, 320_000], [40, 150_050]] as const) {
      const res = await t.app.inject({
        method: "POST",
        url: "/api/receipts",
        payload: {
          issueToken: crypto.randomUUID(),
          customerId: customer.id,
          paymentDate: daysAgo(days),
          amountAgorot: amount,
          paymentMethod: "bank_transfer",
        },
      });
      expect(res.statusCode).toBe(201);
      issued.push((res.json() as IssueResult).receipt);
    }

    for (const receipt of issued) {
      const year = receipt.paymentDate.slice(0, 4);
      const month = Number(receipt.paymentDate.slice(5, 7));
      const a = await archive(`year=${year}&month=${month}&q=${receipt.number}`);
      expect(numbers(a)).toEqual([receipt.number]);
      const row = a.receipts[0]!;

      const stored = (await t.app.inject({ method: "GET", url: `/api/receipts/${row.id}` })).json() as Receipt;
      const download = await t.app.inject({ method: "GET", url: `/api/receipts/${row.id}/pdf?download=1` });
      expect(download.statusCode).toBe(200);
      expect(download.headers["content-type"]).toBe("application/pdf");
      expect(String(download.headers["content-disposition"])).toMatch(/^attachment; filename="receipt-\d+\.pdf"/);
      expect(sha256(download.rawPayload)).toBe(stored.pdfSha256);

      const inline = await t.app.inject({ method: "GET", url: `/api/receipts/${row.id}/pdf` });
      expect(String(inline.headers["content-disposition"])).toMatch(/^inline;/);
      expect(sha256(inline.rawPayload)).toBe(stored.pdfSha256);

      // And it is the file in the archive folder, filed by payment month (D2).
      const file = path.join(t.dataDir, "archive", year, receipt.paymentDate.slice(5, 7), stored.pdfFileName);
      expect(sha256(fs.readFileSync(file))).toBe(stored.pdfSha256);
    }
  });
});
