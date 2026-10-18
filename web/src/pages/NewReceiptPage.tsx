import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type { Customer, ReceiptCheck, ReceiptInput } from "../../../shared/api-types";
import { formatDate, formatMoney, parseMoney, todayInIsrael } from "../../../shared/format";
import {
  DEFAULT_PAYMENT_METHOD,
  PAYMENT_METHOD_DEFS,
  PAYMENT_METHODS,
  type PaymentField,
  type PaymentMethod,
} from "../../../shared/payment-methods";
import { api, ApiFailure } from "../api";
import { useSettings } from "../settings-context";
import { DateField } from "../components/DateField";
import { NewCustomerDialog } from "../components/NewCustomerDialog";

const FIELD_KEYS: Record<PaymentField, "bankCode" | "branch" | "accountNumber" | "paymentReference"> = {
  bank_code: "bankCode",
  branch: "branch",
  account_number: "accountNumber",
  payment_reference: "paymentReference",
};

type PaymentValues = Record<PaymentField, string>;
const EMPTY_PAYMENT: PaymentValues = { bank_code: "", branch: "", account_number: "", payment_reference: "" };

/** 3200 → "3,200.00": the amount field shows what will be printed once the user leaves it. */
const amountText = (agorot: number) => formatMoney(agorot).replace("₪ ", "");

