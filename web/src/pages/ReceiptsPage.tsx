import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { ReceiptSummary } from "../../../shared/api-types";
import { formatDate, formatMoney } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { PlusIcon } from "../components/icons";

/** A plain list so every issued receipt is reachable. The full archive (year → month, search) is Step 6. */
export function ReceiptsPage() {
  const [receipts, setReceipts] = useState<ReceiptSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .listReceipts()
      .then(setReceipts)
      .catch((e: ApiFailure) => setError(e.message));
  }, []);

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>קבלות</h1>
          <p>כל הקבלות שהופקו, מהחדשה לישנה.</p>
        </div>
        <Link to="/receipts/new" className="btn btn-primary">
          <PlusIcon />
          קבלה חדשה
        </Link>
      </header>

      {error && <div className="notice notice-error">{error}</div>}

      {receipts && receipts.length === 0 && <div className="empty-state">עדיין לא הופקו קבלות.</div>}

      {receipts && receipts.length > 0 && (
        <ul className="list card" aria-label="קבלות">
          {receipts.map((r) => (
            <li key={r.id}>
              <Link to={`/receipts/${r.id}`} className="list-row">
                <div className="list-main">
                  <span className="list-title">
                    <bdi>{r.number}</bdi> · <bdi>{r.customerName}</bdi>
                    {r.status === "cancelled" && <span className="badge">מבוטלת</span>}
                  </span>
                  <span className="list-meta">
                    <span>
                      הופקה <bdi>{formatDate(r.issueDate)}</bdi>
                    </span>
                    <span>
                      שולמה <bdi>{formatDate(r.paymentDate)}</bdi>
                    </span>
                  </span>
                </div>
                <div className="list-end">
                  <bdi dir="ltr" className="num">
                    {formatMoney(r.amountAgorot)}
                  </bdi>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
