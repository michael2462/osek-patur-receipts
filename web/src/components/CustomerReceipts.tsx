import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Customer, ReceiptArchive } from "../../../shared/api-types";
import { formatDate, formatMoney } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { ArchiveTable, countedReceiptsLabel, receiptCountLabel } from "./ArchiveTable";
import "./ReceiptArchive.css";

const RECENT = 10;

/**
 * The customer page's receipt history: every receipt of the customer (cancelled ones included, with
 * their status), newest payment first, and totals by the archive rule (only receipts that count in
 * income are summed; cancelled and duplicate records are shown separately).
 */
export function CustomerReceipts({ customer }: { customer: Customer }) {
  const [data, setData] = useState<ReceiptArchive | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    api
      .receiptArchive({ year: "all", customerId: customer.id })
      .then((d) => (setData(d), setError(null)))
      .catch((e: ApiFailure) => setError(e.message));
  }, [customer.id, customer.receiptCount]);

  const archived = customer.archivedAt !== null;
  const t = data?.totals;
  const years = data?.years.filter((y) => y.receiptCount > 0) ?? [];
  const archiveLink = `/receipts?year=all&customer=${customer.id}`;

  return (
    <section className="card">
      <div className="card-header card-header-row">
        <div>
          <h2>קבלות</h2>
          {t && t.receiptCount > 0 && (
            <div className="customer-receipt-figures">
              <span>
                הכנסות: <strong><bdi dir="ltr">{formatMoney(t.incomeAgorot)}</bdi></strong>
              </span>
              <span>{countedReceiptsLabel(t.countedCount)}</span>
              {t.cancelledCount > 0 && <span>{t.cancelledCount === 1 ? "מבוטלת אחת (לא נספרת)" : `${t.cancelledCount} מבוטלות (לא נספרות)`}</span>}
              {t.duplicateCount > 0 && <span>{t.duplicateCount === 1 ? "כפולה אחת (לא נספרת)" : `${t.duplicateCount} כפולות (לא נספרות)`}</span>}
              {customer.lastPaymentDate && (
                <span>
                  תשלום אחרון: <bdi>{formatDate(customer.lastPaymentDate)}</bdi>
                </span>
              )}
            </div>
          )}
        </div>
        {!archived && (
          <Link to={`/receipts/new?customer=${customer.id}`} className="btn">
            קבלה חדשה
          </Link>
        )}
      </div>

      {error && (
        <div className="card-body">
          <div className="notice notice-error">{error}</div>
        </div>
      )}

      {data && data.receipts.length === 0 && (
        <div className="card-body">
          <div className="empty-state">עדיין אין קבלות ללקוח הזה.</div>
        </div>
      )}

      {data && data.receipts.length > 0 && (
        <>
          {years.length > 1 && (
            <div className="customer-years" aria-label="לפי שנה">
              {years.map((y) => (
                <Link key={y.year} to={`/receipts?year=${y.year}&customer=${customer.id}`}>
                  <bdi>{y.year}</bdi>: <bdi dir="ltr">{formatMoney(y.incomeAgorot)}</bdi>
                  <span className="muted"> ({receiptCountLabel(y.receiptCount)})</span>
                </Link>
              ))}
            </div>
          )}
          <ArchiveTable receipts={data.receipts.slice(0, RECENT)} showCustomer={false} label={`הקבלות של ${customer.name}`} />
          <div className="card-footer card-footer-note">
            <Link to={archiveLink}>
              {data.receipts.length > RECENT
                ? `לכל ${data.receipts.length} הקבלות של הלקוח בארכיון`
                : "הקבלות של הלקוח בארכיון"}
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