export function NewReceiptPage() {
  const { settings } = useSettings();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const ids = { customer: useId(), amount: useId(), description: useId(), note: useId() };
  const today = todayInIsrael();

  // One token per form session: a retry after a lost response can never issue twice (I8).
  const [issueToken] = useState(() => crypto.randomUUID());
  // Synchronous guard: two clicks in the same tick both run before React disables the button. The
  // server would answer the second with the same receipt anyway; this keeps it from being sent.
  const issuing = useRef(false);
  const customerRef = useRef<HTMLSelectElement>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [customerId, setCustomerId] = useState<number | null>(Number(params.get("customer")) || null);
  const [amount, setAmount] = useState("");
  const [paymentDate, setPaymentDate] = useState(today);
  const [description, setDescription] = useState("");
  const [method, setMethod] = useState<PaymentMethod>(DEFAULT_PAYMENT_METHOD);
  const [payment, setPayment] = useState<PaymentValues>(EMPTY_PAYMENT);
  const [paymentTouched, setPaymentTouched] = useState(false);
  const [prefilled, setPrefilled] = useState(false);
  const [internalNote, setInternalNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "check" | "issue" | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ReceiptCheck | null>(null);
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);

  useEffect(() => {
    api
      .listCustomers("active")
      .then((list) => {
        setCustomers(list);
        // Start where the typing starts: the customer, or the amount when the customer is preset.
        requestAnimationFrame(() => (customerId ? amountRef.current : customerRef.current)?.focus());
      })
      .catch((e: ApiFailure) => setFormError(e.message));
  }, []); // once, on mount: customerId here is only the initial value

  // Offer the customer's last payment details (method, bank, branch, account; never the reference),
  // unless the payment section was already filled in by hand.
  useEffect(() => {
    if (!customerId || paymentTouched) return;
    let cancelled = false;
    api
      .lastPayment(customerId)
      .then((last) => {
        if (cancelled) return;
        if (!last) {
          setMethod(DEFAULT_PAYMENT_METHOD);
          setPayment(EMPTY_PAYMENT);
          setPrefilled(false);
          return;
        }
        setMethod(last.paymentMethod);
        setPayment({ bank_code: last.bankCode ?? "", branch: last.branch ?? "", account_number: last.accountNumber ?? "", payment_reference: "" });
        setPrefilled(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [customerId, paymentTouched]);

  useEffect(() => () => void (previewUrl && URL.revokeObjectURL(previewUrl)), [previewUrl]);
  useEffect(() => void (noteOpen && noteRef.current?.focus()), [noteOpen]); // focus the note when it is revealed

  const amountAgorot = parseMoney(amount);
  const amountValid = amountAgorot !== null && amountAgorot > 0;
  const fields = PAYMENT_METHOD_DEFS[method].fields;
  const customer = customers?.find((c) => c.id === customerId) ?? null;
  const clear = (key: string) => (setErrors((x) => ({ ...x, [key]: "" })), setFormError(null));

  function input(): ReceiptInput {
    const value = (f: PaymentField) => (fields.some((d) => d.field === f) ? payment[f].trim() || null : null);
    return {
      customerId: customerId ?? 0,
      paymentDate,
      amountAgorot: amountAgorot ?? 0,
      paymentMethod: method,
      bankCode: value("bank_code"),
      branch: value("branch"),
      accountNumber: value("account_number"),
      paymentReference: value("payment_reference"),
      description: description.trim() || null,
      internalNote: internalNote.trim() || null,
    };
  }

  /** Quick checks before asking the server; the server validates everything again. */
  function validateHere(): boolean {
    const errs: Record<string, string> = {};
    if (!customerId) errs.customerId = "יש לבחור לקוח";
    if (!amount.trim()) errs.amountAgorot = "יש להזין סכום";
    else if (amountAgorot === null) errs.amountAgorot = "סכום לא תקין. למשל 3200 או 3,200.50";
    else if (amountAgorot <= 0) errs.amountAgorot = "הסכום חייב להיות גדול מאפס";
    if (!paymentDate) errs.paymentDate = "יש להזין תאריך תקין, למשל 18/10/2026";
    else if (paymentDate > today && method !== "cheque") errs.paymentDate = "תאריך התשלום לא יכול להיות עתידי (רק צ'ק דחוי)";
    setErrors(errs);
    setFormError(Object.keys(errs).length ? "יש לתקן את השדות המסומנים." : null);
    return Object.keys(errs).length === 0;
  }

  function showError(err: unknown) {
    const e = err as ApiFailure;
    setErrors(e.body?.fields ?? {});
    setFormError(e.message);
  }

  async function preview() {
    if (!validateHere()) return;
    // Opened before the request so the browser treats it as a click, not a popup.
    const win = window.open("", "_blank");
    setBusy("preview");
    try {
      const blob = await api.previewReceipt(input());
      const url = URL.createObjectURL(blob);
      setPreviewUrl(url);
      if (win) win.location.href = url;
    } catch (err) {
      win?.close();
      showError(err);
    } finally {
      setBusy(null);
    }
  }

  async function startIssue(e: FormEvent) {
    e.preventDefault();
    if (!validateHere()) return;
    setBusy("check");
    try {
      setConfirm(await api.checkReceipt(input()));
    } catch (err) {
      showError(err);
    } finally {
      setBusy(null);
    }
  }

  async function issue() {
    if (issuing.current) return;
    issuing.current = true;
    setBusy("issue");
    try {
      const { receipt, replayed } = await api.issueReceipt({ ...input(), issueToken });
      navigate(`/receipts/${receipt.id}`, { replace: true, state: { issued: true, replayed } });
    } catch (err) {
      const e = err as ApiFailure;
      setConfirm(null);
      if (e.status === 0) {
        setFormError("לא התקבלה תשובה מהשרת, ולכן לא ידוע אם הקבלה הופקה. אפשר ללחוץ שוב על „הפקת קבלה”: אם היא כבר הופקה, תוצג הקבלה הקיימת ולא תופק נוספת.");
      } else if (e.body?.error === "token_conflict" && e.body.fields?.receiptId) {
        setErrors({});
        setFormError(e.message);
        navigate(`/receipts/${e.body.fields.receiptId}`);
      } else {
        showError(err);
      }
    } finally {
      issuing.current = false;
      setBusy(null);
    }
  }

  if (settings && settings.missing.length > 0) {
    return (
      <div className="page">
        <header className="page-header">
          <h1>קבלה חדשה</h1>
        </header>
        <div className="notice notice-info" role="status">
          כדי להפיק קבלות יש להשלים קודם את פרטי העסק. <Link to="/settings">להגדרות</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page page-wide">
      <header className="page-header page-header-compact">
        <h1>קבלה חדשה</h1>
      </header>

      <form onSubmit={startIssue} noValidate className="receipt-layout">
        <div className="card receipt-main">
          {/* Who and how much: the two inputs every receipt starts with. */}
          <section className="rf-section rf-hero">
            <div className="field">
              <div className="label-row label-row-start">
                <label htmlFor={ids.customer} className="label-strong">
                  לקוח<span className="required"> *</span>
                </label>
                <span className="label-actions">
                  <button type="button" className="link-button" onClick={() => setNewCustomerOpen(true)}>
                    + לקוח חדש
                  </button>
                </span>
              </div>
              <select
                id={ids.customer}
                ref={customerRef}
                className="input input-lg"
                value={customerId ?? ""}
                disabled={!customers}
                aria-invalid={errors.customerId ? true : undefined}
                onChange={(e) => (setCustomerId(e.target.value ? Number(e.target.value) : null), clear("customerId"))}
              >
                <option value="">{customers ? (customers.length ? "בחירת לקוח…" : "אין עדיין לקוחות") : "טוען…"}</option>
                {customers?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {errors.customerId && (
                <span className="field-error" role="alert">
                  {errors.customerId}
                </span>
              )}
            </div>

            <div className="field">
              <div className="label-row">
                <label htmlFor={ids.amount} className="label-strong">
                  סכום<span className="required"> *</span>
                </label>
              </div>
              <div className="amount-input">
                <input
                  id={ids.amount}
                  ref={amountRef}
                  className="input input-lg ltr"
                  inputMode="decimal"
                  placeholder="0.00"
                  autoComplete="off"
                  value={amount}
                  aria-invalid={errors.amountAgorot ? true : undefined}
                  aria-describedby={errors.amountAgorot ? `${ids.amount}-error` : undefined}
                  onChange={(e) => (setAmount(e.target.value), clear("amountAgorot"))}
                  onBlur={() => amountValid && setAmount(amountText(amountAgorot!))}
                />
                <span className="amount-currency" aria-hidden="true">
                  ₪
                </span>
              </div>
              {errors.amountAgorot && (
                <span id={`${ids.amount}-error`} className="field-error" role="alert">
                  {errors.amountAgorot}
                </span>
              )}
            </div>
          </section>

          <section className="rf-section rf-grid">
            <DateField
              label="תאריך תשלום"
              required
              shortcuts
              value={paymentDate}
              max={method === "cheque" ? undefined : today}
              onChange={(iso) => (setPaymentDate(iso), clear("paymentDate"))}
              error={errors.paymentDate}
              hint={method === "cheque" ? "לצ'ק דחוי אפשר תאריך עתידי" : undefined}
            />
            <div className="field">
              <div className="label-row">
                <label htmlFor={ids.description}>תיאור</label>
                <span className="label-note">מודפס בשורת „הערות”</span>
              </div>
              <textarea
                id={ids.description}
                className="input input-compact"
                rows={1}
                maxLength={500}
                placeholder="למשל: אימונים חודש ספטמבר"
                value={description}
                aria-invalid={errors.description ? true : undefined}
                onChange={(e) => (setDescription(e.target.value), clear("description"))}
              />
              {errors.description && (
                <span className="field-error" role="alert">
                  {errors.description}
                </span>
              )}
            </div>
          </section>

          <section className="rf-section">
            <div className="rf-section-head">
              <h2 className="rf-title">אמצעי תשלום</h2>
              {prefilled && !paymentTouched && <span className="label-note">הושלם מהקבלה האחרונה של הלקוח</span>}
            </div>
            <div className="segmented segmented-compact" role="group" aria-label="אמצעי תשלום">
              {PAYMENT_METHODS.map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={method === m}
                  onClick={() => (setMethod(m), setPaymentTouched(true), clear("paymentMethod"))}
                >
                  {PAYMENT_METHOD_DEFS[m].label}
                </button>
              ))}
            </div>

            {/* Only the fields this method uses; cash has none. */}
            {fields.length > 0 && (
              <div className={fields.length > 1 ? "rf-payment-fields" : "rf-payment-fields rf-payment-single"}>
                {fields.map(({ field, label, multiline }) => {
                  const key = FIELD_KEYS[field];
                  const id = `${ids.amount}-${field}`;
                  const common = {
                    id,
                    value: payment[field],
                    "aria-invalid": errors[key] ? true : undefined,
                    onChange: (e: { target: { value: string } }) => (
                      setPayment((p) => ({ ...p, [field]: e.target.value })), setPaymentTouched(true), clear(key)
                    ),
                  };
                  return (
                    <div key={field} className="field">
                      <label htmlFor={id}>{label}</label>
                      {multiline ? (
                        <textarea {...common} className="input input-compact" rows={1} maxLength={200} />
                      ) : (
                        <input {...common} className="input ltr" autoComplete="off" maxLength={field === "payment_reference" ? 200 : 30} />
                      )}
                      {errors[key] && (
                        <span className="field-error" role="alert">
                          {errors[key]}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {fields.length > 0 && <p className="rf-footnote">פרטי התשלום אינם חובה ומודפסים כפי שהוזנו.</p>}
          </section>

          <section className="rf-section rf-section-quiet">
            {noteOpen || internalNote ? (
              <div className="field">
                <div className="label-row">
                  <label htmlFor={ids.note}>הערה פרטית</label>
                  <span className="label-note">לא מודפסת · לא ניתנת לשינוי אחרי ההפקה</span>
                </div>
                <textarea
                  id={ids.note}
                  ref={noteRef}
                  className="input input-compact"
                  rows={2}
                  maxLength={1000}
                  value={internalNote}
                  aria-invalid={errors.internalNote ? true : undefined}
                  onChange={(e) => (setInternalNote(e.target.value), clear("internalNote"))}
                />
                {errors.internalNote && (
                  <span className="field-error" role="alert">
                    {errors.internalNote}
                  </span>
                )}
              </div>
            ) : (
              <button type="button" className="link-button disclosure" onClick={() => setNoteOpen(true)}>
                + הערה פרטית <span className="muted">(לא מודפסת בקבלה)</span>
              </button>
            )}
          </section>
        </div>

        <aside className="receipt-aside" aria-label="סיכום והפקה">
          <div className="card summary-card">
            <div className="summary-head">
              <span className="summary-label">סכום הקבלה</span>
              <span className={amountValid ? "summary-amount" : "summary-amount is-empty"}>
                <bdi dir="ltr">{amountValid ? formatMoney(amountAgorot!) : "₪ 0.00"}</bdi>
              </span>
              <span className={customer ? "summary-customer" : "summary-customer is-empty"}>
                {customer ? <bdi>{customer.name}</bdi> : "לא נבחר לקוח"}
              </span>
            </div>

            <dl className="summary-list">
              <div>
                <dt>תשלום</dt>
                <dd>
                  {PAYMENT_METHOD_DEFS[method].label}
                  {paymentDate && (
                    <>
                      {" · "}
                      <bdi>{formatDate(paymentDate)}</bdi>
                    </>
                  )}
                </dd>
              </div>
              <div>
                <dt>הפקה</dt>
                <dd>
                  היום, <bdi>{formatDate(today)}</bdi>
                </dd>
              </div>
              <div>
                <dt>מספר</dt>
                <dd>
                  {settings ? <bdi>{settings.nextReceiptNumber}</bdi> : "—"} <span className="muted">· יוקצה בהפקה</span>
                </dd>
              </div>
            </dl>

            {formError && (
              <div className="notice notice-error summary-error" role="alert">
                {formError}
              </div>
            )}

            <div className="summary-actions">
              <button type="submit" className="btn btn-primary btn-lg" disabled={busy !== null}>
                {busy === "check" ? "בודק…" : "הפקת קבלה"}
              </button>
              <button type="button" className="btn btn-quiet" onClick={() => void preview()} disabled={busy !== null}>
                {busy === "preview" ? "מכין טיוטה…" : "תצוגה מקדימה"}
              </button>
            </div>
            <p className="summary-foot">
              התצוגה המקדימה היא טיוטה ואינה צורכת מספר.
              {previewUrl && (
                <>
                  {" "}
                  <a className="link-button" href={previewUrl} target="_blank" rel="noopener">
                    לפתוח שוב
                  </a>
                </>
              )}
            </p>
          </div>
        </aside>
      </form>

      <IssueDialog check={confirm} busy={busy === "issue"} onCancel={() => setConfirm(null)} onConfirm={() => void issue()} />

      <NewCustomerDialog
        open={newCustomerOpen}
        onClose={() => setNewCustomerOpen(false)}
        onCreated={(c) => {
          setCustomers((list) => [...(list ?? []), c].sort((a, b) => a.name.localeCompare(b.name, "he")));
          setCustomerId(c.id);
          clear("customerId");
          setNewCustomerOpen(false);
          requestAnimationFrame(() => amountRef.current?.focus());
        }}
        onUseExisting={(m) => {
          if (!m.archived) setCustomerId(m.id);
          setNewCustomerOpen(false);
        }}
      />
    </div>
  );
}

function IssueDialog({
  check,
  busy,
  onCancel,
  onConfirm,
}: {
  check: ReceiptCheck | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const open = check !== null;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog ref={ref} className="dialog dialog-wide" onCancel={(e) => (e.preventDefault(), !busy && onCancel())} aria-labelledby="issue-title">
      {check && (
        <>
          <div className="dialog-body">
            <h2 id="issue-title">להפיק את הקבלה?</h2>
            <div className="issue-summary">
              <div className="issue-amount">
                <bdi dir="ltr">{formatMoney(check.amountAgorot)}</bdi>
              </div>
              <div className="issue-customer">
                <bdi>{check.customerName}</bdi>
              </div>
            </div>
            <dl className="details details-compact">
              <div className="detail">
                <dt>תאריך תשלום</dt>
                <dd>
                  <bdi>{formatDate(check.paymentDate)}</bdi>
                </dd>
              </div>
              <div className="detail">
                <dt>אמצעי תשלום</dt>
                <dd>{PAYMENT_METHOD_DEFS[check.paymentMethod].label}</dd>
              </div>
              <div className="detail">
                <dt>תאריך הפקה</dt>
                <dd>
                  <bdi>{formatDate(check.issueDate)}</bdi> (היום)
                </dd>
              </div>
              <div className="detail">
                <dt>מספר קבלה</dt>
                <dd>
                  <bdi>{check.nextNumber}</bdi> <span className="muted">(יוקצה בהפקה)</span>
                </dd>
              </div>
            </dl>
            {check.warnings.length > 0 && (
              <div className="notice notice-warning" role="status">
                <strong>כדאי לבדוק:</strong>
                <ul className="warning-list">
                  {check.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="muted issue-final">אחרי ההפקה הקבלה נשמרת כקובץ סופי, ולא ניתן לערוך או למחוק אותה.</p>
          </div>
          <div className="card-footer">
            <button type="button" className="btn" onClick={onCancel} disabled={busy}>
              חזרה לעריכה
            </button>
            <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={busy} autoFocus>
              {busy ? "מפיק…" : "הפקת קבלה"}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
