import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { DuplicateStatus, Receipt } from "../../../shared/api-types";
import { formatDate, formatDateTime, formatMoney } from "../../../shared/format";
import { PAYMENT_METHOD_DEFS, paymentDetailSegments } from "../../../shared/payment-methods";
import { formatHours, monthLabel } from "../../../shared/hours";
import { api, ApiFailure, cancellationPdfUrl, receiptPdfUrl } from "../api";
import { useIntegrity } from "../integrity-context";
import { DownloadIcon, OpenIcon } from "../components/ArchiveTable";
import "./NewReceiptPage.css"; // the nr-hours-* table, shared with the new-receipt form
import "./ReceiptPage.css";

const MAX_REASON_LENGTH = 500;

const SOURCE_LABEL = { app: "האפליקציה", ypay: "ypay", yeshinvoice: "YeshInvoice", invoice4u: "Invoice4U" } as const;

export function ReceiptPage() {
  const { id } = useParams();
  const location = useLocation();
  const state = location.state as { issued?: boolean; replayed?: boolean; imported?: boolean } | null;
  const integrity = useIntegrity();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  // Set right after a successful cancellation from this page: the confirmation notice.
  const [justCancelled, setJustCancelled] = useState<"done" | "replayed" | null>(null);

  useEffect(() => {
    setReceipt(null);
    setJustCancelled(null);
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
  const cancelled = receipt.status === "cancelled";
  // Only receipts this app issued can be cancelled here; imported ones belong to their own system.
  const canCancel = !cancelled && receipt.sourceSystem === "app";
  const imported = receipt.sourceSystem !== "app";
  const showDuplicates = imported || receipt.duplicateReviews.length > 0 || receipt.duplicatedBy.length > 0;

  return (
    <div className="page">
      <Breadcrumb month={paidMonth} />
      <header className="page-header">
        <div>
          <h1 className="title-row">
            קבלה <bdi>{receipt.number}</bdi>
            <span className={cancelled ? "badge badge-cancelled" : "badge badge-ok"}>{cancelled ? "מבוטלת" : "הופקה"}</span>
            {imported && <span className="badge">קבלה קודמת · {SOURCE_LABEL[receipt.sourceSystem]}</span>}
          </h1>
          <p>
            <bdi>{receipt.customerName}</bdi> · <bdi dir="ltr">{formatMoney(receipt.amountAgorot)}</bdi> · תויקה ב
            {monthLabel(paidMonth)} (לפי תאריך התשלום)
          </p>
        </div>
        <div className="actions">
          {canCancel && (
            <button type="button" className="btn rp-cancel-btn" onClick={() => setCancelOpen(true)}>
              ביטול קבלה
            </button>
          )}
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

      {justCancelled && (
        <div className="notice notice-success" role="status">
          {justCancelled === "replayed"
            ? "הקבלה כבר בוטלה בבקשה קודמת מאותו חלון (למשל ניסיון חוזר אחרי תקלת תקשורת); לא נרשם ביטול נוסף."
            : "הקבלה בוטלה. הודעת הביטול נשמרה בארכיון ליד הקבלה המקורית, שלא השתנתה."}
        </div>
      )}

      {cancelled && receipt.cancellation && (
        <div className="notice notice-warning" role="status">
          {/* One child: .notice is a flex row, and separate text/bdi nodes would be laid out as items. */}
          <span>
            הקבלה בוטלה ב־<bdi>{formatDate(receipt.cancellation.cancelDate)}</bdi> ולכן אינה נספרת בהכנסות. הקבלה המקורית וקובץ המקור שלה
            נשמרים כפי שהיו, והמספר <bdi>{receipt.number}</bdi> נשאר תפוס ולא ישמש שוב.
          </span>
        </div>
      )}

      {state?.imported && (
        <div className="notice notice-success" role="status">
          הקבלה נרשמה. קובץ ה-PDF המקורי נשמר בארכיון כפי שהוא ולא ישתנה.
        </div>
      )}

      {state?.issued && !justCancelled && (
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
          <Detail label="סטטוס">{cancelled ? "מבוטלת" : "הופקה"}</Detail>
          {imported ? (
            <Detail label="מקור">
              הופקה במערכת <bdi>{SOURCE_LABEL[receipt.sourceSystem]}</bdi> ונרשמה כאן עם הקובץ המקורי
            </Detail>
          ) : (
            <Detail label="הופקה ב">{receipt.issuedAt ? <bdi>{formatDateTime(receipt.issuedAt)}</bdi> : null}</Detail>
          )}
        </dl>
      </section>

      {receipt.cancellation && <CancellationCard receipt={receipt} />}

      {receipt.workEntries.length > 0 && <BilledHours receipt={receipt} />}

      {showDuplicates && <DuplicateCard receipt={receipt} onChange={setReceipt} />}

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
                הקובץ שנשמר {imported ? "ברישום" : "בהפקה"}, אחרי בדיקת התאמה.
                {cancelled && " גם אחרי הביטול הקובץ הזה לא השתנה."}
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

      {canCancel && (
        <CancelDialog
          open={cancelOpen}
          receipt={receipt}
          blocked={integrity.blocked}
          onClose={() => setCancelOpen(false)}
          onCancelled={(updated, replayed) => {
            setCancelOpen(false);
            setReceipt(updated);
            setJustCancelled(replayed ? "replayed" : "done");
            integrity.reload();
            window.scrollTo({ top: 0 });
          }}
        />
      )}
    </div>
  );
}

/** The cancellation record and its document (Step 8). */
function CancellationCard({ receipt }: { receipt: Receipt }) {
  const c = receipt.cancellation!;
  return (
    <section className="card rp-cancel-card" aria-labelledby="cancellation-title">
      <div className="card-header">
        <h2 id="cancellation-title">ביטול הקבלה</h2>
        <p>רשומת הביטול נשמרת לצמיתות. הקבלה המקורית לא נערכה ולא נמחקה.</p>
      </div>
      <dl className="card-body details">
        <Detail label="תאריך הביטול">
          <bdi>{formatDate(c.cancelDate)}</bdi>
        </Detail>
        <Detail label="נרשם ב">
          <bdi>{formatDateTime(c.cancelledAt)}</bdi>
        </Detail>
        <Detail label="סיבת הביטול" wide multiline>
          {c.reason}
        </Detail>
      </dl>
      <div className="card-body original-file rp-cancel-file">
        <div className="original-file-name">
          <span className="original-file-icon" aria-hidden="true">
            PDF
          </span>
          <span className="original-file-text">
            <strong>הודעת הביטול</strong>
            <bdi dir="ltr">{c.pdfFileName}</bdi>
            <span>
              <span className="nowrap">SHA-256</span> <bdi dir="ltr" title={c.pdfSha256}>{c.pdfSha256.slice(0, 16)}…</bdi> · מסמך נפרד עם סימון „מבוטל”,
              תאריך הביטול והסיבה; נשמר ליד הקבלה המקורית.
            </span>
          </span>
        </div>
        <div className="actions">
          <a className="btn" href={cancellationPdfUrl(receipt.id)} target="_blank" rel="noopener">
            <OpenIcon />
            פתיחה
          </a>
          <a className="btn" href={cancellationPdfUrl(receipt.id, true)} download>
            <DownloadIcon />
            הורדה
          </a>
        </div>
      </div>
    </section>
  );
}

/**
 * The cancellation dialog. Nothing happens without a written reason, a ticked confirmation and the
 * explicit button; Esc and "חזרה" (the focused default) close it. One cancelToken per opened dialog:
 * a retry after a lost response returns the cancellation already made instead of failing or repeating.
 */
function CancelDialog({
  open,
  receipt,
  blocked,
  onClose,
  onCancelled,
}: {
  open: boolean;
  receipt: Receipt;
  blocked: boolean;
  onClose: () => void;
  onCancelled: (receipt: Receipt, replayed: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const ids = { reason: useId(), confirm: useId(), error: useId() };
  const [token, setToken] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [responseLost, setResponseLost] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      // A fresh dialog every time: new token, empty reason, nothing ticked, the safe button focused.
      setToken(crypto.randomUUID());
      setReason("");
      setConfirmed(false);
      setError(null);
      setResponseLost(false);
      d.showModal();
      requestAnimationFrame(() => backRef.current?.focus());
    }
    if (!open && d.open) d.close();
  }, [open]);

  const hours = receipt.workEntries;
  const hoursMinutes = hours.reduce((sum, l) => sum + l.minutes, 0);
  const ready = reason.trim().length > 0 && confirmed && !busy && !blocked;

  async function submit() {
    if (!ready || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const { receipt: updated, replayed } = await api.cancelReceipt(receipt.id, { cancelToken: token, reason: reason.trim() });
      onCancelled(updated, replayed);
    } catch (err) {
      const e = err as ApiFailure;
      if (e.status === 0) {
        setResponseLost(true);
        setError("לא התקבלה תשובה מהשרת, ולכן לא ידוע אם הקבלה בוטלה. אפשר ללחוץ שוב: אם היא כבר בוטלה, יוצג הביטול הקיים ולא יירשם ביטול נוסף.");
      } else {
        setError(e.body?.fields?.reason ?? e.message);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      className="dialog dialog-wide rp-cancel-dialog"
      onCancel={(e) => (e.preventDefault(), !busy && onClose())}
      aria-labelledby="cancel-title"
      aria-describedby={error ? ids.error : undefined}
    >
      <div className="dialog-body">
        <h2 id="cancel-title">
          לבטל את קבלה <bdi>{receipt.number}</bdi>?
        </h2>
        <div className="issue-summary">
          <div className="issue-amount">
            <bdi dir="ltr">{formatMoney(receipt.amountAgorot)}</bdi>
          </div>
          <div className="issue-customer">
            <bdi>{receipt.customerName}</bdi> · תשלום מ־<bdi>{formatDate(receipt.paymentDate)}</bdi>
          </div>
        </div>

        <ul className="rp-cancel-facts">
          <li>
            <strong>הקבלה המקורית נשארת שמורה.</strong> הרשומה וקובץ ה־PDF שלה לא ייערכו ולא יימחקו, ואפשר יהיה להמשיך לפתוח ולהוריד אותם.
          </li>
          <li>
            <strong>
              המספר <bdi>{receipt.number}</bdi> נשאר תפוס.
            </strong>{" "}
            הוא לא ישוחרר ולא ישמש לקבלה אחרת. תיקון נעשה בהפקת קבלה חדשה, עם מספר חדש.
          </li>
          <li>
            <strong>תיווצר הודעת ביטול נפרדת</strong> (PDF עם סימון „מבוטל”, תאריך הביטול והסיבה), ותישמר ליד הקבלה המקורית.
          </li>
          <li>
            <strong>הקבלה תוצג כמבוטלת</strong> בארכיון ובעמוד הלקוח, ולא תיספר בהכנסות.
          </li>
          {hours.length > 0 && (
            <li>
              <strong>
                {hours.length === 1 ? "רישום שעות אחד" : `${hours.length} רישומי שעות`} (<bdi>{formatHours(hoursMinutes)}</bdi> ש׳)
              </strong>{" "}
              שחויבו בקבלה הזו ישוחררו ויהיו זמינים לחיוב בקבלה אחרת.
            </li>
          )}
          <li>
            <strong>הפעולה סופית.</strong> אי אפשר „לבטל את הביטול”; אם הקבלה כבר דווחה (למשל בדוח תקופתי), כדאי להתייעץ עם רואה החשבון לפני
            הביטול.
          </li>
        </ul>

        <div className="field">
          <label htmlFor={ids.reason}>
            סיבת הביטול<span className="required"> *</span>
          </label>
          <textarea
            id={ids.reason}
            className="input nr-textarea"
            rows={2}
            maxLength={MAX_REASON_LENGTH}
            placeholder="למשל: טעות בסכום, הופקה ללקוח הלא נכון, התשלום הוחזר"
            value={reason}
            disabled={busy}
            onChange={(e) => (setReason(e.target.value), setError(null))}
          />
          <span className="nr-note">נשמרת לצמיתות ומודפסת בהודעת הביטול.</span>
        </div>

        <label className="rp-cancel-confirm">
          <input id={ids.confirm} type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>
            אני מבין/ה שהביטול סופי, שהקבלה המקורית נשארת שמורה ושמספר <bdi>{receipt.number}</bdi> לא ישמש שוב
          </span>
        </label>

        {blocked && (
          <div className="notice notice-error" role="alert">
            ביטול קבלות חסום כרגע כי הנתונים אינם עקביים. יש לשחזר אותם לפי ההנחיות בעמוד „שלמות הנתונים”.
          </div>
        )}
        {error && (
          <div id={ids.error} className={responseLost ? "notice notice-warning" : "notice notice-error"} role="alert">
            {error}
          </div>
        )}
      </div>
      <div className="card-footer">
        <button ref={backRef} type="button" className="btn btn-primary" onClick={onClose} disabled={busy}>
          חזרה בלי לבטל
        </button>
        <button type="button" className="btn btn-danger" onClick={() => void submit()} disabled={!ready}>
          {busy ? "מבטל…" : responseLost ? "לנסות שוב לבטל" : "ביטול הקבלה לצמיתות"}
        </button>
      </div>
    </dialog>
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
        <h2 id="billed-hours-title">{receipt.status === "cancelled" ? "שעות שחויבו בקבלה זו (שוחררו)" : "שעות שחויבו בקבלה זו"}</h2>
        <p>
          {lines.length} רישומים · <bdi>{formatHours(minutes)}</bdi> שעות · <bdi dir="ltr">{formatMoney(value)}</bdi>
          {value !== receipt.amountAgorot && <> · סכום הקבלה שונה משווי השעות</>}
          {receipt.status === "cancelled" && <> · הקבלה בוטלה, ולכן הרישומים חופשיים לחיוב בקבלה אחרת</>}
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
const DUPLICATE_LABEL: Record<DuplicateStatus, string> = {
  none: "לא סומנה",
  possible: "כפולה אפשרית",
  confirmed_duplicate: "כפולה (אושר)",
  confirmed_distinct: "נפרדת (אושר)",
};

/**
 * Duplicate review (D4): the same payment recorded twice (for example in two systems) must count once.
 * Every decision is appended to a log, the latest one wins, and the receipts themselves never change.
 */
function DuplicateCard({ receipt, onChange }: { receipt: Receipt; onChange: (r: Receipt) => void }) {
  const ids = { other: useId(), note: useId() };
  const current = receipt.duplicateReviews[0] ?? null;
  const status: DuplicateStatus = current?.status ?? "none";
  const [flagging, setFlagging] = useState(false);
  const [candidates, setCandidates] = useState<{ id: number; label: string }[] | null>(null);
  const [otherId, setOtherId] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = receipt.status === "cancelled";
  // A receipt others point at is the one that counts; it can't itself be flagged against a third one.
  const canFlag = !cancelled && receipt.duplicatedBy.length === 0 && (status === "none" || status === "confirmed_distinct");
  const hasActions = !cancelled && (status === "possible" || status === "confirmed_duplicate" || canFlag);

  useEffect(() => {
    if (!flagging || candidates) return;
    api
      .listReceipts()
      .then((all) =>
        setCandidates(
          all
            .filter((r) => r.id !== receipt.id && r.customerId === receipt.customerId && r.status === "issued")
            .map((r) => ({
              id: r.id,
              label: `קבלה ${r.number} · ${formatDate(r.paymentDate)} · ${formatMoney(r.amountAgorot)}`,
            })),
        ),
      )
      .catch((e: ApiFailure) => setError(e.message));
  }, [flagging, candidates, receipt.id, receipt.customerId]);

  async function review(next: DuplicateStatus, duplicateOfId: number | null) {
    setBusy(true);
    setError(null);
    try {
      await api.reviewDuplicate(receipt.id, {
        status: next,
        duplicateOfId,
        note: note.trim() || null,
      });
      onChange(await api.getReceipt(receipt.id));
      setFlagging(false);
      setNote("");
      setOtherId(null);
    } catch (err) {
      const f = err as ApiFailure;
      setError(f.body?.fields?.duplicateOfId ?? f.body?.fields?.note ?? f.message);
    } finally {
      setBusy(false);
    }
  }

  const other = current?.duplicateOfId ? (
    <Link to={`/receipts/${current.duplicateOfId}`}>
      קבלה <bdi>{current.duplicateOfNumber}</bdi>
    </Link>
  ) : null;

  return (
    <section className="card" aria-labelledby="duplicates-title">
      <div className="card-header">
        <h2 id="duplicates-title">בדיקת כפילות</h2>
        <p>
          {status === "none" && "הקבלה לא סומנה ככפולה של קבלה אחרת, ונספרת בהכנסות."}
          {status === "possible" && (
            <>
              סומנה ככפולה אפשרית של {other}. עד להחלטה היא אינה נספרת בהכנסות, ו{other} נספרת במקומה.
            </>
          )}
          {status === "confirmed_duplicate" && (
            <>
              אושרה ככפולה של {other}, ולכן אינה נספרת בהכנסות. {other} נספרת.
            </>
          )}
          {status === "confirmed_distinct" && "נבדקה ואושרה כקבלה נפרדת, ונספרת בהכנסות."}
        </p>
      </div>
      <div className="card-body rp-dup">
        {receipt.duplicatedBy.length > 0 && (
          <p className="rp-dup-by">
            קבלות שסומנו ככפולות של זו (הן אינן נספרות; זו נספרת):{" "}
            {receipt.duplicatedBy.map((d, i) => (
              <span key={d.id}>
                {i > 0 && ", "}
                <Link to={`/receipts/${d.id}`}>
                  <bdi>{d.number}</bdi>
                </Link>{" "}
                <span className="muted">({DUPLICATE_LABEL[d.status]})</span>
              </span>
            ))}
          </p>
        )}

        {flagging && (
          <div className="form-grid">
            <div className="field">
              <label htmlFor={ids.other}>הקבלה שזו כפולה שלה (זו שתיספר)</label>
              <select
                id={ids.other}
                className="input"
                value={otherId ?? ""}
                disabled={!candidates}
                onChange={(e) => (setOtherId(e.target.value ? Number(e.target.value) : null), setError(null))}
              >
                <option value="">{candidates ? (candidates.length ? "בחירת קבלה…" : "אין ללקוח קבלות אחרות") : "טוען…"}</option>
                {candidates?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={ids.note}>הערה</label>
              <input id={ids.note} className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>
        )}
        {!flagging && status === "possible" && (
          <div className="field">
            <label htmlFor={ids.note}>הערה להחלטה (רשות)</label>
            <input id={ids.note} className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}

        {error && (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        )}

        {receipt.duplicateReviews.length > 0 && (
          <details className="rp-dup-log">
            <summary>היסטוריית הבדיקה ({receipt.duplicateReviews.length})</summary>
            <ul>
              {receipt.duplicateReviews.map((r, i) => (
                <li key={i}>
                  <bdi>{formatDateTime(r.createdAt)}</bdi> · {DUPLICATE_LABEL[r.status]}
                  {r.duplicateOfNumber !== null && (
                    <>
                      {" "}
                      של קבלה <bdi>{r.duplicateOfNumber}</bdi>
                    </>
                  )}
                  {r.note && (
                    <>
                      {" "}
                      · <bdi>{r.note}</bdi>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {hasActions && (
        <div className="card-footer">
          {status === "possible" && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => void review("confirmed_distinct", null)}>
                אלה שתי קבלות נפרדות
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void review("confirmed_duplicate", current!.duplicateOfId)}
              >
                אישור: זו כפולה
              </button>
            </>
          )}
          {status === "confirmed_duplicate" && (
            <button type="button" className="btn" disabled={busy} onClick={() => void review("confirmed_distinct", null)}>
              שינוי ההחלטה: קבלה נפרדת
            </button>
          )}
          {canFlag && !flagging && (
            <button type="button" className="btn" onClick={() => setFlagging(true)}>
              סימון ככפולה…
            </button>
          )}
          {flagging && (
            <>
              <button
                type="button"
                className="btn btn-ghost footer-start"
                disabled={busy}
                onClick={() => (setFlagging(false), setError(null))}
              >
                ביטול
              </button>
              <button type="button" className="btn" disabled={busy || !otherId} onClick={() => void review("possible", otherId)}>
                כפולה אפשרית
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !otherId}
                onClick={() => void review("confirmed_duplicate", otherId)}
              >
                אישור: זו כפולה
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}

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
