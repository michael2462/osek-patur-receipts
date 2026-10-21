import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ArchiveMonth, ArchiveReceipt, ArchiveTotals, Dashboard, DashboardCustomerHours } from "../../../shared/api-types";
import { formatDate, formatMoney } from "../../../shared/format";
import { formatHours, monthLabel } from "../../../shared/hours";
import { api, ApiFailure } from "../api";
import { ClockIcon, PlusIcon, ReceiptIcon } from "../components/icons";
import { StatusBadge, countedReceiptsLabel, receiptCountLabel } from "../components/ArchiveTable";
import { useSettings } from "../settings-context";
import "./DashboardPage.css";

const longDate = new Intl.DateTimeFormat("he-IL", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const monthName = new Intl.DateTimeFormat("he-IL", { month: "long", timeZone: "UTC" });
const shortMonthName = new Intl.DateTimeFormat("he-IL", { month: "short", timeZone: "UTC" });
const wholeShekels = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

const monthOf = (m: number) => new Date(Date.UTC(2000, m - 1, 1));
const shekels = (agorot: number) => wholeShekels.format(agorot / 100);

/**
 * The dashboard (Step 9): three questions, in order. How much money came in (the archive's own
 * totals by payment date, D2/D4), how many hours were worked and what they are worth (a calculated
 * value, not income), and what needs attention (hours not yet on a receipt, the latest receipts).
 * It only reads; every action is a link to the page that does the work.
 */
export function DashboardPage() {
  const [params, setParams] = useSearchParams();
  const year = params.get("year");
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .dashboard(year)
      .then((d) => live && (setData(d), setError(null)))
      .catch((e: ApiFailure) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [year]);

  const selectYear = (y: number, current: number) => setParams(y === current ? {} : { year: String(y) }, { replace: true });
  const empty = data !== null && data.coverage.receiptCount === 0 && data.hours.unbilled.entryCount === 0;

  return (
    <div className="page dash">
      <header className="page-header dash-header">
        <div>
          <h1>לוח בקרה</h1>
          {data && <p>{longDate.format(new Date(`${data.today}T00:00:00Z`))}</p>}
        </div>
        <QuickActions />
      </header>

      {error && <div className="notice notice-error">{error}</div>}
      {!data && !error && <div aria-busy="true" />}

      {data && empty && <Welcome />}
      {data && !empty && (
        <>
          <IncomeSection data={data} onYear={(y) => selectYear(y, Number(data.month.slice(0, 4)))} />
          <HoursSection data={data} />
          <RecentSection receipts={data.recent} />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Header and empty state
// ---------------------------------------------------------------------------------------------

function QuickActions() {
  return (
    <nav className="dash-actions" aria-label="פעולות מהירות">
      <Link to="/receipts/new" className="btn btn-primary">
        <PlusIcon />
        יצירת קבלה
      </Link>
      <Link to="/hours" className="btn">
        <ClockIcon />
        רישום שעות
      </Link>
      <Link to="/receipts" className="btn">
        <ReceiptIcon />
        צפייה בקבלות
      </Link>
    </nav>
  );
}

function Welcome() {
  const { settings } = useSettings();
  const setupNeeded = settings !== null && settings.missing.length > 0;
  return (
    <div className="card dash-welcome">
      <div className="card-body">
        <h2>עדיין אין נתונים</h2>
        <p>
          לוח הבקרה מראה כמה כסף התקבל, כמה שעות נעבדו ומה מחכה לטיפול. הוא יתמלא ברגע שתופק הקבלה הראשונה או
          שיירשמו שעות עבודה.
        </p>
        <ul className="dash-welcome-list">
          {setupNeeded && (
            <li>
              <Link to="/settings">השלמת פרטי העסק</Link> (שם, מספר עוסק, אימייל), שמודפסים בכל קבלה. בלעדיהם אי אפשר להפיק קבלות.
            </li>
          )}
          <li>
            <Link to="/customers">הוספת לקוחות</Link> עם תעריף שעתי, כדי שהשווי של השעות יחושב אוטומטית.
          </li>
          <li>
            <Link to="/receipts/new">יצירת קבלה</Link> על תשלום שהתקבל.
          </li>
          <li>
            <Link to="/hours">רישום שעות</Link> שנעבדו, כדי לעקוב אחרי מה שעוד לא נכלל בקבלה.
          </li>
          <li>
            <Link to="/receipts/import">רישום קבלות קודמות</Link> שהופקו במערכת אחרת, כדי שהארכיון והסיכומים יכללו אותן.
          </li>
        </ul>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Income (the archive's totals)
// ---------------------------------------------------------------------------------------------

/** "3 קבלות נספרו · קבלה אחת מבוטלת": what the figure is made of, and what it leaves out. */
function totalsNote(t: ArchiveTotals, emptyText: string): string {
  if (t.receiptCount === 0) return emptyText;
  const parts = [countedReceiptsLabel(t.countedCount)];
  if (t.cancelledCount > 0) parts.push(t.cancelledCount === 1 ? "קבלה אחת מבוטלת" : `${t.cancelledCount} מבוטלות`);
  if (t.duplicateCount > 0) parts.push(t.duplicateCount === 1 ? "כפילות אפשרית אחת" : `${t.duplicateCount} כפילויות אפשריות`);
  return parts.join(" · ");
}

function coverageText({ receiptCount, importedCount, firstPaymentDate }: Dashboard["coverage"]): string {
  if (receiptCount === 0 || firstPaymentDate === null) return "עדיין לא נרשמו קבלות בארכיון.";
  const base = `הסכומים מבוססים על ${receiptCountLabel(receiptCount)} שבארכיון האפליקציה, מתאריך ${formatDate(firstPaymentDate)} ואילך`;
  if (importedCount > 0) return `${base}, מהן ${importedCount === 1 ? "אחת שיובאה" : `${importedCount} שיובאו`} ממערכות קודמות.`;
  return `${base}. קבלות שהופקו במערכות קודמות ולא יובאו אינן נכללות.`;
}

function IncomeSection({ data, onYear }: { data: Dashboard; onYear: (year: number) => void }) {
  const { income, chart, month, coverage } = data;
  const currentYear = Number(month.slice(0, 4));
  const currentMonth = Number(month.slice(5, 7));
  const issued = income.issuedThisMonth;
  const years = chart.years.includes(chart.year) ? chart.years : [...chart.years, chart.year].sort((a, b) => b - a);

  return (
    <section className="dash-section" aria-labelledby="dash-income-title">
      <div className="dash-section-head">
        <h2 id="dash-income-title">הכנסות שנרשמו</h2>
        <p>לפי תאריך התשלום, כמו בארכיון הקבלות. קבלות מבוטלות וכפילויות אפשריות אינן נספרות.</p>
      </div>

      <div className="dash-stats">
        <Stat
          label="הכנסות החודש"
          context={monthLabel(month)}
          value={formatMoney(income.month.incomeAgorot)}
          note={totalsNote(income.month, `לא נרשמו תשלומים ב${monthName.format(monthOf(currentMonth))}`)}
          muted={income.month.countedCount === 0}
        />
        <Stat
          label="הכנסות השנה"
          context={String(currentYear)}
          value={formatMoney(income.year.incomeAgorot)}
          note={totalsNote(income.year, `לא נרשמו תשלומים ב־${currentYear}`)}
          muted={income.year.countedCount === 0}
        />
        <Stat
          label="קבלות שהופקו החודש"
          context="לפי תאריך ההפקה"
          value={String(issued.count)}
          unit={issued.count === 1 ? "קבלה" : "קבלות"}
          note={
            issued.count === 0
              ? "עדיין לא הופקו קבלות החודש"
              : issued.cancelledCount === 0
                ? "כולל קבלות שהתשלום עליהן התקבל בחודש אחר"
                : `מהן ${issued.cancelledCount === 1 ? "אחת בוטלה" : `${issued.cancelledCount} בוטלו`}`
          }
          muted={issued.count === 0}
        />
      </div>

      <div className="card">
        <div className="card-header dash-chart-head">
          <div>
            <h2>הכנסות לפי חודש</h2>
            <p>
              <bdi className="num">{chart.year}</bdi>: <bdi className="num">{formatMoney(chart.total.incomeAgorot)}</bdi> ·{" "}
              {countedReceiptsLabel(chart.total.countedCount)}
            </p>
          </div>
          {years.length > 1 && (
            <div className="segmented dash-years" role="group" aria-label="שנה">
              {years.map((y) => (
                <button key={y} type="button" aria-pressed={y === chart.year} onClick={() => onYear(y)}>
                  {y}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="card-body dash-chart-body">
          {chart.total.countedCount === 0 ? (
            <div className="dash-chart-empty">
              אין הכנסות רשומות ב־<bdi className="num">{chart.year}</bdi>.
            </div>
          ) : (
            <BarChart months={chart.months} year={chart.year} currentYear={currentYear} currentMonth={currentMonth} />
          )}
        </div>
      </div>

      <p className="dash-footnote">{coverageText(coverage)}</p>
    </section>
  );
}

/** A round upper bound for the axis: 1, 2, 2.5 or 5 × a power of ten, in shekels. */
function axisMax(maxAgorot: number): number {
  const v = maxAgorot / 100;
  if (v <= 0) return 100;
  const pow = 10 ** Math.floor(Math.log10(v));
  const f = v / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
}

/**
 * Twelve bars by payment month. Plain HTML, so the text keeps its real size on every width and the
 * row runs right-to-left (January at the right) by the document direction alone.
 */
function BarChart({ months, year, currentYear, currentMonth }: { months: ArchiveMonth[]; year: number; currentYear: number; currentMonth: number }) {
  const top = axisMax(Math.max(...months.map((m) => m.incomeAgorot)));
  const summary = months
    .filter((m) => m.incomeAgorot > 0)
    .map((m) => `${monthName.format(monthOf(m.month))}: ${formatMoney(m.incomeAgorot)}`)
    .join(", ");

  return (
    <div className="dash-chart" role="img" aria-label={`הכנסות לפי חודש תשלום ב־${year}. ${summary}`}>
      <div className="dash-chart-plot">
        {[0, 0.5, 1].map((f) => (
          <div key={f} className="dash-gridline" style={{ bottom: `${f * 100}%` }}>
            <span className="num">{wholeShekels.format(top * f)}</span>
          </div>
        ))}
        <div className="dash-bars">
          {months.map((m) => {
            const isCurrent = year === currentYear && m.month === currentMonth;
            const isFuture = year > currentYear || (year === currentYear && m.month > currentMonth);
            const height = (m.incomeAgorot / 100 / top) * 100;
            const title = `${monthName.format(monthOf(m.month))} ${year}: ${formatMoney(m.incomeAgorot)} · ${countedReceiptsLabel(m.countedCount)}`;
            return (
              <div
                key={m.month}
                className={`dash-bar-col${isCurrent ? " is-current" : ""}${isFuture ? " is-future" : ""}${m.incomeAgorot === 0 ? " is-empty" : ""}`}
                title={title}
              >
                {m.incomeAgorot > 0 && <span className="dash-bar-value num">{shekels(m.incomeAgorot)}</span>}
                <div className="dash-bar" style={{ height: `${Math.max(height, 0)}%` }} />
              </div>
            );
          })}
        </div>
      </div>
      <div className="dash-chart-axis" aria-hidden="true">
        {months.map((m) => (
          <span key={m.month} className={year === currentYear && m.month === currentMonth ? "is-current" : undefined}>
            <span className="dash-axis-name">{shortMonthName.format(monthOf(m.month))}</span>
            <span className="dash-axis-number num">{m.month}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Hours (recorded time and its calculated value)
// ---------------------------------------------------------------------------------------------

function entriesLabel(n: number): string {
  if (n === 0) return "אין רישומים";
  if (n === 1) return "רישום אחד";
  return `${n} רישומים`;
}

function unratedNote(minutes: number): string | null {
  return minutes > 0 ? `לא כולל ${formatHours(minutes)} שעות ללא תעריף` : null;
}

function monthsLabel(months: string[]): string {
  if (months.length === 0) return "";
  if (months.length === 1) return monthLabel(months[0]!);
  return `${monthLabel(months[months.length - 1]!)} עד ${monthLabel(months[0]!)}`;
}

function HoursSection({ data }: { data: Dashboard }) {
  const { hours, month } = data;
  const anyEntries = hours.month.entryCount > 0 || hours.unbilled.entryCount > 0 || data.coverage.receiptCount > 0;

  return (
    <section className="dash-section" aria-labelledby="dash-hours-title">
      <div className="dash-section-head">
        <h2 id="dash-hours-title">שעות עבודה</h2>
        <p>שעות שנרשמו ושוויין המחושב לפי התעריף. שווי השעות אינו הכנסה: הכנסה נרשמת רק כשמופקת קבלה.</p>
      </div>

      <div className="dash-stats">
        <Stat
          label="שעות החודש"
          context={monthLabel(month)}
          value={formatHours(hours.month.minutes)}
          unit="שעות"
          note={hours.month.entryCount === 0 ? `לא נרשמו שעות ב${monthName.format(monthOf(Number(month.slice(5, 7))))}` : entriesLabel(hours.month.entryCount)}
          muted={hours.month.entryCount === 0}
        />
        <Stat
          label="שווי מחושב של שעות החודש"
          context="לפי התעריף של כל רישום"
          value={formatMoney(hours.month.amountAgorot)}
          note={unratedNote(hours.month.unratedMinutes) ?? "ערך מחושב, לא הכנסה שנרשמה"}
          muted={hours.month.amountAgorot === 0}
        />
        <Stat
          label="שעות שטרם נכללו בקבלה"
          context="מכל החודשים"
          value={formatHours(hours.unbilled.minutes)}
          unit="שעות"
          note={
            hours.unbilled.entryCount === 0
              ? "כל השעות שנרשמו נכללו בקבלות"
              : [`שווי מחושב ${formatMoney(hours.unbilled.amountAgorot)}`, unratedNote(hours.unbilled.unratedMinutes)].filter(Boolean).join(" · ")
          }
          muted={hours.unbilled.entryCount === 0}
        />
      </div>

      <div className="card">
        <div className="card-header dash-list-head">
          <div>
            <h2>שעות שטרם נכללו בקבלה, לפי לקוח</h2>
            <p>
              רישומי שעות שעדיין לא צורפו לקבלה. זה לא חוב ולא תשלום שלא התקבל: קבלה מופקת כשמתקבל תשלום, ואז השעות
              מסומנות כנכללות בה.
            </p>
          </div>
          <Link to="/hours?status=unbilled" className="dash-more">
            לכל השעות
          </Link>
        </div>
        {hours.unbilledByCustomer.length === 0 ? (
          <div className="dash-empty">{anyEntries ? "כל השעות שנרשמו נכללו בקבלות." : "עדיין לא נרשמו שעות."}</div>
        ) : (
          <ul className="list">
            {hours.unbilledByCustomer.map((c) => (
              <li key={c.customerId}>
                <CustomerHoursRow customer={c} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function CustomerHoursRow({ customer: c }: { customer: DashboardCustomerHours }) {
  return (
    <div className="dash-row">
      <div className="dash-row-main">
        <div className="dash-row-title">
          <bdi>{c.customerName}</bdi>
          {c.archived && <span className="badge">בארכיון</span>}
        </div>
        <div className="dash-row-sub">
          {entriesLabel(c.entryCount)} · {monthsLabel(c.months)}
        </div>
      </div>
      <div className="dash-row-figures">
        <span className="dash-row-hours num">{formatHours(c.minutes)} שעות</span>
        <span className="dash-row-amount num">{formatMoney(c.amountAgorot)}</span>
        {c.unratedMinutes > 0 && <span className="dash-row-note num">{formatHours(c.unratedMinutes)} ללא תעריף</span>}
      </div>
      <div className="dash-row-action">
        {c.billableMonth ? (
          <Link to={`/hours?customer=${c.customerId}&month=${c.billableMonth}&bill=1`} className="btn dash-row-btn">
            יצירת קבלה מהשעות
          </Link>
        ) : (
          <span className="dash-row-note">{c.archived ? "לקוח בארכיון" : "אין תעריף לשעות"}</span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Recent receipts
// ---------------------------------------------------------------------------------------------

function RecentSection({ receipts }: { receipts: ArchiveReceipt[] }) {
  return (
    <section className="dash-section" aria-labelledby="dash-recent-title">
      <div className="card">
        <div className="card-header dash-list-head">
          <div>
            <h2 id="dash-recent-title">קבלות אחרונות</h2>
            <p>חמש הקבלות שהופקו לאחרונה. התאריך הוא תאריך התשלום.</p>
          </div>
          <Link to="/receipts" className="dash-more">
            לכל הקבלות
          </Link>
        </div>
        {receipts.length === 0 ? (
          <div className="dash-empty">עדיין לא הופקו קבלות.</div>
        ) : (
          <ul className="list dash-receipts">
            {receipts.map((r) => (
              <li key={r.id}>
                <Link to={`/receipts/${r.id}`} className="dash-receipt">
                  <span className="dash-receipt-number num">{r.number}</span>
                  <bdi className="dash-receipt-customer">{r.customerName}</bdi>
                  <span className="dash-receipt-date num">{formatDate(r.paymentDate)}</span>
                  <span className="dash-receipt-amount num">{formatMoney(r.amountAgorot)}</span>
                  <span className="dash-receipt-status">
                    <StatusBadge receipt={r} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// A figure
// ---------------------------------------------------------------------------------------------

function Stat({
  label,
  context,
  value,
  unit,
  note,
  muted = false,
}: {
  label: string;
  context?: string;
  value: string;
  unit?: string;
  note?: string | null;
  muted?: boolean;
}) {
  return (
    <div className="dash-stat">
      <div className="dash-stat-label">
        <span>{label}</span>
        {context && <span className="dash-stat-context">{context}</span>}
      </div>
      <div className={`dash-stat-value num${muted ? " is-muted" : ""}`}>
        <bdi>{value}</bdi>
        {unit && <span className="dash-stat-unit">{unit}</span>}
      </div>
      {note && <div className="dash-stat-note">{note}</div>}
    </div>
  );
}
