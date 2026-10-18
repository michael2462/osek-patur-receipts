import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { Receipt } from "../../../shared/api-types";
import { formatDate, formatDateTime, formatMoney } from "../../../shared/format";
import { PAYMENT_METHOD_DEFS, paymentDetailSegments } from "../../../shared/payment-methods";
import { formatHours, monthLabel } from "../../../shared/hours";
import { api, ApiFailure, receiptPdfUrl } from "../api";
import { DownloadIcon, OpenIcon } from "../components/ArchiveTable";
import "./NewReceiptPage.css"; // the nr-hours-* table, shared with the new-receipt form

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

  const paidMonth = receipt.paymentDate.slice(0, 7);

  return (
    <div className="page">
      <Breadcrumb month={paidMonth} />
      <header className="page-header">
        <div>
          <h1 className="title-row">
            קבלה <bdi>{receipt.number}</bdi>
            <span className={receipt.status === "issued" ? "badge badge-ok" : "badge badge-cancelled"}>
              {receipt.status === "issued" ? "הופקה" : "מבוטלת"}
            </span>
          </h1>
          <p>
            <bdi>{receipt.customerName}</bdi> · <bdi dir="ltr">{formatMoney(receipt.amountAgorot)}</bdi> · תויקה ב
            {monthLabel(paidMonth)} (לפי תאריך התשלום)
          </p>
        </div>
        <div className="actions">
          <a className="btn" href={receiptPdfUrl(receipt.id)} target="_blank" rel="noopener">
            <OpenIcon />
            פתיחת PDF
          </a>
          <a className="btn btn-primary" href={receiptPdfUrl(receipt.id, true)} download>
            <DownloadIcon />
            הורדת PDF
          </a>
        </div>
      </header>

      {receipt.status === "cancelled" && (
        <div className="notice notice-warning" role="status">
          הקבלה בוטלה ולכן אינה נספרת בהכנסות. הקבלה המקורית וקובץ המקור שלה נשמרים כפי שהיו.
        </div>
      )}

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
          <Detail label="פרטי תשלום" wide multiline>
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
      </section>

      {receipt.workEntries.length > 0 && <BilledHours receipt={receipt} />}

      <section className="card">
        <div className="card-body original-file">
          <div className="original-file-name">
            <span className="original-file-icon" aria-hidden="true">
              PDF
            </span>
            <span className="original-file-text">
              <strong>קובץ המקור</strong>
              <bdi dir="ltr">{receipt.pdfFileName}</bdi>
              <span>
                <span className="nowrap">SHA-256</span> <bdi dir="ltr" title={receipt.pdfSha256}>{receipt.pdfSha256.slice(0, 16)}…</bdi> · ההורדה מחזירה תמיד את
                הקובץ שנשמר בהפקה, אחרי בדיקת התאמה.
              </span>
            </span>
          </div>
          <div className="actions">
            <a className="btn" href={receiptPdfUrl(receipt.id)} target="_blank" rel="noopener">
              <OpenIcon />
              פתיחה
            </a>
            <a className="btn" href={receiptPdfUrl(receipt.id, true)} download>
              <DownloadIcon />
              הורדה
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * The hours this receipt billed (I12): the snapshot taken at issue, which later edits never change.
 * Links back to the Hours page at the customer and the (first) month of the entries.
 */
function BilledHours({ receipt }: { receipt: Receipt }) {
  const lines = receipt.workEntries;
  const minutes = lines.reduce((sum, l) => sum + l.minutes, 0);
  const value = lines.reduce((sum, l) => sum + l.amountAgorot, 0);
  const month = lines[0]!.workDate.slice(0, 7);
  return (
    <section className="card nr-hours-card" aria-labelledby="billed-hours-title">
      <div className="card-header">
        <h2 id="billed-hours-title">שעות שחויבו בקבלה זו</h2>
        <p>
          {lines.length} רישומים · <bdi>{formatHours(minutes)}</bdi> שעות · <bdi dir="ltr">{formatMoney(value)}</bdi>
          {value !== receipt.amountAgorot && <> · סכום הקבלה שונה משווי השעות</>}
          {receipt.status === "cancelled" && <> · הקבלה בוטלה, ולכן השעות חופשיות לחיוב מחדש</>}
        </p>
      </div>
      <div className="card-body">
        <table className="nr-hours-table">
          <thead>
            <tr>
              <th scope="col">תאריך</th>
              <th scope="col" className="nr-hours-desc">
                תיאור
              </th>
              <th scope="col" className="num">
                שעות
              </th>
              <th scope="col" className="num nr-hours-rate">
                תעריף
              </th>
              <th scope="col" className="num">
                סכום
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.workEntryId}>
                <td>
                  <bdi>{formatDate(l.workDate)}</bdi>
                </td>
                <td className="nr-hours-desc">{l.description ? <bdi>{l.description}</bdi> : <span className="muted">—</span>}</td>
                <td className="num">
                  <bdi>{formatHours(l.minutes)}</bdi>
                </td>
                <td className="num nr-hours-rate">
                  <bdi dir="ltr">{formatMoney(l.hourlyRateAgorot)}</bdi>
                </td>
                <td className="num">
                  <bdi dir="ltr">{formatMoney(l.amountAgorot)}</bdi>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">סה״כ</th>
              <td className="nr-hours-desc" />
              <td className="num">
                <bdi>{formatHours(minutes)}</bdi>
              </td>
              <td className="nr-hours-rate" />
              <td className="num">
                <bdi dir="ltr">{formatMoney(value)}</bdi>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="card-footer card-footer-note nr-hours-card-foot">
        <span>הערכים הם כפי שנרשמו בהפקה; עריכת רישום אחרי ביטול הקבלה לא משנה אותם.</span>
        <Link to={`/hours?customer=${receipt.customerId}&month=${month}`}>לשעות של {receipt.customerName} · {monthLabel(month)}</Link>
      </div>
    </section>
  );
}

/** Back to the archive, at the month the receipt is filed under (its payment month, D2). */
function Breadcrumb({ month }: { month?: string }) {
  return (
    <nav aria-label="מיקום" className="breadcrumb">
      <Link to={month ? `/receipts?year=${month.slice(0, 4)}&month=${Number(month.slice(5, 7))}` : "/receipts"}>
        קבלות{month ? ` · ${monthLabel(month)}` : ""}
      </Link>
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
