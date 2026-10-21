import { useEffect, useId, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Customer, ImportReceiptInput, ImportSource, ReceiptSummary } from "../../../shared/api-types";
import { formatDate, formatMoney, parseMoney, todayInIsrael } from "../../../shared/format";
import { PAYMENT_METHOD_DEFS, PAYMENT_METHODS, type PaymentField, type PaymentMethod } from "../../../shared/payment-methods";
import { api, ApiFailure } from "../api";
import { useIntegrity } from "../integrity-context";
import { useSettings } from "../settings-context";
import { DateField } from "../components/DateField";
import { Field, TextAreaField } from "../components/Field";
import { ConfirmDialog } from "../components/ConfirmDialog";
import "./NewReceiptPage.css"; // the payment-method chips

const SOURCES: { value: ImportSource; label: string; hint: string }[] = [
  {
    value: "ypay",
    label: "ypay",
    hint: "המספור הקודם, שהאפליקציה ממשיכה אותו",
  },
  { value: "yeshinvoice", label: "YeshInvoice", hint: "מספור נפרד" },
  { value: "invoice4u", label: "Invoice4U", hint: "מספור נפרד" },
];

const FIELD_KEYS: Record<PaymentField, "bankCode" | "branch" | "accountNumber" | "paymentReference"> = {
  bank_code: "bankCode",
  branch: "branch",
  account_number: "accountNumber",
  payment_reference: "paymentReference",
};

const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** The PDF as base64, without the data-URL prefix. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/**
 * Records a receipt issued earlier in another system (Step 10). The original PDF is stored byte for byte
 * as the document; nothing is rendered. Like every receipt, the record can't be edited or deleted later.
 */
