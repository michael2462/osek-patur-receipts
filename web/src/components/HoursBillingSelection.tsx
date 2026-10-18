import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { WorkEntry } from "../../../shared/api-types";
import { formatMoney } from "../../../shared/format";
import { formatHours, monthLabel } from "../../../shared/hours";

/**
 * Selecting work hours to bill. Nothing is issued here: the chosen entries are handed to the
 * New Receipt page by URL (`/receipts/new?customer=<id>&hours=<id,id,...>`), which prefills the
 * receipt and links the hours atomically when it is issued (I12: hours are billed at most once).
 */

const weekday = new Intl.DateTimeFormat("he-IL", { weekday: "short", timeZone: "UTC" });

/** An entry can be billed when it is not on an issued receipt and has a rate (so it has an amount). */
export function isBillable(e: WorkEntry): boolean {
  return e.billedReceiptId === null && e.hourlyRateAgorot !== null && e.amountAgorot !== null;
}

export function billableEntries(entries: WorkEntry[]): WorkEntry[] {
  return entries.filter(isBillable);
}

/**
 * The New Receipt URL for a selection, or null when the selection is not valid for one receipt:
 * every entry must belong to `customerId`, be unbilled and have a rate. Mixed customers are impossible
 * by construction (the page filters by one customer), but the contract is enforced here anyway.
 */
export function billingUrl(customerId: number, entries: WorkEntry[]): string | null {
  if (entries.length === 0) return null;
  if (!entries.every((e) => e.customerId === customerId && isBillable(e))) return null;
  const ids = [...entries]
    .sort((a, b) => (a.workDate < b.workDate ? -1 : a.workDate > b.workDate ? 1 : a.id - b.id))
    .map((e) => e.id);
  return `/receipts/new?customer=${customerId}&hours=${ids.join(",")}`;
}

/** Integer sums of the selected entries; amounts come from the server, never recomputed here. */
export function selectionTotals(entries: WorkEntry[]): { count: number; minutes: number; amountAgorot: number } {
  let minutes = 0;
  let amountAgorot = 0;
  for (const e of entries) {
    minutes += e.minutes;
    amountAgorot += e.amountAgorot ?? 0;
  }
  return { count: entries.length, minutes, amountAgorot };
}

interface Props {
  customerId: number;
  customerName: string;
  month: string;
  /** All of the customer's entries for the month (every billing status). */
  entries: WorkEntry[];
  onCancel: () => void;
  onEdit: (entry: WorkEntry) => void;
}

