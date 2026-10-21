import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ArchiveQuery, ArchiveTotals, Customer, ReceiptArchive, ReceiptStatus } from "../../../shared/api-types";
import { formatDate, formatMoney, todayInIsrael } from "../../../shared/format";
import { monthLabel } from "../../../shared/hours";
import { PAYMENT_METHOD_DEFS, PAYMENT_METHODS } from "../../../shared/payment-methods";
import { api, ApiFailure } from "../api";
import { PlusIcon } from "../components/icons";
import { DateField } from "../components/DateField";
import { ArchiveTable, receiptCountLabel } from "../components/ArchiveTable";
import "../components/ReceiptArchive.css";

const STATUS_OPTIONS: { value: ReceiptStatus | null; label: string }[] = [
  { value: null, label: "הכול" },
  { value: "issued", label: "הופקו" },
  { value: "cancelled", label: "מבוטלות" },
];

const shortMonth = new Intl.DateTimeFormat("he-IL", { month: "long", timeZone: "UTC" });
const monthName = (m: number) => shortMonth.format(new Date(Date.UTC(2000, m - 1, 1)));

/**
 * The receipts archive: Year → Month by PAYMENT date (D2), search, filters and totals. Everything lives
 * in the URL (?year=&month=&q=&from=&to=&customer=&status=&method=), so a view can be bookmarked and
 * the back button works. Totals count only receipts that count in income (see receipt-archive.ts).
 */
