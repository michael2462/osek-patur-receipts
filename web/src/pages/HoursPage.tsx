import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { BillingStatusFilter, Customer, HoursTotals, WorkEntriesResponse, WorkEntry } from "../../../shared/api-types";
import { formatMoney, todayInIsrael } from "../../../shared/format";
import { addMonths, formatHours, isMonth, monthLabel } from "../../../shared/hours";
import { api, ApiFailure } from "../api";
import { billableEntries, HoursBillingSelection, selectionTotals } from "../components/HoursBillingSelection";
import { PlusIcon } from "../components/icons";
import { WorkEntryDialog } from "../components/WorkEntryDialog";
import "./HoursPage.css";

const STATUS_OPTIONS: { value: BillingStatusFilter; label: string }[] = [
  { value: "all", label: "הכול" },
  { value: "unbilled", label: "לא חויבו" },
  { value: "billed", label: "חויבו" },
];

const weekday = new Intl.DateTimeFormat("he-IL", { weekday: "short", timeZone: "UTC" });

export function HoursPage() {
  const [params, setParams] = useSearchParams();
  const currentMonth = todayInIsrael().slice(0, 7);
  const monthParam = params.get("month") ?? "";
  const month = isMonth(monthParam) ? monthParam : currentMonth;
  const customerId = Number(params.get("customer")) || null;
  const status = (STATUS_OPTIONS.find((o) => o.value === params.get("status"))?.value ?? "all") as BillingStatusFilter;
  // Billing-selection mode (`bill=1`) only makes sense for one customer; a stray flag is ignored.
  const billing = params.get("bill") === "1" && customerId !== null;

  const [data, setData] = useState<WorkEntriesResponse | null>(null);
  // The selected customer's entries for the month in every billing status: drives the call to action
  // and the selection list, independently of the billing-status filter of the normal list.
  const [customerMonth, setCustomerMonth] = useState<WorkEntriesResponse | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ open: boolean; entry: WorkEntry | null }>({ open: false, entry: null });

  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  const load = useCallback(() => {
    api
      .listWorkEntries({ month, customerId: customerId ?? undefined, status })
      .then((d) => (setData(d), setError(null)))
      .catch((e: ApiFailure) => setError(e.message));
    if (customerId === null) {
      setCustomerMonth(null);
    } else {
      api
        .listWorkEntries({ month, customerId, status: "all" })
        .then(setCustomerMonth)
        .catch(() => setCustomerMonth(null));
    }
  }, [month, customerId, status]);

  useEffect(load, [load]);
  useEffect(() => {
    api.listCustomers("all").then(setCustomers).catch(() => setCustomers([]));
  }, []);

  const filterCustomer = customers.find((c) => c.id === customerId);
  const customerName = filterCustomer?.name ?? customerMonth?.entries[0]?.customerName ?? "";
  const customerArchived = filterCustomer ? filterCustomer.archivedAt !== null : customerMonth?.entries[0]?.customerArchived === true;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>שעות עבודה</h1>
          <p>כל רישום הוא יום או מפגש עבודה אחד.</p>
        </div>
        {!billing && (
          <button type="button" className="btn btn-primary" onClick={() => setDialog({ open: true, entry: null })}>
            <PlusIcon />
            רישום שעות
          </button>
        )}
      </header>

      <div className="month-nav" role="group" aria-label="בחירת חודש">
        <button
          type="button"
          className="btn btn-icon"
          aria-label="החודש הקודם"
          onClick={() => update({ month: addMonths(month, -1) })}
        >
          →
        </button>
        <h2 className="month-label">{monthLabel(month)}</h2>
        <button
          type="button"
          className="btn btn-icon"
          aria-label="החודש הבא"
          disabled={month >= currentMonth}
          onClick={() => update({ month: addMonths(month, 1) })}
        >
          ←
        </button>
        {month !== currentMonth && (
          <button type="button" className="btn btn-ghost" onClick={() => update({ month: null })}>
            לחודש הנוכחי
          </button>
        )}
      </div>

      {!billing && (
        <div className="toolbar">
          <select
            className="input toolbar-select"
            aria-label="סינון לפי לקוח"
            value={customerId ?? ""}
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
          <div className="segmented" role="group" aria-label="סינון לפי חיוב">
            {STATUS_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                aria-pressed={status === o.value}
                onClick={() => update({ status: o.value === "all" ? null : o.value })}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {error && <div className="notice notice-error">{error}</div>}
      {!data && !error && <div aria-busy="true" />}

      {billing && customerId !== null && (
        <>
          {!customerMonth && !error && <div aria-busy="true" />}
          {customerMonth && customerArchived && (
            <div className="notice notice-warning">
              <span>
                <bdi>{customerName}</bdi> בארכיון. אפשר להפיק קבלה רק ללקוח פעיל.
              </span>
              <button type="button" className="btn btn-ghost" onClick={() => update({ bill: null })}>
                חזרה לרשימה
              </button>
            </div>
          )}
          {customerMonth && !customerArchived && (
            <HoursBillingSelection
              key={`${customerId}:${month}`}
              customerId={customerId}
              customerName={customerName}
              month={month}
              entries={customerMonth.entries}
              onCancel={() => update({ bill: null })}
              onEdit={(entry) => setDialog({ open: true, entry })}
            />
          )}
        </>
      )}

      {!billing && data && (
        <>
          <Summary totals={data.totals} label={filterCustomer ? filterCustomer.name : null} />

          {customerId !== null && (
            <BillingCta
              entries={customerMonth?.entries ?? null}
              archived={customerArchived}
              onStart={() => update({ bill: "1" })}
            />
          )}

          {data.entries.length === 0 ? (
            <div className="empty-state">
              {status === "all" && !customerId ? (
                <>
                  <p>אין רישומי שעות ב{monthLabel(month)}.</p>
                  <button
                    type="button"
                    className="btn"
                    style={{ marginTop: "var(--s-16)" }}
                    onClick={() => setDialog({ open: true, entry: null })}
                  >
                    רישום שעות
                  </button>
                </>
              ) : (
                "אין רישומים שמתאימים לסינון."
              )}
            </div>
          ) : (
            <ul className="list card" aria-label="רישומי שעות">
              {data.entries.map((e) => (
                <EntryRow key={e.id} entry={e} showCustomer={!customerId} onEdit={() => setDialog({ open: true, entry: e })} />
              ))}
            </ul>
          )}

          {data.byCustomer.length > 0 && (
            <section className="card">
              <div className="card-header">
                <h2>סיכום לפי לקוח</h2>
                <p>
                  {monthLabel(month)}
                  {status === "unbilled" ? " · לא חויבו" : status === "billed" ? " · חויבו" : ""}
                </p>
              </div>
              <ul className="list" aria-label="סיכום לפי לקוח">
                {data.byCustomer.map((c) => (
                  <li key={c.customerId}>
                    <button
                      type="button"
                      className="list-row list-button"
                      aria-pressed={customerId === c.customerId}
                      onClick={() => update({ customer: customerId === c.customerId ? null : String(c.customerId) })}
                    >
                      <span className="list-title">
                        <bdi>{c.customerName}</bdi>
                        {c.archived && <span className="badge">בארכיון</span>}
                      </span>
                      <span className="list-end num">
                        <bdi>{formatHours(c.minutes)}</bdi> ש׳
                        {c.amountAgorot > 0 && (
                          <>
                            {" · "}
                            <bdi dir="ltr">{formatMoney(c.amountAgorot)}</bdi>
                          </>
                        )}
                        {c.unratedMinutes > 0 && c.amountAgorot > 0 && <span className="muted"> *</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {data.byCustomer.some((c) => c.unratedMinutes > 0 && c.amountAgorot > 0) && (
                <div className="card-footer card-footer-note">* חלק מהשעות ללא תעריף ואינן כלולות בסכום.</div>
              )}
            </section>
          )}
        </>
      )}

      <WorkEntryDialog
        open={dialog.open}
        entry={dialog.entry}
        defaultCustomerId={customerId}
        onClose={() => setDialog({ open: false, entry: null })}
        onChanged={load}
      />
    </div>
  );
}

/**
 * The way into billing-selection mode, shown while one customer is filtered. Disabled, with the reason,
 * when the month has nothing that can go on a receipt.
 */
function BillingCta({ entries, archived, onStart }: { entries: WorkEntry[] | null; archived: boolean; onStart: () => void }) {
  const eligible = entries ? billableEntries(entries) : [];
  const unratedUnbilled = entries ? entries.filter((e) => e.billedReceiptId === null && e.amountAgorot === null).length : 0;
  const totals = selectionTotals(eligible);

  let reason: string | null = null;
  if (archived) reason = "אפשר להפיק קבלה רק ללקוח פעיל.";
  else if (!entries) reason = null;
  else if (entries.length === 0) reason = "אין רישומי שעות בחודש זה.";
  else if (eligible.length === 0 && unratedUnbilled > 0) reason = "השעות שלא חויבו הן ללא תעריף. יש להשלים תעריף כדי לחייב.";
  else if (eligible.length === 0) reason = "כל השעות בחודש זה כבר חויבו.";

  const ready = entries !== null && eligible.length > 0 && !archived;

  return (
    <div className="hb-cta">
      <div className="hb-cta-text">
        {ready ? (
          <>
            <span className="hb-cta-title num">
              <bdi>{totals.count}</bdi> {totals.count === 1 ? "רישום שלא חויב" : "רישומים שלא חויבו"}
            </span>
            <span className="hb-cta-line num">
              <bdi>{formatHours(totals.minutes)}</bdi> ש׳ · <bdi dir="ltr">{formatMoney(totals.amountAgorot)}</bdi>
              {unratedUnbilled > 0 && (
                <span className="muted">
                  {" "}
                  · ועוד <bdi>{unratedUnbilled}</bdi> ללא תעריף
                </span>
              )}
            </span>
          </>
        ) : (
          <>
            <span className="hb-cta-title">{archived ? "הלקוח בארכיון" : entries ? "אין שעות לחיוב" : "שעות לחיוב"}</span>
            <span className="hb-cta-reason" id="hb-cta-reason">
              {reason ?? "טוען…"}
            </span>
          </>
        )}
      </div>
      <button
        type="button"
        className="btn btn-primary"
        disabled={!ready}
        aria-describedby={ready ? undefined : "hb-cta-reason"}
        title={ready ? undefined : (reason ?? undefined)}
        onClick={onStart}
      >
        יצירת קבלה מהשעות
      </button>
    </div>
  );
}

function Summary({ totals, label }: { totals: HoursTotals; label: string | null }) {
  return (
    <section className="stats" aria-label="סיכום">
      <div className="stat">
        <div className="figure-label">{label ? <bdi>{label}</bdi> : "סה״כ שעות"}</div>
        <div className="figure num">
          <bdi>{formatHours(totals.minutes)}</bdi>
          <span className="figure-unit"> שעות</span>
        </div>
      </div>
      <div className="stat">
        <div className="figure-label">שווי לפי תעריף</div>
        <div className="figure num">
          <bdi dir="ltr">{formatMoney(totals.amountAgorot)}</bdi>
        </div>
        {totals.unratedMinutes > 0 && (
          <div className="field-hint">לא כולל {formatHours(totals.unratedMinutes)} ש׳ ללא תעריף</div>
        )}
      </div>
      <div className="stat">
        <div className="figure-label">רישומים</div>
        <div className="figure num">{totals.entryCount}</div>
      </div>
    </section>
  );
}

function EntryRow({ entry: e, showCustomer, onEdit }: { entry: WorkEntry; showCustomer: boolean; onEdit: () => void }) {
  const locked = e.billedReceiptId !== null;
  const [, m, d] = e.workDate.split("-");
  const content = (
    <>
      <span className="entry-date">
        <span className="entry-day num">
          {Number(d)}/{Number(m)}
        </span>
        <span className="entry-weekday">{weekday.format(new Date(`${e.workDate}T00:00:00Z`))}</span>
      </span>
      <span className="list-main">
        {showCustomer && (
          <span className="list-title">
            <bdi>{e.customerName}</bdi>
            {e.customerArchived && <span className="badge">בארכיון</span>}
          </span>
        )}
        <span className={showCustomer ? "list-meta" : "list-title"}>
          {e.description ? <bdi>{e.description}</bdi> : <span className="muted">ללא תיאור</span>}
        </span>
      </span>
      <span className="list-end entry-figures num">
        <span>
          <bdi>{formatHours(e.minutes)}</bdi> ש׳
        </span>
        <span className="muted">
          {e.amountAgorot !== null ? <bdi dir="ltr">{formatMoney(e.amountAgorot)}</bdi> : "ללא תעריף"}
        </span>
        {locked && (
          <span className="badge badge-locked" title="כלול בקבלה שהופקה. ביטול הקבלה ישחרר את הרישום.">
            קבלה <bdi>{e.billedReceiptNumber}</bdi>
          </span>
        )}
      </span>
    </>
  );

  return (
    <li>
      {locked ? (
        <div className="list-row entry-row is-locked">{content}</div>
      ) : (
        <button type="button" className="list-row list-button entry-row" onClick={onEdit} title="עריכה">
          {content}
        </button>
      )}
    </li>
  );
}
