import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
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
import { useIntegrity } from "../integrity-context";
import { DateField } from "../components/DateField";
import { NewCustomerDialog } from "../components/NewCustomerDialog";
import "./NewReceiptPage.css";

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
  const integrity = useIntegrity();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const ids = { customer: useId(), amount: useId(), description: useId(), note: useId(), payment: useId() };
  const today = todayInIsrael();

  // One token per form session: a retry after a lost response can never issue twice (I8).
  const [issueToken] = useState(() => crypto.randomUUID());
  // Synchronous guard: two clicks in the same tick both run before React disables the button. The
  // server would answer the second with the same receipt anyway; this keeps it from being sent.
  const issuing = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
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
  // Set once an issue request got no answer: it may or may not have issued, and the next attempt with
  // the same token will either show that receipt or issue this one. The dialog must say so.
  const [responseLost, setResponseLost] = useState(false);

  useEffect(() => {
    api
      .listCustomers("active")
      .then((list) => {
        setCustomers(list);
        // A preset customer that isn't active (archived, deleted, a bad link) is not selected.
        const preset = customerId !== null && list.some((c) => c.id === customerId);
        if (!preset) setCustomerId(null);
        // Start where the typing starts: the customer, or the amount when the customer is preset.
        requestAnimationFrame(() => (preset ? amountRef.current : customerRef.current)?.focus());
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
  /** aria-describedby from the ids that are present. */
  const describe = (...list: (string | false | undefined)[]) => list.filter(Boolean).join(" ") || undefined;

  /** After a failed check, put the cursor where the first fix is needed. */
  function focusFirstInvalid() {
    requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  }

  /** Ctrl/⌘+Enter from any field (textareas included) does what Enter does in a single-line field. */
  function onFormKeyDown(e: KeyboardEvent<HTMLFormElement>) {
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || busy !== null) return;
    e.preventDefault();
    formRef.current?.requestSubmit();
  }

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
    focusFirstInvalid();
  }

  async function preview() {
    if (!validateHere()) return focusFirstInvalid();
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
    if (!validateHere()) return focusFirstInvalid();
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
        setResponseLost(true);
        setFormError("לא התקבלה תשובה מהשרת, ולכן לא ידוע אם הקבלה הופקה. אפשר ללחוץ שוב על „הפקת קבלה”: אם היא כבר הופקה, תוצג הקבלה הקיימת ולא תופק נוספת.");
      } else if (e.body?.error === "token_conflict" && e.body.fields?.receiptId) {
        setErrors({});
        setFormError(e.message);
        navigate(`/receipts/${e.body.fields.receiptId}`);
      } else if (e.body?.error === "data_inconsistent") {
        integrity.reload(); // the banner and the blocked notice below take over
        showError(err);
      } else {
        showError(err);
      }
    } finally {
      issuing.current = false;
      setBusy(null);
    }
  }

  if (integrity.blocked) {
    return (
      <div className="page">
        <header className="page-header">
          <h1>קבלה חדשה</h1>
        </header>
        <div className="notice notice-error" role="alert">
          <div>
            <strong>אי אפשר להפיק קבלה כעת: הנתונים אינם עקביים.</strong> {integrity.integrity?.blockReasons.join(" ")} שום קובץ לא
            הוזז ולא נמחק, ושום מספר לא נצרך. ההפקה תתאפשר שוב מאליה אחרי שהנתונים ישוחזרו מגיבוי.{" "}
            <Link to="/integrity">
              <strong>להנחיות השחזור</strong>
            </Link>
          </div>
        </div>
      </div>
    );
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

  const customerErrorId = `${ids.customer}-error`;
  const amountErrorId = `${ids.amount}-error`;
  const descriptionNoteId = `${ids.description}-note`;
  const descriptionErrorId = `${ids.description}-error`;
  const noteNoteId = `${ids.note}-note`;
  const noteErrorId = `${ids.note}-error`;
  const paymentTitleId = `${ids.payment}-title`;
  const paymentNoteId = `${ids.payment}-note`;
  const showPrefilled = prefilled && !paymentTouched;

  return (
    <div className="page nr-page">
      <header className="page-header">
        <h1>קבלה חדשה</h1>
      </header>

      <form ref={formRef} onSubmit={startIssue} onKeyDown={onFormKeyDown} noValidate className="nr-layout">
        <div className="card nr-form">
          {/* Who and how much: the two inputs every receipt starts with. */}
          <section className="nr-section nr-hero">
            <div className="field">
              <div className="nr-label-row nr-label-row-start">
                <label htmlFor={ids.customer}>
                  לקוח<span className="required"> *</span>
                </label>
                <button type="button" className="link-button nr-add-customer" onClick={() => setNewCustomerOpen(true)}>
                  + לקוח חדש
                </button>
              </div>
              <select
                id={ids.customer}
                ref={customerRef}
                className="input nr-customer"
                value={customerId ?? ""}
                disabled={!customers}
                aria-required="true"
                aria-invalid={errors.customerId ? true : undefined}
                aria-describedby={describe(errors.customerId && customerErrorId)}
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
                <span id={customerErrorId} className="field-error" role="alert">
                  {errors.customerId}
                </span>
              )}
            </div>

            <div className="field">
              <div className="nr-label-row">
                <label htmlFor={ids.amount}>
                  סכום<span className="required"> *</span>
                </label>
              </div>
              <div className="nr-amount">
                <input
                  id={ids.amount}
                  ref={amountRef}
                  className="input ltr"
                  inputMode="decimal"
                  placeholder="0.00"
                  autoComplete="off"
                  value={amount}
                  aria-required="true"
                  aria-invalid={errors.amountAgorot ? true : undefined}
                  aria-describedby={describe(errors.amountAgorot && amountErrorId)}
                  onChange={(e) => (setAmount(e.target.value), clear("amountAgorot"))}
                  onBlur={() => amountValid && setAmount(amountText(amountAgorot!))}
                />
                <span className="nr-currency" aria-hidden="true">
                  ₪
                </span>
              </div>
              {errors.amountAgorot && (
                <span id={amountErrorId} className="field-error" role="alert">
                  {errors.amountAgorot}
                </span>
              )}
            </div>
          </section>

          <section className="nr-section nr-row">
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
              <div className="nr-label-row">
                <label htmlFor={ids.description}>תיאור</label>
                <span id={descriptionNoteId} className="nr-note">
                  מודפס בקבלה, בשורת „הערות”
                </span>
              </div>
              <textarea
                id={ids.description}
                className="input nr-textarea"
                rows={1}
                maxLength={500}
                placeholder="למשל: אימונים חודש ספטמבר"
                value={description}
                aria-invalid={errors.description ? true : undefined}
                aria-describedby={describe(descriptionNoteId, errors.description && descriptionErrorId)}
                onChange={(e) => (setDescription(e.target.value), clear("description"))}
              />
              {errors.description && (
                <span id={descriptionErrorId} className="field-error" role="alert">
                  {errors.description}
                </span>
              )}
            </div>
          </section>

          <section className="nr-section" aria-labelledby={paymentTitleId}>
            <div className="nr-section-head">
              <h2 id={paymentTitleId} className="nr-section-title">
                אמצעי תשלום
              </h2>
              {(showPrefilled || fields.length > 0) && (
                <span id={paymentNoteId} className="nr-note" role="status">
                  {showPrefilled ? "הושלם מהקבלה האחרונה של הלקוח" : "הפרטים רשות ומודפסים כפי שהוזנו"}
                </span>
              )}
            </div>
            {/* Native radios: one Tab stop, arrow keys move and select, the browser handles RTL. */}
            <div
              className="nr-methods"
              role="radiogroup"
              aria-labelledby={paymentTitleId}
              aria-describedby={describe((showPrefilled || fields.length > 0) && paymentNoteId)}
            >
              {PAYMENT_METHODS.map((m) => (
                <label key={m} className="nr-method">
                  <input
                    type="radio"
                    name={`${ids.payment}-method`}
                    value={m}
                    checked={method === m}
                    onChange={() => (setMethod(m), setPaymentTouched(true), clear("paymentMethod"))}
                  />
                  <span>{PAYMENT_METHOD_DEFS[m].label}</span>
                </label>
              ))}
            </div>

            {/* Only the fields this method uses; cash has none. */}
            {fields.length > 0 && (
              <div className={`nr-payment-fields${fields.length === 1 ? (fields[0]?.multiline ? " is-wide" : " is-single") : ""}`}>
                {fields.map(({ field, label, multiline }) => {
                  const key = FIELD_KEYS[field];
                  const id = `${ids.payment}-${field}`;
                  const errorId = `${id}-error`;
                  const common = {
                    id,
                    value: payment[field],
                    "aria-invalid": errors[key] ? true : undefined,
                    "aria-describedby": describe(errors[key] && errorId),
                    onChange: (e: { target: { value: string } }) => (
                      setPayment((p) => ({ ...p, [field]: e.target.value })), setPaymentTouched(true), clear(key)
                    ),
                  };
                  return (
                    <div key={field} className="field">
                      <label htmlFor={id}>{label}</label>
                      {multiline ? (
                        <textarea {...common} className="input nr-textarea" rows={1} maxLength={200} />
                      ) : (
                        <input
                          {...common}
                          className="input ltr"
                          autoComplete="off"
                          inputMode={field === "bank_code" || field === "branch" ? "numeric" : undefined}
                          maxLength={field === "payment_reference" ? 200 : 30}
                        />
                      )}
                      {errors[key] && (
                        <span id={errorId} className="field-error" role="alert">
                          {errors[key]}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="nr-section nr-section-quiet">
            {noteOpen || internalNote ? (
              <div className="field">
                <div className="nr-label-row">
                  <label htmlFor={ids.note}>הערה פרטית</label>
                  <span id={noteNoteId} className="nr-note">
                    לא מודפסת · לא ניתנת לשינוי אחרי ההפקה
                  </span>
                </div>
                <textarea
                  id={ids.note}
                  ref={noteRef}
                  className="input nr-textarea"
                  rows={2}
                  maxLength={1000}
                  value={internalNote}
                  aria-invalid={errors.internalNote ? true : undefined}
                  aria-describedby={describe(noteNoteId, errors.internalNote && noteErrorId)}
                  onChange={(e) => (setInternalNote(e.target.value), clear("internalNote"))}
                />
                {errors.internalNote && (
                  <span id={noteErrorId} className="field-error" role="alert">
                    {errors.internalNote}
                  </span>
                )}
              </div>
            ) : (
              <button type="button" className="link-button nr-disclosure" aria-expanded="false" onClick={() => setNoteOpen(true)}>
                + הערה פרטית <span className="muted">(לא מודפסת בקבלה)</span>
              </button>
            )}
          </section>
        </div>

        <aside className="nr-aside" aria-label="סיכום והפקה">
          <div className="card nr-summary">
            <div className="nr-sum-head">
              <span className="nr-sum-label">סכום הקבלה</span>
              <span className={amountValid ? "nr-sum-amount" : "nr-sum-amount is-empty"}>
                <bdi dir="ltr">{amountValid ? formatMoney(amountAgorot!) : "₪ 0.00"}</bdi>
              </span>
              <span className={customer ? "nr-sum-customer" : "nr-sum-customer is-empty"}>
                {customer ? <bdi>{customer.name}</bdi> : "לא נבחר לקוח"}
              </span>
            </div>

            <dl className="nr-sum-list">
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
              <div className="notice notice-error nr-error" role="alert">
                {formError}
              </div>
            )}

            <div className="nr-actions">
              <button type="submit" className="btn btn-primary nr-issue" disabled={busy !== null} aria-keyshortcuts="Control+Enter">
                {busy === "check" ? "בודק…" : "הפקת קבלה"}
              </button>
              <button type="button" className="btn nr-preview" onClick={() => void preview()} disabled={busy !== null}>
                {busy === "preview" ? (
                  "מכין טיוטה…"
                ) : (
                  <>
                    תצוגה מקדימה
                    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 4h6v6M20 4l-8.5 8.5M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
                    </svg>
                  </>
                )}
              </button>
            </div>
            <p className="nr-sum-foot">
              טיוטה בלשונית חדשה · אינה צורכת מספר.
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

      <IssueDialog
        check={confirm}
        retry={responseLost}
        busy={busy === "issue"}
        onCancel={() => setConfirm(null)}
        onConfirm={() => void issue()}
      />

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
  retry,
  busy,
  onCancel,
  onConfirm,
}: {
  check: ReceiptCheck | null;
  /** A previous attempt from this form got no answer and may already have issued the receipt. */
  retry: boolean;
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
            <h2 id="issue-title">{retry ? "לנסות שוב להפיק את הקבלה?" : "להפיק את הקבלה?"}</h2>
            {retry && (
              <div className="notice notice-info" role="status">
                הניסיון הקודם לא קיבל תשובה מהשרת. אם הקבלה כבר הופקה בו, תוצג הקבלה הקיימת ולא תופק קבלה נוספת. אם לא,
                היא תופק עכשיו.
              </div>
            )}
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
                  <bdi>{check.nextNumber}</bdi>{" "}
                  <span className="muted">{retry ? "(רק אם הקבלה לא הופקה בניסיון הקודם)" : "(יוקצה בהפקה)"}</span>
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