export function ReceiptsPage() {
  const [params, setParams] = useSearchParams();
  const query = useMemo(() => readQuery(params), [params]);
  const [data, setData] = useState<ReceiptArchive | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [search, setSearch] = useState(query.q ?? "");
  const [rangeOpen, setRangeOpen] = useState(Boolean(query.from || query.to));
  const [rangeKey, setRangeKey] = useState(0);

  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null || v === "") next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  // Search as you type, without a request per keystroke.
  useEffect(() => {
    if ((query.q ?? "") === search.trim()) return;
    const timer = setTimeout(() => update({ q: search.trim() || null }), 250);
    return () => clearTimeout(timer);
  }, [search]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow the URL when it changes from elsewhere (clear filters, back button).
  useEffect(() => {
    if ((query.q ?? "") !== search.trim()) setSearch(query.q ?? "");
  }, [query.q]); // eslint-disable-line react-hooks/exhaustive-deps

  const key = JSON.stringify(query);
  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .receiptArchive(query)
      .then((d) => live && (setData(d), setError(null)))
      .catch((e: ApiFailure) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.listCustomers("all").then(setCustomers).catch(() => setCustomers([]));
  }, []);

  const filtersActive = Boolean(query.q || query.from || query.to || query.customerId || query.status || query.method);
  const clearFilters = () => {
    setSearch("");
    setRangeKey((k) => k + 1);
    update({ q: null, from: null, to: null, customer: null, status: null, method: null });
  };

  const year = data?.filters.year ?? Number(todayInIsrael().slice(0, 4));
  const month = data?.filters.month ?? null;
  const periodLabel = year === "all" ? "כל השנים" : month ? monthLabel(`${year}-${String(month).padStart(2, "0")}`) : String(year);
  const currentMonth = todayInIsrael().slice(0, 7);

  const totalInYears = data?.years.reduce((s, y) => s + y.receiptCount, 0) ?? 0;
  const inSelectedYear = year === "all" ? totalInYears : (data?.years.find((y) => y.year === year)?.receiptCount ?? 0);
  const elsewhere = totalInYears - inSelectedYear;
  const nothingAtAll = data !== null && !filtersActive && totalInYears === 0;

  return (
    <div className="page page-wide">
      <header className="page-header">
        <div>
          <h1>קבלות</h1>
          <p>ארכיון הקבלות לפי תאריך התשלום. ההורדה מחזירה תמיד את הקובץ המקורי שנשמר בהפקה.</p>
        </div>
        <div className="actions">
          <Link to="/receipts/import" className="btn">
            רישום קבלה קודמת
          </Link>
          <Link to="/receipts/new" className="btn btn-primary">
            <PlusIcon />
            קבלה חדשה
          </Link>
        </div>
      </header>

      <div className="archive" aria-busy={loading}>
        {data && !nothingAtAll && (
          <>
            <div className="archive-period">
              <div className="segmented archive-years" role="group" aria-label="בחירת שנה">
                {data.years.map((y) => (
                  <button
                    key={y.year}
                    type="button"
                    aria-pressed={year === y.year}
                    title={`${receiptCountLabel(y.receiptCount)} · ${formatMoney(y.incomeAgorot)}`}
                    onClick={() => update({ year: y.year === data.currentYear ? null : String(y.year), month: null })}
                  >
                    {y.year}
                  </button>
                ))}
                <button type="button" aria-pressed={year === "all"} onClick={() => update({ year: "all", month: null })}>
                  כל השנים
                </button>
              </div>
              {year !== "all" && month !== null && (
                <button type="button" className="btn btn-ghost" onClick={() => update({ month: null })}>
                  כל שנת <bdi>{year}</bdi>
                </button>
              )}
            </div>

            {year !== "all" && (
              <div className="month-grid" role="group" aria-label={`חודשי ${year}`}>
                {data.months.map((m) => {
                  const key = `${year}-${String(m.month).padStart(2, "0")}`;
                  const empty = m.receiptCount === 0;
                  return (
                    <button
                      key={m.month}
                      type="button"
                      className={`month-cell${empty ? " is-empty" : ""}${key > currentMonth ? " is-future" : ""}`}
                      aria-pressed={month === m.month}
                      aria-label={`${monthLabel(key)}: ${receiptCountLabel(m.receiptCount)}, הכנסות ${formatMoney(m.incomeAgorot)}`}
                      onClick={() => update({ month: month === m.month ? null : String(m.month) })}
                    >
                      <span className="month-name">{monthName(m.month)}</span>
                      <span className="month-income">
                        {empty ? "—" : <bdi dir="ltr">{formatMoney(m.incomeAgorot)}</bdi>}
                      </span>
                      <span className="month-count">{monthCountLabel(m)}</span>
                    </button>
                  );
                })}
              </div>
            )}

            <Stats totals={data.totals} periodLabel={periodLabel} filtered={filtersActive} />
          </>
        )}

        {!nothingAtAll && (
          <>
            <div className="archive-filters" role="search">
              <input
                type="search"
                className="input toolbar-search"
                placeholder="חיפוש: מספר קבלה, לקוח או סכום"
                aria-label="חיפוש לפי מספר קבלה, שם לקוח או סכום"
                value={search}
                maxLength={100}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                className="input"
                aria-label="סינון לפי לקוח"
                value={query.customerId ?? ""}
                onChange={(e) => update({ customer: e.target.value || null })}
              >
                <option value="">כל הלקוחות</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.archivedAt ? " (בארכיון)" : ""}
                  </option>
                ))}
              </select>
              <select
                className="input"
                aria-label="סינון לפי אמצעי תשלום"
                value={query.method ?? ""}
                onChange={(e) => update({ method: e.target.value || null })}
              >
                <option value="">כל אמצעי התשלום</option>
                {PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {PAYMENT_METHOD_DEFS[m].label}
                  </option>
                ))}
              </select>
              <div className="segmented" role="group" aria-label="סינון לפי סטטוס">
                {STATUS_OPTIONS.map((o) => (
                  <button key={o.label} type="button" aria-pressed={(query.status ?? null) === o.value} onClick={() => update({ status: o.value })}>
                    {o.label}
                  </button>
                ))}
              </div>
              <button type="button" className="btn" aria-expanded={rangeOpen} onClick={() => setRangeOpen((o) => !o)}>
                טווח תאריכי תשלום
                {(query.from || query.to) && <span className="filter-dot" aria-label="פעיל" />}
              </button>
            </div>

            {rangeOpen && (
              <div className="card archive-range" key={rangeKey}>
                <DateField
                  label="מתאריך תשלום"
                  value={query.from ?? ""}
                  onChange={(iso) => (iso || !query.from) && setRange({ from: iso || null })}
                />
                <DateField
                  label="עד תאריך תשלום"
                  value={query.to ?? ""}
                  onChange={(iso) => (iso || !query.to) && setRange({ to: iso || null })}
                />
                <div className="archive-range-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={!query.from && !query.to}
                    onClick={() => (setRangeKey((k) => k + 1), update({ from: null, to: null }))}
                  >
                    ניקוי טווח
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {error && (
          <div className="notice notice-error" role="alert">
            <span>
              {error}{" "}
              <Link to="/receipts" onClick={() => (setSearch(""), setRangeKey((k) => k + 1))}>
                חזרה לארכיון
              </Link>
            </span>
          </div>
        )}

        {nothingAtAll && (
          <div className="empty-state">
            <p>עדיין לא הופקו קבלות.</p>
            <Link to="/receipts/new" className="btn" style={{ marginTop: "var(--s-16)" }}>
              הפקת הקבלה הראשונה
            </Link>
          </div>
        )}

        {data && !nothingAtAll && (
          <>
            <div className="archive-results" aria-live="polite">
              <span>
                <strong>{receiptCountLabel(data.receipts.length)}</strong> ב{periodLabel}
                {query.from || query.to ? (
                  <>
                    {" · "}תשלום {query.from ? <>מ־<bdi>{formatDate(query.from)}</bdi> </> : null}
                    {query.to ? <>עד <bdi>{formatDate(query.to)}</bdi></> : null}
                  </>
                ) : null}
              </span>
              {filtersActive && (
                <button type="button" className="link-button" onClick={clearFilters}>
                  ניקוי חיפוש וסינון
                </button>
              )}
            </div>

            {filtersActive && elsewhere > 0 && year !== "all" && (
              <div className="notice notice-info">
                <span>
                  יש עוד {receiptCountLabel(elsewhere)} מתאימות בשנים אחרות.{" "}
                  <button type="button" className="link-button" onClick={() => update({ year: "all", month: null })}>
                    הצגת כל השנים
                  </button>
                </span>
              </div>
            )}

            {data.receipts.length === 0 ? (
              <div className="empty-state">
                {filtersActive ? (
                  <>
                    <p>לא נמצאו קבלות שמתאימות לחיפוש ולסינון ב{periodLabel}.</p>
                    <button type="button" className="btn" style={{ marginTop: "var(--s-16)" }} onClick={clearFilters}>
                      ניקוי חיפוש וסינון
                    </button>
                  </>
                ) : (
                  <p>אין קבלות עם תאריך תשלום ב{periodLabel}.</p>
                )}
              </div>
            ) : (
              <ArchiveTable receipts={data.receipts} groupByMonth={month === null} label={`קבלות · ${periodLabel}`} />
            )}
          </>
        )}
      </div>
    </div>
  );

  /** A date range defines the period itself, so it searches every year unless a year is picked after. */
  function setRange(change: { from?: string | null; to?: string | null }) {
    const next = { from: query.from ?? null, to: query.to ?? null, ...change };
    update({ ...next, ...(next.from || next.to ? { year: "all", month: null } : {}) });
  }
}

