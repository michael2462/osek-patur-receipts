import { useEffect, useId, useRef, useState } from "react";
import { addDays, formatDate, parseDisplayDate, todayInIsrael } from "../../../shared/format";
import "./DateField.css";

interface DateFieldProps {
  label: string;
  /** 'YYYY-MM-DD', or "" while what was typed isn't a valid date. */
  value: string;
  onChange: (iso: string) => void;
  required?: boolean;
  /** Latest date the calendar offers, 'YYYY-MM-DD'. */
  max?: string;
  error?: string;
  hint?: string;
  /** "היום" / "אתמול" one-click shortcuts. */
  shortcuts?: boolean;
}

/**
 * Dates typed and shown as DD/MM/YYYY whatever the browser's locale (a native date input follows the
 * OS locale, so it may show MM/DD). The calendar button opens the browser's own date picker.
 */
export function DateField({ label, value, onChange, required, max, error, hint, shortcuts }: DateFieldProps) {
  const id = useId();
  const pickerRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(value ? formatDate(value) : "");
  const [editing, setEditing] = useState(false);
  const today = todayInIsrael();
  const yesterday = addDays(today, -1);

  // Follow changes made from outside (shortcuts, the calendar, prefill) without fighting the typing.
  useEffect(() => {
    if (value && parseDisplayDate(text) !== value) setText(formatDate(value));
  }, [value]); // `text` deliberately left out: typing must not be overwritten

  const typedInvalid = !editing && text.trim() !== "" && parseDisplayDate(text) === null;
  const shownError = error || (typedInvalid ? "תאריך לא תקין. למשל 18/10/2026" : undefined);
  const describedBy = shownError ? `${id}-error` : hint ? `${id}-hint` : undefined;

  function type(next: string) {
    setText(next);
    onChange(parseDisplayDate(next) ?? "");
  }

  function openPicker() {
    const picker = pickerRef.current;
    if (!picker) return;
    try {
      picker.showPicker();
    } catch {
      picker.focus();
    }
  }

  return (
    <div className="field date-field">
      <label htmlFor={id} className="df-label">
        {label}
        {required && <span className="required"> *</span>}
      </label>
      <div className="df-control">
        <input
          id={id}
          className="input ltr"
          inputMode="numeric"
          placeholder="DD/MM/YYYY"
          autoComplete="off"
          value={text}
          required={required}
          aria-invalid={shownError ? true : undefined}
          aria-describedby={describedBy}
          onFocus={() => setEditing(true)}
          onBlur={() => {
            setEditing(false);
            const iso = parseDisplayDate(text);
            if (iso) setText(formatDate(iso));
          }}
          onChange={(e) => type(e.target.value)}
        />
        <button type="button" className="df-button" aria-label={`${label}: בחירה מלוח שנה`} onClick={openPicker}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <rect x="3.5" y="5" width="17" height="15" rx="2.5" />
            <path d="M3.5 10h17M8 3v4M16 3v4" />
          </svg>
        </button>
        {/* The browser's native picker, opened by the button; never shown or focused by itself. */}
        <input
          ref={pickerRef}
          type="date"
          className="df-picker-anchor"
          tabIndex={-1}
          aria-hidden="true"
          value={value}
          max={max}
          onChange={(e) => e.target.value && onChange(e.target.value)}
        />
      </div>
      {/* After the input in tab order; shown beside the label. */}
      {shortcuts && (
        <span className="df-shortcuts" role="group" aria-label={`${label}: קיצורים`}>
          <button type="button" className="df-chip" aria-pressed={value === today} onClick={() => onChange(today)}>
            היום
          </button>
          <button type="button" className="df-chip" aria-pressed={value === yesterday} onClick={() => onChange(yesterday)}>
            אתמול
          </button>
        </span>
      )}
      {shownError ? (
        <span id={`${id}-error`} className="field-error df-message" role="alert">
          {shownError}
        </span>
      ) : hint ? (
        <span id={`${id}-hint`} className="field-hint df-message">
          {hint}
        </span>
      ) : null}
    </div>
  );
}