export function ImportReceiptPage() {
  const navigate = useNavigate();
  const { settings } = useSettings();
  const { blocked } = useIntegrity();
  const ids = {
    source: useId(),
    payment: useId(),
    customer: useId(),
    duplicate: useId(),
    pdf: useId(),
  };
  const today = todayInIsrael();

  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [receipts, setReceipts] = useState<ReceiptSummary[]>([]);
  const [source, setSource] = useState<ImportSource>("ypay");
  const [number, setNumber] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [paymentDate, setPaymentDate] = useState("");
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<PaymentMethod>("bank_transfer");
  const [payment, setPayment] = useState<Record<PaymentField, string>>({
    bank_code: "",
    branch: "",
    account_number: "",
    payment_reference: "",
  });
  const [description, setDescription] = useState("");
  const [internalNote, setInternalNote] = useState("");
  const [pdf, setPdf] = useState<File | null>(null);
  const [duplicateOfId, setDuplicateOfId] = useState<number | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .listCustomers("all")
      .then(setCustomers)
      .catch((e: ApiFailure) => setFormError(e.message));
    api
      .listReceipts()
      .then(setReceipts)
      .catch(() => undefined);
  }, []);

  const clear = (key: string) => (setErrors((e) => ({ ...e, [key]: "" })), setFormError(null));
  const amountAgorot = parseMoney(amount);
  const customer = customers?.find((c) => c.id === customerId) ?? null;
  const fields = PAYMENT_METHOD_DEFS[method].fields;
  // A possible duplicate is the same payment recorded twice: offer the customer's receipts that count.
  const candidates = receipts.filter((r) => r.customerId === customerId && r.status === "issued");
  const nextNumber = settings?.nextReceiptNumber;

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!/^\d{1,9}$/.test(number.trim()) || Number(number) <= 0) e.number = "יש להזין מספר קבלה";
    else if (source === "ypay" && nextNumber !== undefined && Number(number) >= nextNumber) {
      e.number = `מספרי ypay חייבים להיות נמוכים ממספר הקבלה הבא של האפליקציה (${nextNumber}).`;
    }
    if (!issueDate) e.issueDate = "יש להזין תאריך הפקה";
    else if (issueDate > today) e.issueDate = "תאריך ההפקה של קבלה קודמת לא יכול להיות בעתיד.";
    if (!paymentDate) e.paymentDate = "יש להזין תאריך תשלום";
    if (!customerId) e.customerId = "יש לבחור לקוח";
    if (amountAgorot === null || amountAgorot <= 0) e.amountAgorot = "יש להזין סכום";
    if (!pdf) e.pdfBase64 = "יש לצרף את קובץ ה-PDF המקורי";
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (validate()) setConfirming(true);
    else setFormError("יש לתקן את השדות המסומנים.");
  }

  async function save() {
    if (!pdf || !customerId || amountAgorot === null) return;
    setBusy(true);
    try {
      const input: ImportReceiptInput = {
        sourceSystem: source,
        number: Number(number),
        issueDate,
        paymentDate,
        customerId,
        amountAgorot,
        paymentMethod: method,
        bankCode: payment.bank_code || null,
        branch: payment.branch || null,
        accountNumber: payment.account_number || null,
        paymentReference: payment.payment_reference || null,
        description: description || null,
        internalNote: internalNote || null,
        pdfBase64: await readBase64(pdf),
        possibleDuplicateOfId: duplicateOfId,
      };
      const { receipt } = await api.importReceipt(input);
      navigate(`/receipts/${receipt.id}`, { state: { imported: true } });
    } catch (err) {
      const f = err as ApiFailure;
      setConfirming(false);
      setErrors(f.body?.fields ?? {});
      setFormError(f.message);
    } finally {
      setBusy(false);
    }
  }

  function choosePdf(file: File | null) {
    clear("pdfBase64");
    if (file && file.size > MAX_PDF_BYTES) {
      setPdf(null);
      setErrors((e) => ({ ...e, pdfBase64: "הקובץ גדול מ־10MB." }));
      return;
    }
    setPdf(file);
  }

  const sourceLabel = SOURCES.find((s) => s.value === source)!.label;

  return (
    <div className="page">
      <nav aria-label="מיקום" className="breadcrumb">
        <Link to="/receipts">קבלות</Link>
      </nav>
      <header className="page-header">
        <div>
          <h1>רישום קבלה קודמת</h1>
          <p>
            לקבלה שכבר הופקה במערכת אחרת, כדי שהארכיון והסיכומים יכללו אותה. קובץ ה-PDF המקורי נשמר כפי שהוא, כמסמך הקבלה; שום דבר לא מופק
            מחדש. הרישום סופי: אי אפשר לערוך או למחוק אותו אחר כך.
          </p>
        </div>
      </header>

      {blocked && (
        <div className="notice notice-error" role="alert">
          <span>
            רישום קבלות חסום כל עוד הנתונים אינם עקביים. <Link to="/integrity">לפרטים</Link>
          </span>
        </div>
      )}

      <form className="card" onSubmit={onSubmit} noValidate>
        <div className="card-header">
          <h2>פרטי הקבלה, כפי שהם מופיעים במסמך המקורי</h2>
        </div>
        <div className="card-body form-grid">
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <span id={ids.source} className="field-label">
              המערכת שהפיקה את הקבלה<span className="required"> *</span>
            </span>
            <div className="nr-methods" role="radiogroup" aria-labelledby={ids.source}>
              {SOURCES.map((s) => (
                <label key={s.value} className="nr-method" title={s.hint}>
                  <input
                    type="radio"
                    name={`${ids.source}-v`}
                    value={s.value}
                    checked={source === s.value}
                    onChange={() => (setSource(s.value), clear("number"), clear("sourceSystem"))}
                  />
                  <span>{s.label}</span>
                </label>
              ))}
            </div>
            <span className="field-hint">
              {source === "ypay"
                ? `ypay משתפת את המספור עם האפליקציה: המספר חייב להיות נמוך מ־${nextNumber ?? "מספר הקבלה הבא"}.`
                : "למערכת הזאת מספור משלה, נפרד מהמספור של האפליקציה."}
            </span>
          </div>

          <Field
            label="מספר קבלה"
            required
            ltr
            inputMode="numeric"
            maxLength={9}
            value={number}
            onChange={(e) => (setNumber(e.target.value.replace(/\D/g, "")), clear("number"))}
            error={errors.number}
          />
          <div className="field">
            <label htmlFor={ids.customer}>
              לקוח<span className="required"> *</span>
            </label>
            <select
              id={ids.customer}
              className="input"
              value={customerId ?? ""}
              disabled={!customers}
              aria-required="true"
              aria-invalid={errors.customerId ? true : undefined}
              onChange={(e) => (setCustomerId(e.target.value ? Number(e.target.value) : null), setDuplicateOfId(null), clear("customerId"))}
            >
              <option value="">{customers ? (customers.length ? "בחירת לקוח…" : "אין עדיין לקוחות") : "טוען…"}</option>
              {customers?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.archivedAt ? " (בארכיון)" : ""}
                </option>
              ))}
            </select>
            {errors.customerId ? (
              <span className="field-error" role="alert">
                {errors.customerId}
              </span>
            ) : (
              <span className="field-hint">
                הלקוח לא קיים? <Link to="/customers">יש להוסיף אותו בעמוד הלקוחות</Link>.
              </span>
            )}
          </div>

          <DateField
            label="תאריך הפקה"
            required
            max={today}
            value={issueDate}
            onChange={(iso) => (setIssueDate(iso), clear("issueDate"))}
            error={errors.issueDate}
            hint="התאריך שמודפס על הקבלה המקורית"
          />
          <DateField
            label="תאריך תשלום"
            required
            value={paymentDate}
            onChange={(iso) => (setPaymentDate(iso), clear("paymentDate"))}
            error={errors.paymentDate}
            hint="הקבלה מתויקת בארכיון לפי התאריך הזה"
          />

          <Field
            label="סכום (₪)"
            required
            ltr
            inputMode="decimal"
            placeholder="0.00"
            value={amount}
            onChange={(e) => (setAmount(e.target.value), clear("amountAgorot"))}
            onBlur={() => amountAgorot !== null && setAmount((amountAgorot / 100).toFixed(2))}
            error={errors.amountAgorot}
          />

          <div className="field">
            <label htmlFor={ids.pdf}>
              קובץ ה-PDF המקורי<span className="required"> *</span>
            </label>
            <input
              id={ids.pdf}
              type="file"
              accept="application/pdf,.pdf"
              className="input"
              aria-invalid={errors.pdfBase64 ? true : undefined}
              onChange={(e) => choosePdf(e.target.files?.[0] ?? null)}
            />
            {errors.pdfBase64 ? (
              <span className="field-error" role="alert">
                {errors.pdfBase64}
              </span>
            ) : (
              <span className="field-hint">
                {pdf ? `${pdf.name} · ${Math.max(1, Math.round(pdf.size / 1024))} KB` : "הקובץ שהמערכת הקודמת הפיקה, עד 10MB"}
              </span>
            )}
          </div>

          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <span id={ids.payment} className="field-label">
              אמצעי תשלום<span className="required"> *</span>
            </span>
            <div className="nr-methods" role="radiogroup" aria-labelledby={ids.payment}>
              {PAYMENT_METHODS.map((m) => (
                <label key={m} className="nr-method">
                  <input type="radio" name={`${ids.payment}-v`} value={m} checked={method === m} onChange={() => setMethod(m)} />
                  <span>{PAYMENT_METHOD_DEFS[m].label}</span>
                </label>
              ))}
            </div>
          </div>
          {fields.map(({ field, label }) => (
            <Field
              key={field}
              label={label}
              ltr
              maxLength={field === "payment_reference" ? 200 : 30}
              value={payment[field]}
              onChange={(e) => (setPayment((p) => ({ ...p, [field]: e.target.value })), clear(FIELD_KEYS[field]))}
              error={errors[FIELD_KEYS[field]]}
            />
          ))}

          <TextAreaField
            label="תיאור"
            maxLength={500}
            value={description}
            onChange={(e) => (setDescription(e.target.value), clear("description"))}
            error={errors.description}
            hint="כפי שמופיע בקבלה המקורית (רשות)"
          />
          <TextAreaField
            label="הערה פרטית"
            maxLength={1000}
            value={internalNote}
            onChange={(e) => (setInternalNote(e.target.value), clear("internalNote"))}
            error={errors.internalNote}
            hint="לא מודפסת, לשימושך בלבד"
          />

          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label htmlFor={ids.duplicate}>אותו תשלום כבר רשום בקבלה אחרת?</label>
            <select
              id={ids.duplicate}
              className="input"
              value={duplicateOfId ?? ""}
              disabled={!customerId || candidates.length === 0}
              onChange={(e) => (setDuplicateOfId(e.target.value ? Number(e.target.value) : null), clear("possibleDuplicateOfId"))}
            >
              <option value="">
                {customerId ? (candidates.length ? "לא, זו קבלה נפרדת" : "אין ללקוח קבלות אחרות") : "יש לבחור לקוח קודם"}
              </option>
              {candidates.map((r) => (
                <option key={r.id} value={r.id}>
                  קבלה {r.number} · {formatDate(r.paymentDate)} · {formatMoney(r.amountAgorot)}
                </option>
              ))}
            </select>
            {errors.possibleDuplicateOfId ? (
              <span className="field-error" role="alert">
                {errors.possibleDuplicateOfId}
              </span>
            ) : (
              <span className="field-hint">
                למשל כשאותו תשלום תועד בשתי מערכות. הקבלה הזו תסומן ככפולה אפשרית ולא תיספר בהכנסות עד שתיבדק בעמוד הקבלה; הקבלה שנבחרה
                ממשיכה להיספר.
              </span>
            )}
          </div>
        </div>

        {formError && (
          <div className="card-body">
            <div className="notice notice-error" role="alert">
              {formError}
            </div>
          </div>
        )}

        <div className="card-footer">
          <Link to="/receipts" className="btn">
            ביטול
          </Link>
          <button type="submit" className="btn btn-primary" disabled={blocked || busy}>
            רישום הקבלה…
          </button>
        </div>
      </form>

      <ConfirmDialog
        open={confirming}
        title={`לרשום את קבלה ${number} (${sourceLabel})?`}
        confirmLabel="רישום סופי"
        busy={busy}
        onConfirm={() => void save()}
        onCancel={() => setConfirming(false)}
      >
        <p>
          <bdi>{customer?.name}</bdi> · <bdi dir="ltr">{amountAgorot !== null ? formatMoney(amountAgorot) : ""}</bdi> · תשלום ב־
          <bdi>{paymentDate ? formatDate(paymentDate) : ""}</bdi>
        </p>
        <p>הקובץ {pdf?.name} יישמר בארכיון כפי שהוא. אחרי הרישום אי אפשר לערוך או למחוק את הקבלה.</p>
        {duplicateOfId && <p>הקבלה תסומן ככפולה אפשרית ולא תיספר בהכנסות עד שתיבדק.</p>}
      </ConfirmDialog>
    </div>
  );
}