function Stats({ totals, periodLabel, filtered }: { totals: ArchiveTotals; periodLabel: string; filtered: boolean }) {
  const excluded = totals.cancelledCount + totals.duplicateCount;
  return (
    <div className="stats archive-stats">
      <div className="stat">
        <span className="figure-label">
          הכנסות · {periodLabel}
          {filtered ? " (לפי הסינון)" : ""}
        </span>
        <span className="figure">
          <bdi dir="ltr">{formatMoney(totals.incomeAgorot)}</bdi>
        </span>
        <span className="stat-note">{countedLabel(totals.countedCount)}</span>
      </div>
      <div className="stat">
        <span className="figure-label">לא נספרו בהכנסות</span>
        <span className="figure">{excluded}</span>
        <span className="stat-note">
          {excluded === 0 ? (
            "אין קבלות מבוטלות או כפולות"
          ) : (
            <>
              {totals.cancelledCount > 0 && (
                <>
                  {totals.cancelledCount === 1 ? "מבוטלת אחת" : `${totals.cancelledCount} מבוטלות`} (<bdi dir="ltr">{formatMoney(totals.cancelledAgorot)}</bdi>)
                </>
              )}
              {totals.cancelledCount > 0 && totals.duplicateCount > 0 && " · "}
              {totals.duplicateCount > 0 && (
                <>
                  {totals.duplicateCount === 1 ? "כפולה אחת" : `${totals.duplicateCount} כפולות`} (<bdi dir="ltr">{formatMoney(totals.duplicateAgorot)}</bdi>)
                </>
              )}
            </>
          )}
        </span>
      </div>
      <div className="stat">
        <span className="figure-label">קבלות ברשימה</span>
        <span className="figure">{totals.receiptCount}</span>
        <span className="stat-note">כולל מבוטלות</span>
      </div>
    </div>
  );
}

function countedLabel(n: number): string {
  if (n === 0) return "אין קבלות שנספרות";
  if (n === 1) return "מקבלה אחת";
  return `מ־${n} קבלות`;
}

function monthCountLabel(m: ArchiveTotals): string {
  if (m.receiptCount === 0) return "אין קבלות";
  const base = receiptCountLabel(m.receiptCount);
  const excluded = m.cancelledCount + m.duplicateCount;
  return excluded ? `${base} (${excluded} לא נספרו)` : base;
}

type UrlQuery = Record<keyof ArchiveQuery, string | null>;

/**
 * The URL's view of the archive, as text. Values are passed to the server as typed: a malformed one
 * (an edited URL) comes back as a 400 with a message, shown with a way back.
 */
function readQuery(params: URLSearchParams): UrlQuery {
  const get = (k: string) => params.get(k)?.trim() || null;
  return {
    year: get("year"),
    month: get("month"),
    q: get("q"),
    from: get("from"),
    to: get("to"),
    customerId: get("customer"),
    status: get("status"),
    method: get("method"),
  };
}
