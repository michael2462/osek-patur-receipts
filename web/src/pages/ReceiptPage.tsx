import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { Receipt } from "../../../shared/api-types";
import { formatDate, formatDateTime, formatMoney } from "../../../shared/format";
import { PAYMENT_METHOD_DEFS, paymentDetailSegments } from "../../../shared/payment-methods";
import { api, ApiFailure, receiptPdfUrl } from "../api";


export function ReceiptPage() {
  const { id } = useParams();
  const location = useLocation();
  const state = location.state as { issued?: boolean; replayed?: boolean } | null;
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setReceipt(null);
    api
      .getReceipt(Number(id))
      .then(setReceipt)
      .catch((e: ApiFailure) => setError(e.message));
  }, [id]);

  if (error) {
    return (
      <div className="page">
        <Breadcrumb />
        <div className="notice notice-error">{error}</div>
      </div>
    );
  }
  if (!receipt) return <div className="page" aria-busy="true" />;

  const details = paymentDetailSegments(receipt.paymentMethod, {
    bank_code: receipt.bankCode,
    branch: receipt.branch,
    account_number: receipt.accountNumber,
    payment_reference: receipt.paymentReference,
  })
    .map((s) => (s.label ? `${s.label} ${s.value}` : s.value))
    .join(" / ");

  return (
    <div className="page">
      <Breadcrumb />
      <header className="page-header">
        <div>
          <h1 className="title-row">
            קבלה <bdi>{receipt.number}</bdi>
            <span className={receipt.status === "issued" ? "badge badge-ok" : "badge"}>
              {receipt.status === "issued" ? "הופקה" : "מבוטלת"}
            </span>
          </h1>
          <p>
            <bdi>{receipt.customerName}</bdi> · <bdi dir="ltr">{formatMoney(receipt.amountAgorot)}</bdi>
          </p>
        </div>
        <div className="actions">
          <a className="btn" href={receiptPdfUrl(receipt.id)} target="_blank" rel="noopener">
            פתיחת PDF
          </a>
          <a className="btn btn-primary" href={receiptPdfUrl(receipt.id, true)} download>
            הורדת PDF
          </a>
        </div>
      </header>

      {state?.issued && (
        <div className="notice notice-success" role="status">
          {state.replayed
            ? "הקבלה הזו כבר הופקה בבקשה קודמת מאותו טופס (למשל ניסיון חוזר אחרי תקלת תקשורת), ולכן לא הופקה קבלה נוספת."
            : "הקבלה הופקה. קובץ המקור נשמר בארכיון ולא ישתנה."}
        </div>
      )}

      <section className="card">
        <div className="card-header">
          <h2>פרטים</h2>
        </div>
        <dl className="card-body details">
          <Detail label="מספר קבלה">
            <bdi>{receipt.number}</bdi>
          </Detail>
          <Detail label="לקוח">
            <Link to={`/customers/${receipt.customerId}`}>
              <bdi>{receipt.customerName}</bdi>
            </Link>
          </Detail>
          <Detail label="תאריך הפקה">
            <bdi>{formatDate(receipt.issueDate)}</bdi>
          </Detail>
          <Detail label="תאריך תשלום">
            <bdi>{formatDate(receipt.paymentDate)}</bdi>
          </Detail>
          <Detail label="סכום">
            <strong>
              <bdi dir="ltr">{formatMoney(receipt.amountAgorot)}</bdi>
            </strong>
          </Detail>
          <Detail label="אמצעי תשלום">{PAYMENT_METHOD_DEFS[receipt.paymentMethod].label}</Detail>
          <Detail label="פרטי תשלום" wide>
            {details ? <bdi>{details}</bdi> : null}
          </Detail>
          <Detail label="תיאור" wide multiline>
            {receipt.description}
          </Detail>
          <Detail label="הערה פרטית" hint="לא מודפסת" wide multiline>
            {receipt.internalNote}
          </Detail>
          <Detail label="סטטוס">{receipt.status === "issued" ? "הופקה" : "מבוטלת"}</Detail>
          <Detail label="הופקה ב">{receipt.issuedAt ? <bdi>{formatDateTime(receipt.issuedAt)}</bdi> : null}</Detail>
        </dl>
        <div className="card-footer card-footer-note">
          <span>
            קובץ המקור: <bdi>{receipt.pdfFileName}</bdi> · SHA-256 <bdi dir="ltr">{receipt.pdfSha256.slice(0, 12)}…</bdi>. ההורדה
            מחזירה תמיד את הקובץ שנשמר בהפקה, אחרי בדיקת התאמה.
          </span>
        </div>
      </section>
    </div>
  );
}

function Breadcrumb() {
  return (
    <nav aria-label="מיקום" className="breadcrumb">
      <Link to="/receipts">קבלות</Link>
    </nav>
  );
}

function Detail({ label, hint, wide, multiline, children }: { label: string; hint?: string; wide?: boolean; multiline?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? "detail span-2" : "detail"}>
      <dt>
        {label}
        {hint && <span className="muted"> · {hint}</span>}
      </dt>
      <dd className={multiline ? "pre-line" : undefined}>{children ?? <span className="muted">—</span>}</dd>
    </div>
  );
}
