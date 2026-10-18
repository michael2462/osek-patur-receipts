import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { Customer, SameDayInfo, WorkEntry, WorkEntryInput } from "../../../shared/api-types";
import { formatDate, formatMoney, parseMoney, todayInIsrael } from "../../../shared/format";
import { entryAmountAgorot, formatHours, parseHours } from "../../../shared/hours";
import { api, ApiFailure } from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { Field } from "./Field";
import { DateField } from "./DateField";

const LAST_CUSTOMER_KEY = "hours.lastCustomerId";

function rememberCustomer(id: number) {
  try {
    localStorage.setItem(LAST_CUSTOMER_KEY, String(id));
  } catch {
    /* storage unavailable: just don't remember */
  }
}

function lastCustomer(): number | null {
  try {
    return Number(localStorage.getItem(LAST_CUSTOMER_KEY)) || null;
  } catch {
    return null;
  }
}

const rateText = (agorot: number | null) => (agorot === null ? "" : String(agorot / 100));

interface WorkEntryDialogProps {
  open: boolean;
  /** Edit this entry; omit to add a new one. */
  entry?: WorkEntry | null;
  /** Preselected customer for a new entry (e.g. the active customer filter). */
  defaultCustomerId?: number | null;
  onClose: () => void;
  /** Called after every successful save or delete, so the caller can refresh. */
  onChanged: () => void;
}

export function WorkEntryDialog({ open, entry, defaultCustomerId, onClose, onChanged }: WorkEntryDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="dialog dialog-wide"
      onCancel={(e) => (e.preventDefault(), onClose())}
      aria-labelledby="work-entry-title"
    >
      <div className="dialog-header">
        <h2 id="work-entry-title">{entry ? "עריכת רישום שעות" : "רישום שעות"}</h2>
      </div>
      {/* Remounted on each open so it starts from fresh values. */}
      {open && <EntryForm entry={entry ?? null} defaultCustomerId={defaultCustomerId ?? null} onClose={onClose} onChanged={onChanged} />}
    </dialog>
  );
}

