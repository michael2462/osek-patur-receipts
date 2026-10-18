import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Customer, WorkEntriesResponse } from "../../../shared/api-types";
import { formatDate, formatMoney } from "../../../shared/format";
import { formatHours } from "../../../shared/hours";
import { api } from "../api";
import { WorkEntryDialog } from "./WorkEntryDialog";

const RECENT = 5;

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
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            רישום שעות
          </button>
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
