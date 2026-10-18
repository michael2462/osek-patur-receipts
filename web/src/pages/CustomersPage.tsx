import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Customer, CustomerStatusFilter } from "../../../shared/api-types";
import { nameIncludes } from "../../../shared/customer-match";
import { formatMoney } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { PlusIcon } from "../components/icons";
import { NewCustomerDialog } from "../components/NewCustomerDialog";
import { receiptCountLabel } from "../components/ArchiveTable";

const FILTERS: { value: CustomerStatusFilter; label: string }[] = [
  { value: "active", label: "פעילים" },
  { value: "archived", label: "בארכיון" },
  { value: "all", label: "הכול" },
];

export function CustomersPage() {
  const navigate = useNavigate();
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CustomerStatusFilter>("active");
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    api
      .listCustomers("all")
      .then(setCustomers)
      .catch((e: ApiFailure) => setError(e.message));
  }, []);

  const visible = useMemo(
    () =>
      (customers ?? []).filter(
        (c) =>
          (filter === "all" || (filter === "archived") === (c.archivedAt !== null)) && nameIncludes(c.name, query),
      ),
    [customers, filter, query],
  );
  const archivedCount = customers?.filter((c) => c.archivedAt).length ?? 0;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>לקוחות</h1>
          {customers && customers.length > 0 && (
            <p>
              {countLabel(customers.length - archivedCount)}
              {archivedCount ? `, ${archivedCount} בארכיון` : ""}
            </p>
          )}
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
          <PlusIcon />
          לקוח חדש
        </button>
      </header>

      {error && <div className="notice notice-error">{error}</div>}

      {customers && customers.length > 0 && (
        <div className="toolbar">
          <input
            type="search"
            className="input toolbar-search"
            placeholder="חיפוש לפי שם"
            aria-label="חיפוש לפי שם"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="segmented" role="group" aria-label="סינון לפי מצב">
            {FILTERS.map((f) => (
              <button key={f.value} type="button" aria-pressed={filter === f.value} onClick={() => setFilter(f.value)}>
                {f.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {customers === null && !error && <div aria-busy="true" />}

      {customers?.length === 0 && (
        <div className="empty-state">
          <p>עדיין אין לקוחות.</p>
          <button type="button" className="btn" style={{ marginTop: "var(--s-16)" }} onClick={() => setCreating(true)}>
            הוספת הלקוח הראשון
          </button>
        </div>
      )}

      {customers && customers.length > 0 && visible.length === 0 && (
        <div className="empty-state">
          {query ? "לא נמצאו לקוחות בשם הזה." : filter === "archived" ? "אין לקוחות בארכיון." : "אין לקוחות פעילים."}
        </div>
      )}

      {visible.length > 0 && (
        <ul className="list card" aria-label="רשימת לקוחות">
          {visible.map((c) => (
            <li key={c.id}>
              <Link to={`/customers/${c.id}`} className="list-row">
                <div className="list-main">
                  <div className="list-title">
                    <bdi>{c.name}</bdi>
                    {c.archivedAt && <span className="badge">בארכיון</span>}
                  </div>
                  <div className="list-meta">
                    {c.phone && <bdi className="ltr-inline">{c.phone}</bdi>}
                    {c.email && <bdi className="ltr-inline">{c.email}</bdi>}
                    {c.hourlyRateAgorot !== null ? (
                      <span className="num">
                        <bdi dir="ltr">{formatMoney(c.hourlyRateAgorot)}</bdi> לשעה
                      </span>
                    ) : (
                      <span>ללא תעריף</span>
                    )}
                  </div>
                </div>
                {/* Receipt totals by the archive rule: only receipts that count in income are summed. */}
                <div className="list-end num customer-income">
                  {c.receiptCount > 0 ? (
                    <>
                      <bdi dir="ltr" className="customer-income-amount">
                        {formatMoney(c.incomeAgorot)}
                      </bdi>
                      <span className="muted">
                        {c.countedReceiptCount > 0 ? receiptCountLabel(c.countedReceiptCount) : "אף קבלה לא נספרה"}
                        {c.cancelledReceiptCount > 0 && ` · ${c.cancelledReceiptCount} מבוטלות`}
                      </span>
                    </>
                  ) : (
                    <span className="muted">אין קבלות</span>
                  )}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <NewCustomerDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(c) => navigate(`/customers/${c.id}`)}
        onUseExisting={(m) => navigate(`/customers/${m.id}`)}
      />
    </div>
  );
}

function countLabel(active: number): string {
  if (active === 0) return "אין לקוחות פעילים";
  if (active === 1) return "לקוח פעיל אחד";
  return `${active} לקוחות פעילים`;
}