export function HoursBillingSelection({ customerId, customerName, month, entries, onCancel, onEdit }: Props) {
  const navigate = useNavigate();
  const eligible = billableEntries(entries);
  // null = "everything billable" (the default when the mode opens); a Set once the person has chosen.
  const [chosen, setChosen] = useState<Set<number> | null>(null);
  const selected = eligible.filter((e) => chosen === null || chosen.has(e.id));
  const totals = selectionTotals(selected);
  const allSelected = eligible.length > 0 && selected.length === eligible.length;
  const someSelected = selected.length > 0 && !allSelected;

  const allRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = someSelected;
  }, [someSelected]);

  const toggle = (id: number) => {
    setChosen((prev) => {
      const next = new Set(prev ?? eligible.map((e) => e.id));
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => setChosen(allSelected ? new Set() : null);

  const url = billingUrl(customerId, selected);
  const locked = entries.filter((e) => e.billedReceiptId !== null).length;
  const unrated = entries.filter((e) => e.billedReceiptId === null && !isBillable(e)).length;

  return (
    <>
      <section className="card hb-panel" aria-labelledby="hb-title">
        <div className="card-header hb-head">
          <div>
            <h2 id="hb-title">יצירת קבלה מהשעות</h2>
            <p>
              <bdi>{customerName}</bdi> · {monthLabel(month)}
            </p>
          </div>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            ביטול
          </button>
        </div>

        {entries.length === 0 ? (
          <div className="card-body">
            <div className="empty-state">
              אין רישומי שעות ל<bdi>{customerName}</bdi> ב{monthLabel(month)}.
            </div>
          </div>
        ) : (
          <>
            <div className="hb-toolbar">
              <label className="hb-check-label">
                <input
                  ref={allRef}
                  type="checkbox"
                  className="hb-check"
                  checked={allSelected}
                  disabled={eligible.length === 0}
                  onChange={toggleAll}
                />
                בחירת הכול
              </label>
              <span className="muted hb-count">
                {eligible.length === 0 ? (
                  "אין שעות לחיוב בחודש זה"
                ) : (
                  <>
                    <bdi>{selected.length}</bdi> מתוך <bdi>{eligible.length}</bdi> רישומים לחיוב
                  </>
                )}
              </span>
            </div>

            <ul className="list hb-list" aria-label="רישומי שעות לחיוב">
              {entries.map((e) => (
                <SelectableRow
                  key={e.id}
                  entry={e}
                  checked={isBillable(e) && (chosen === null || chosen.has(e.id))}
                  onToggle={() => toggle(e.id)}
                  onEdit={() => onEdit(e)}
                />
              ))}
            </ul>

            {(locked > 0 || unrated > 0) && (
              <div className="card-footer card-footer-note hb-notes">
                {locked > 0 && (
                  <span>
                    <bdi>{locked}</bdi> {locked === 1 ? "רישום כבר חויב" : "רישומים כבר חויבו"} ואינם ניתנים לבחירה.
                  </span>
                )}
                {unrated > 0 && (
                  <span>
                    <bdi>{unrated}</bdi> {unrated === 1 ? "רישום ללא תעריף" : "רישומים ללא תעריף"}. לחיצה על הרישום פותחת
                    עריכה להשלמת התעריף.
                  </span>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {eligible.length > 0 && (
        <div className="hb-summary" role="region" aria-label="סיכום הבחירה">
          <dl className="hb-summary-figures num">
            <div>
              <dt>נבחרו</dt>
              <dd>
                <bdi>{totals.count}</bdi> <span className="hb-unit">רישומים</span>
              </dd>
            </div>
            <div>
              <dt>שעות</dt>
              <dd>
                <bdi>{formatHours(totals.minutes)}</bdi>
              </dd>
            </div>
            <div>
              <dt>סכום לקבלה</dt>
              <dd>
                <bdi dir="ltr">{formatMoney(totals.amountAgorot)}</bdi>
              </dd>
            </div>
          </dl>
          <div className="hb-summary-actions">
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              ביטול
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={url === null}
              title={url === null ? "יש לבחור לפחות רישום אחד" : undefined}
              onClick={() => url && navigate(url)}
            >
              יצירת קבלה מהשעות
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function SelectableRow({
  entry: e,
  checked,
  onToggle,
  onEdit,
}: {
  entry: WorkEntry;
  checked: boolean;
  onToggle: () => void;
  onEdit: () => void;
}) {
  const locked = e.billedReceiptId !== null;
  const billable = isBillable(e);
  const [, m, d] = e.workDate.split("-");

  const date = (
    <span className="entry-date">
      <span className="entry-day num">
        {Number(d)}/{Number(m)}
      </span>
      <span className="entry-weekday">{weekday.format(new Date(`${e.workDate}T00:00:00Z`))}</span>
    </span>
  );
  const description = (
    <span className="list-main">
      <span className="list-title">{e.description ? <bdi>{e.description}</bdi> : <span className="muted">ללא תיאור</span>}</span>
      {!locked && !billable && <span className="hb-note">ללא תעריף: יש להשלים תעריף כדי לחייב</span>}
    </span>
  );
  const figures = (
    <span className="hb-figures num">
      <span className="hb-fig">
        <bdi>{formatHours(e.minutes)}</bdi> ש׳
      </span>
      {e.hourlyRateAgorot !== null && (
        <span className="hb-fig muted">
          <bdi dir="ltr">{formatMoney(e.hourlyRateAgorot)}</bdi> לשעה
        </span>
      )}
      {e.amountAgorot !== null && (
        <span className="hb-fig hb-amount">
          <bdi dir="ltr">{formatMoney(e.amountAgorot)}</bdi>
        </span>
      )}
      {locked && (
        <span className="badge badge-locked" title="כלול בקבלה שהופקה. ביטול הקבלה ישחרר את הרישום.">
          קבלה <bdi>{e.billedReceiptNumber}</bdi>
        </span>
      )}
    </span>
  );

  if (billable) {
    return (
      <li>
        <label className={`list-row hb-row is-selectable${checked ? " is-checked" : ""}`}>
          <input type="checkbox" className="hb-check" checked={checked} onChange={onToggle} aria-label={`בחירת הרישום מ-${Number(d)}/${Number(m)}`} />
          {date}
          {description}
          {figures}
        </label>
      </li>
    );
  }
  if (locked) {
    return (
      <li>
        <div className="list-row hb-row is-locked" aria-disabled="true">
          <span className="hb-check-slot" aria-hidden="true" />
          {date}
          {description}
          {figures}
        </div>
      </li>
    );
  }
  return (
    <li>
      <button type="button" className="list-row list-button hb-row is-unrated" onClick={onEdit} title="השלמת תעריף">
        <span className="hb-check-slot" aria-hidden="true" />
        {date}
        {description}
        {figures}
      </button>
    </li>
  );
}
