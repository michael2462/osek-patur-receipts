import { useId, type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes } from "react";

interface FieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "id"> {
  label: string;
  required?: boolean;
  hint?: ReactNode;
  error?: string;
  /** Advisory message shown in place of the hint; never blocks saving. */
  warning?: string | null;
  /** Typed left-to-right (emails, phones, numbers) while staying aligned to the RTL start edge. */
  ltr?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function Field({ label, required, hint, error, warning, ltr, className, ...input }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const note = error ? null : (warning ?? hint);
  const describedBy = [note ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;

  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        {required && <span className="required"> *</span>}
      </label>
      <input
        id={id}
        className={["input", ltr ? "ltr" : "", className ?? ""].join(" ").trim()}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        required={required}
        {...input}
      />
      {note && (
        <span id={hintId} className={warning ? "field-warning" : "field-hint"} role={warning ? "status" : undefined}>
          {note}
        </span>
      )}
      {error && (
        <span id={errorId} className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

interface TextAreaFieldProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id"> {
  label: string;
  hint?: ReactNode;
  error?: string;
}

export function TextAreaField({ label, hint, error, className, ...textarea }: TextAreaFieldProps) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        className={["input", className ?? ""].join(" ").trim()}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        rows={3}
        {...textarea}
      />
      {hint && !error && (
        <span id={`${id}-hint`} className="field-hint">
          {hint}
        </span>
      )}
      {error && (
        <span id={`${id}-error`} className="field-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
