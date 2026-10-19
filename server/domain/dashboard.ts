/**
 * The dashboard (Step 9): what came in, what was worked, what needs attention. It reads only.
 *
 * Every money figure is the archive's own calculation (receipt-archive.ts): receipts grouped by
 * PAYMENT date (D2), counting only receipts with counts_in_income = 1, so cancelled receipts and
 * the second record of a possible duplicate pair (D4) are never income. Hours figures are the
 * work-entries calculations (work-entries.ts). Nothing is summed a second way here.
 */
import type { DB } from "../db/connection.js";
import type { Dashboard, DashboardCustomerHours } from "../../shared/api-types.js";
import { todayInIsrael } from "../../shared/format.js";
import { DomainError } from "./errors.js";
import { MAX_YEAR, MIN_YEAR, getReceiptArchive, listRecentReceipts, parseArchiveQuery } from "./receipt-archive.js";
import { listWorkEntries } from "./work-entries.js";

export const RECENT_RECEIPTS = 5;

/** `raw` is the query string: only `year` (the chart's year) is read; it is validated like the archive's. */
export function getDashboard(db: DB, raw: Record<string, unknown> = {}, now = new Date()): Dashboard {
  const today = todayInIsrael(now);
  const month = today.slice(0, 7);
  const currentYear = Number(today.slice(0, 4));
  const currentMonth = Number(today.slice(5, 7));

  // This month and this year, exactly as the archive shows them: the month view of the current
  // year gives the month's totals, and its year figures give the year's.
  const thisMonth = getReceiptArchive(db, parseArchiveQuery({ month: String(currentMonth) }, now), now);
  const yearTotals = thisMonth.years.find((y) => y.year === currentYear)!; // the archive always lists the current year

  // The chart's year: the current one unless asked otherwise ("all" has no monthly series).
  const yearText = typeof raw.year === "string" ? raw.year.trim() : "";
  if (yearText !== "" && (!/^\d{4}$/.test(yearText) || Number(yearText) < MIN_YEAR || Number(yearText) > MAX_YEAR)) {
    throw new DomainError("validation", "שנה לא תקינה.", 400, { year: "שנה לא תקינה" });
  }
  const chartFilters = parseArchiveQuery(yearText === "" ? {} : { year: yearText }, now);
  const chartYear = chartFilters.year as number;
  const chartArchive = chartYear === currentYear ? thisMonth : getReceiptArchive(db, chartFilters, now);
  const chartTotal = chartArchive.years.find((y) => y.year === chartYear)!;

  // Receipts issued this month: a count by ISSUE date, which is a different thing from income by
  // payment date. Cancelled receipts were issued too; they are counted and reported apart.
  const issued = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled
       FROM receipts_view WHERE substr(issue_date, 1, 7) = ?`,
    )
    .get(month) as { count: number; cancelled: number };

  const coverage = db
    .prepare(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN source_system <> 'app' THEN 1 ELSE 0 END), 0) AS imported,
              MIN(payment_date) AS first
       FROM receipts`,
    )
    .get() as { count: number; imported: number; first: string | null };

  // Hours: this month's entries (billed or not), and the entries of any month that are not on an
  // issued receipt. The per-customer figures come from the same listing.
  const hoursMonth = listWorkEntries(db, { month }).totals;
  const unbilled = listWorkEntries(db, { status: "unbilled" });
  const unbilledByCustomer: DashboardCustomerHours[] = unbilled.byCustomer.map((c) => {
    const entries = unbilled.entries.filter((e) => e.customerId === c.customerId);
    const months = [...new Set(entries.map((e) => e.workDate.slice(0, 7)))].sort().reverse();
    let billableMinutes = 0;
    let billableMonth: string | null = null;
    for (const e of entries) {
      if (e.amountAgorot === null) continue; // no rate, no amount: a receipt can't be made from it
      billableMinutes += e.minutes;
      const m = e.workDate.slice(0, 7);
      if (billableMonth === null || m > billableMonth) billableMonth = m;
    }
    // A receipt can only be issued to an active customer (hours page and issue flow both refuse).
    return { ...c, billableMinutes, months, billableMonth: c.archived ? null : billableMonth };
  });

  return {
    today,
    month,
    income: {
      month: thisMonth.totals,
      year: stripYear(yearTotals),
      issuedThisMonth: { count: issued.count, cancelledCount: issued.cancelled },
    },
    chart: {
      year: chartYear,
      years: chartArchive.years.map((y) => y.year),
      months: chartArchive.months,
      total: stripYear(chartTotal),
    },
    hours: { month: hoursMonth, unbilled: unbilled.totals, unbilledByCustomer },
    recent: listRecentReceipts(db, RECENT_RECEIPTS),
    coverage: { receiptCount: coverage.count, importedCount: coverage.imported, firstPaymentDate: coverage.first },
  };
}

function stripYear({ year: _year, ...totals }: Dashboard["chart"]["total"] & { year: number }) {
  return totals;
}