function EntryForm({
  entry,
  defaultCustomerId,
  onClose,
  onChanged,
}: {
  entry: WorkEntry | null;
  defaultCustomerId: number | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const selectId = useId();
  const hoursRef = useRef<HTMLInputElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [date, setDate] = useState(entry?.workDate ?? todayInIsrael());
  const [customerId, setCustomerId] = useState<number | null>(entry?.customerId ?? null);
  const [hours, setHours] = useState(entry ? formatHours(entry.minutes) : "");
  const [rate, setRate] = useState(entry ? rateText(entry.hourlyRateAgorot) : "");
  const [rateTouched, setRateTouched] = useState(!!entry);
  const [description, setDescription] = useState(entry?.description ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [sameDay, setSameDay] = useState<SameDayInfo | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Active customers only; an archived customer appears only on its own existing entry.
  useEffect(() => {
    api
      .listCustomers("active")
      .then((list) => {
        setCustomers(list);
        if (entry) return;
        const preferred = [defaultCustomerId, lastCustomer()].find((id) => id && list.some((c) => c.id === id));
        const initial = preferred ?? (list.length === 1 ? list[0]!.id : null);
        if (initial) chooseCustomer(initial, list);
      })
      .catch((e: ApiFailure) => setFormError(e.message));
  }, []);

  // Once the picker is enabled: start on it if no customer was preselected.
  const loaded = customers !== null;
  useEffect(() => {
    if (loaded && !entry && !customerId) selectRef.current?.focus();
    // Only when the list first arrives; later changes are the user's own.
  }, [loaded]);

  function chooseCustomer(id: number | null, list = customers ?? []) {
    setCustomerId(id);
    setErrors((e) => ({ ...e, customerId: "" }));
    const c = list.find((x) => x.id === id);
    // The customer's default rate is copied in unless the rate was typed by hand.
    if (!rateTouched) setRate(rateText(c?.hourlyRateAgorot ?? null));
    if (id) setTimeout(() => hoursRef.current?.focus(), 0);
  }

  // Gentle note when the same customer already has hours that day (never blocks).
  useEffect(() => {
    if (!customerId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return setSameDay(null);
    let live = true;
    api
      .sameDay(customerId, date, entry?.id)
      .then((info) => live && setSameDay(info.entryCount ? info : null))
      .catch(() => live && setSameDay(null));
    return () => {
      live = false;
    };
  }, [customerId, date, entry?.id, savedNote]);

  const minutes = parseHours(hours);
  const rateAgorot = rate.trim() ? parseMoney(rate) : null;
  const customer = customers?.find((c) => c.id === customerId);
  const archivedOwn = entry && entry.customerArchived && entry.customerId === customerId;

  async function save(addAnother: boolean) {
    const errs: Record<string, string> = {};
    if (!customerId) errs.customerId = "יש לבחור לקוח";
    if (minutes === null) errs.minutes = hours.trim() ? "למשל 8, 7.5 או 7:30 (עד 24 שעות)" : "יש להזין שעות";
    if (rate.trim() && rateAgorot === null) errs.hourlyRateAgorot = "תעריף לא תקין";
    if (Object.keys(errs).length) return setErrors(errs);

    const input: WorkEntryInput = {
      workDate: date,
      customerId: customerId!,
      minutes: minutes!,
      description: description.trim() || null,
      hourlyRateAgorot: rateAgorot,
    };
    setSaving(true);
    setFormError(null);
    try {
      if (entry) await api.updateWorkEntry(entry.id, input);
      else await api.createWorkEntry(input);
      rememberCustomer(customerId!);
      onChanged();
      if (addAnother) {
        setSavedNote(`נשמר: ${formatHours(minutes!)} ש׳ ב־${formatDate(date)}`);
        setHours("");
        setDescription("");
        setErrors({});
        hoursRef.current?.focus();
      } else {
        onClose();
      }
    } catch (err) {
      const f = err as ApiFailure;
      setErrors(f.body?.fields ?? {});
      setFormError(f.message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setSaving(true);
    try {
      await api.deleteWorkEntry(entry!.id);
      onChanged();
      onClose();
    } catch (err) {
      setFormError((err as ApiFailure).message);
      setConfirmDelete(false);
    } finally {
      setSaving(false);
    }
  }

  const onSubmit = (e: FormEvent) => (e.preventDefault(), void save(false));

  if (customers && customers.length === 0 && !entry) {
    return (
      <div className="dialog-body">
        <p>אין לקוחות פעילים. כדי לרשום שעות יש להוסיף לקוח קודם.</p>
        <div className="actions">
          <Link to="/customers" className="btn btn-primary" onClick={onClose}>
            ללקוחות
          </Link>
          <button type="button" className="btn" onClick={onClose}>
            סגירה
          </button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <div className="card-body form-grid">
        <DateField
          label="תאריך"
          required
          shortcuts
          value={date}
          max={todayInIsrael()}
          onChange={(iso) => (setDate(iso), setErrors((x) => ({ ...x, workDate: "" })))}
          error={errors.workDate}
        />

        <div className="field">
          <label htmlFor={selectId}>
            לקוח<span className="required"> *</span>
          </label>
          <select
            id={selectId}
            ref={selectRef}
            className="input"
            value={customerId ?? ""}
            onChange={(e) => chooseCustomer(e.target.value ? Number(e.target.value) : null)}
            aria-invalid={errors.customerId ? true : undefined}
            disabled={!customers}
          >
            <option value="">בחירת לקוח…</option>
            {archivedOwn && (
              <option value={entry.customerId} disabled>
                {entry.customerName} (בארכיון)
              </option>
            )}
            {customers?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {errors.customerId ? (
            <span className="field-error" role="alert">
              {errors.customerId}
            </span>
          ) : archivedOwn ? (
            <span className="field-hint">הלקוח בארכיון. אפשר לתקן את הרישום, אבל לא להעביר אליו רישומים חדשים.</span>
          ) : null}
        </div>

        <Field
          ref={hoursRef}
          label="שעות"
          required
          ltr
          placeholder="7:30"
          hint="למשל 8, 7.5 או 7:30"
          value={hours}
          onChange={(e) => (setHours(e.target.value), setErrors((x) => ({ ...x, minutes: "" })), setSavedNote(null))}
          error={errors.minutes}
          autoComplete="off"
        />

        <Field
          label="תעריף לשעה (₪)"
          ltr
          inputMode="decimal"
          value={rate}
          onChange={(e) => (setRate(e.target.value), setRateTouched(true), setErrors((x) => ({ ...x, hourlyRateAgorot: "" })))}
          error={errors.hourlyRateAgorot}
          hint={
            customer?.hourlyRateAgorot != null
              ? `ברירת המחדל של הלקוח: ${formatMoney(customer.hourlyRateAgorot)}`
              : "לא חובה"
          }
          autoComplete="off"
        />

        <div className="span-2">
          <Field
            label="תיאור"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            error={errors.description}
            maxLength={500}
            placeholder="לא חובה"
          />
        </div>

        {sameDay && (
          <p className="field-hint span-2" role="status">
            כבר רשומות ללקוח הזה {formatHours(sameDay.minutes)} ש׳ בתאריך הזה
            {sameDay.entryCount > 1 ? ` (${sameDay.entryCount} רישומים)` : ""}. הרישום יישמר בנפרד.
          </p>
        )}

        <div className="entry-preview span-2" aria-live="polite">
          {minutes !== null && rateAgorot !== null ? (
            <>
              <bdi>{formatHours(minutes)}</bdi> ש׳ × <bdi dir="ltr">{formatMoney(rateAgorot)}</bdi> ={" "}
              <strong>
                <bdi dir="ltr">{formatMoney(entryAmountAgorot(minutes, rateAgorot))}</bdi>
              </strong>
            </>
          ) : minutes !== null ? (
            <>
              <bdi>{formatHours(minutes)}</bdi> ש׳ · ללא תעריף
            </>
          ) : (
            <span className="muted">הסכום יחושב לפי השעות והתעריף</span>
          )}
        </div>
      </div>

      <div className="card-footer">
        {entry && !entry.everBilled && (
          <button
            type="button"
            className="btn btn-ghost btn-danger footer-start"
            disabled={saving}
            onClick={() => setConfirmDelete(true)}
          >
            מחיקה
          </button>
        )}
        {(formError || savedNote) && (
          <span className={`status-text ${formError ? "error" : "ok"}`} role="status">
            {formError ?? savedNote}
          </span>
        )}
        <button type="button" className="btn" onClick={onClose} disabled={saving}>
          {savedNote ? "סיום" : "ביטול"}
        </button>
        {!entry && (
          <button type="button" className="btn" onClick={() => void save(true)} disabled={saving}>
            שמירה והוספת עוד
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? "שומר…" : "שמירה"}
        </button>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="למחוק את הרישום?"
        confirmLabel="מחיקה"
        busy={saving}
        onConfirm={() => void remove()}
        onCancel={() => setConfirmDelete(false)}
      >
        {entry && (
          <>
            <bdi>{formatHours(entry.minutes)}</bdi> ש׳ ל־<bdi>{entry.customerName}</bdi> בתאריך{" "}
            <bdi>{formatDate(entry.workDate)}</bdi>. אי אפשר לבטל את המחיקה.
          </>
        )}
      </ConfirmDialog>
    </form>
  );
}
