import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Customer, WorkEntriesResponse } from "../../../shared/api-types";
import { formatDate, formatMoney, todayInIsrael } from "../../../shared/format";
import { formatHours } from "../../../shared/hours";
import { api } from "../api";
import { billableEntries } from "./HoursBillingSelection";
import { WorkEntryDialog } from "./WorkEntryDialog";
import "../pages/HoursPage.css";

const RECENT = 5;

/**
 * Where "create a receipt from hours" opens: the Hours page in selection mode (`bill=1`) for the month
 * of the customer's latest billable entry, so hours from last month are not hidden behind the month nav.
 */
function billingLink(customerId: number, billable: { workDate: string }[]): string {
  let latest = "";
  for (const e of billable) if (e.workDate > latest) latest = e.workDate;
  const month = latest.slice(0, 7);
  const monthParam = month && month !== todayInIsrael().slice(0, 7) ? `&month=${month}` : "";
  return `/hours?customer=${customerId}&bill=1${monthParam}`;
}

/** The customer page's hours card: unbilled total, the latest entries, and a quick "log hours". */
export function CustomerHours({ customer, onChanged }: { customer: Customer; onChanged: () => void }) {
  const [all, setAll] = useState<WorkEntriesResponse | null>(null);
  const [unbilled, setUnbilled] = useState<WorkEntriesResponse | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    api.listWorkEntries({ customerId: customer.id }).then(setAll).catch(() => setAll(null));
    api.listWorkEntries({ customerId: customer.id, status: "unbilled" }).then(setUnbilled).catch(() => setUnbilled(null));
  }, [customer.id]);
  useEffect(load, [load]);

  const archived = customer.archivedAt !== null;
  const billable = unbilled ? billableEntries(unbilled.entries) : [];

  return (
    <section className="card">
      <div className="card-header card-header-row">
        <div>
          <h2>שעות עבודה</h2>
          {unbilled && unbilled.totals.entryCount > 0 && (
            <p>
              לא חויבו: <bdi>{formatHours(unbilled.totals.minutes)}</bdi> ש׳
              {unbilled.totals.amountAgorot > 0 && (
                <>
                  {" · "}
                  <bdi dir="ltr">{formatMoney(unbilled.totals.amountAgorot)}</bdi>
                </>
              )}
            </p>
          )}
        </div>
        {!archived && (
          <div className="hb-actions">
            <button type="button" className="btn" onClick={() => setAdding(true)}>
              רישום שעות
            </button>
            {billable.length > 0 && (
              <Link className="btn btn-primary" to={billingLink(customer.id, billable)}>
                יצירת קבלה מהשעות
              </Link>
            )}
          </div>
        )}
      </div>

      {all && all.entries.length === 0 ? (
        <div className="card-body">
          <div className="empty-state">עדיין אין שעות רשומות ללקוח הזה.</div>
        </div>
      ) : (
        all && (
          <>
            <ul className="list" aria-label="רישומים אחרונים">
              {all.entries.slice(0, RECENT).map((e) => (
                <li key={e.id} className="list-row compact-row">
                  <span className="num">
                    <bdi>{formatDate(e.workDate)}</bdi>
                  </span>
                  <span className="list-main muted">{e.description ? <bdi>{e.description}</bdi> : null}</span>
                  <span className="list-end num">
                    <bdi>{formatHours(e.minutes)}</bdi> ש׳
                    {e.billedReceiptNumber !== null && (
                      <span className="badge badge-locked">
                        קבלה <bdi>{e.billedReceiptNumber}</bdi>
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            <div className="card-footer card-footer-note">
              <Link to={`/hours?customer=${customer.id}`}>לכל השעות של הלקוח ({all.totals.entryCount})</Link>
            </div>
          </>
        )
      )}

      <WorkEntryDialog
        open={adding}
        defaultCustomerId={customer.id}
        onClose={() => setAdding(false)}
        onChanged={() => (load(), onChanged())}
      />
    </section>
  );
}
