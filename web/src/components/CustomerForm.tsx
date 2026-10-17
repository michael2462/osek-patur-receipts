import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Customer, CustomerInput, CustomerMatch } from "../../../shared/api-types";
import { parseMoney } from "../../../shared/format";
import { israeliIdWarning } from "../../../shared/validation";
import { api, ApiFailure } from "../api";
import { Field, TextAreaField } from "./Field";

interface FormState {
  name: string;
  taxId: string;
  email: string;
  phone: string;
  address: string;
  notes: string;
  rate: string;
}

const EMPTY: FormState = { name: "", taxId: "", email: "", phone: "", address: "", notes: "", rate: "" };

function fromCustomer(c: Customer): FormState {
  return {
    name: c.name,
    taxId: c.taxId ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    address: c.address ?? "",
    notes: c.notes ?? "",
    rate: c.hourlyRateAgorot === null ? "" : String(c.hourlyRateAgorot / 100),
  };
}

interface CustomerFormProps {
  /** Omit to create a new customer. */
  customer?: Customer;
  onSaved: (customer: Customer) => void;
  onCancel?: () => void;
  /** Lets the caller offer "use this one instead" for a same/similar existing customer. */
  onUseExisting?: (match: CustomerMatch) => void;
  autoFocus?: boolean;
}

/**
 * Create/edit form used on the customer page and in the new-customer dialog (which the receipt flow
 * will reuse). Only the name is required. A same or similar name shows a warning but never blocks.
 */
export function CustomerForm({ customer, onSaved, onCancel, onUseExisting, autoFocus }: CustomerFormProps) {
  const [form, setForm] = useState<FormState>(() => (customer ? fromCustomer(customer) : EMPTY));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [matches, setMatches] = useState<{ name: string; list: CustomerMatch[] }>({ name: "", list: [] });
  const checkSeq = useRef(0);

  const name = form.name.trim();
  // Editing without renaming shouldn't warn about names that already existed.
  const needsCheck = name !== "" && name !== customer?.name;
  const warning = needsCheck && matches.name === name ? matches.list : [];
  const dirty = !customer || (Object.keys(form) as (keyof FormState)[]).some((k) => form[k] !== fromCustomer(customer)[k]);

  async function checkName(value: string): Promise<CustomerMatch[]> {
    const seq = ++checkSeq.current;
    const list = await api.similarCustomers(value, customer?.id).catch(() => []);
    if (seq === checkSeq.current) setMatches({ name: value, list });
    return list;
  }

  useEffect(() => {
    if (!needsCheck) return;
    const t = setTimeout(() => void checkName(name), 300);
    return () => clearTimeout(t);
  }, [name, needsCheck]);

  const set = (key: keyof FormState, value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key === "rate" ? "hourlyRateAgorot" : key]: "" }));
    setFormError(null);
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const rate = form.rate.trim() ? parseMoney(form.rate) : null;
    if (form.rate.trim() && rate === null) {
      setErrors((x) => ({ ...x, hourlyRateAgorot: "תעריף לא תקין" }));
      return;
    }
    // If the duplicate check hasn't caught up with the name yet, run it now and show any warning first.
    if (needsCheck && matches.name !== name) {
      const found = await checkName(name);
      if (found.length) return;
    }

    const input: CustomerInput = {
      name: form.name,
      taxId: form.taxId || null,
      email: form.email || null,
      phone: form.phone || null,
      address: form.address || null,
      notes: form.notes || null,
      hourlyRateAgorot: rate,
    };
    setSaving(true);
    try {
      const saved = customer ? await api.updateCustomer(customer.id, input) : await api.createCustomer(input);
      onSaved(saved);
    } catch (err) {
      const f = err as ApiFailure;
      setErrors(f.body?.fields ?? {});
      setFormError(f.message);
    } finally {
      setSaving(false);
    }
  }

  const sameName = warning.some((m) => m.kind === "same");

  return (
    <form onSubmit={onSubmit} noValidate>
      <div className="card-body form-grid">
        <div className="span-2">
          <Field
            label="שם הלקוח"
            required
            value={form.name}
            onChange={(e) => set("name", e.target.value)}
            error={errors.name}
            hint="כפי שיופיע בקבלה"
            autoFocus={autoFocus}
            maxLength={120}
          />
        </div>

        {warning.length > 0 && (
          <div className="notice notice-warning span-2" role="status">
            <div>
              <strong>{sameName ? "כבר קיים לקוח בשם הזה." : "קיים לקוח בשם דומה."}</strong> אפשר לשמור בכל זאת;
              הלקוחות לא יאוחדו.
              <ul className="match-list">
                {warning.map((m) => (
                  <li key={m.id}>
                    <bdi>{m.name}</bdi>
                    {m.archived && <span className="badge">בארכיון</span>}
                    {onUseExisting && (
                      <button type="button" className="link-button" onClick={() => onUseExisting(m)}>
                        {m.archived ? "פתיחה" : "בחירה בלקוח הזה"}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <Field
          label="טלפון"
          ltr
          type="tel"
          value={form.phone}
          onChange={(e) => set("phone", e.target.value)}
          error={errors.phone}
          autoComplete="off"
        />
        <Field
          label="אימייל"
          ltr
          type="email"
          value={form.email}
          onChange={(e) => set("email", e.target.value)}
          error={errors.email}
          autoComplete="off"
        />
        <Field
          label="מספר מזהה"
          ltr
          value={form.taxId}
          onChange={(e) => set("taxId", e.target.value)}
          error={errors.taxId}
          warning={israeliIdWarning(form.taxId)}
          hint="ת.ז., ח.פ. או מזהה זר. לא מודפס בקבלה."
          maxLength={30}
        />
        <Field
          label="תעריף שעתי (₪)"
          ltr
          inputMode="decimal"
          value={form.rate}
          onChange={(e) => set("rate", e.target.value)}
          error={errors.hourlyRateAgorot}
          hint="ברירת מחדל לרישום שעות"
          placeholder="60"
        />
        <div className="span-2">
          <Field
            label="כתובת"
            value={form.address}
            onChange={(e) => set("address", e.target.value)}
            error={errors.address}
            maxLength={200}
          />
        </div>
        <div className="span-2">
          <TextAreaField
            label="הערות"
            value={form.notes}
            onChange={(e) => set("notes", e.target.value)}
            error={errors.notes}
            hint="פרטיות. לא מודפסות בשום מסמך."
            maxLength={2000}
          />
        </div>
      </div>

      <div className="card-footer">
        {formError && (
          <span className="status-text error" role="status">
            {formError}
          </span>
        )}
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel} disabled={saving}>
            ביטול
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={saving || !dirty || !name}>
          {saving ? "שומר…" : warning.length ? "שמירה בכל זאת" : customer ? "שמירה" : "יצירת לקוח"}
        </button>
      </div>
    </form>
  );
}
