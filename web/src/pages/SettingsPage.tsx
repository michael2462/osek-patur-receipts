import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CustomerLabel, Settings, SettingsField, SettingsInput } from "../../../shared/api-types";
import { Link } from "react-router-dom";
import { api, ApiFailure, assetUrl } from "../api";
import { useSettings } from "../settings-context";
import { useIntegrity } from "../integrity-context";
import { Field } from "../components/Field";
import { ConfirmDialog } from "../components/ConfirmDialog";

const FIELD_LABELS: Record<SettingsField, string> = {
  businessName: "שם העסק",
  idLabel: "סוג עוסק",
  businessId: "מספר עוסק",
  email: "אימייל",
};

function toInput(s: Settings): SettingsInput {
  return {
    businessName: s.businessName,
    idLabel: s.idLabel,
    businessId: s.businessId,
    email: s.email,
    phone: s.phone ?? "",
    customerLabel: s.customerLabel,
  };
}

export function SettingsPage() {
  const { settings, error } = useSettings();

  if (error) return <div className="page"><div className="notice notice-error">{error}</div></div>;
  if (!settings) return <div className="page" aria-busy="true" />;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>הגדרות</h1>
          <p>שינויים חלים על קבלות חדשות בלבד. קבלה שהופקה נשמרת כקובץ PDF סופי ואינה משתנה.</p>
        </div>
      </header>

      {settings.missing.length > 0 && (
        <div className="notice notice-info" role="status">
          כדי להפיק קבלות יש להשלים: {settings.missing.map((f) => FIELD_LABELS[f]).join(", ")}.
        </div>
      )}

      <BusinessForm settings={settings} />
      <AssetsCard settings={settings} />
      <TemplateCard />
      <CounterCard settings={settings} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

function BusinessForm({ settings }: { settings: Settings }) {
  const { setSettings } = useSettings();
  const [form, setForm] = useState<SettingsInput>(() => toInput(settings));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const saved = toInput(settings);
  const dirty = (Object.keys(form) as (keyof SettingsInput)[]).some((k) => (form[k] ?? "") !== (saved[k] ?? ""));

  const set = <K extends keyof SettingsInput>(key: K, value: SettingsInput[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: "" }));
    setStatus(null);
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setStatus(null);
    try {
      const next = await api.saveSettings({ ...form, phone: form.phone?.trim() || null });
      setSettings(next);
      setForm(toInput(next));
      setErrors({});
      setStatus({ kind: "ok", text: "נשמר" });
    } catch (err) {
      const f = err as ApiFailure;
      setErrors(f.body?.fields ?? {});
      setStatus({ kind: "error", text: f.message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="card">
      <div className="card-header">
        <h2>פרטי העסק</h2>
        <p>מופיעים בראש כל קבלה חדשה.</p>
      </div>
      <div className="card-body form-grid">
        <Field
          label="שם העסק"
          required
          value={form.businessName}
          onChange={(e) => set("businessName", e.target.value)}
          error={errors.businessName}
          hint="כפי שיופיע בקבלה"
          autoComplete="organization"
        />
        <Field
          label="סוג עוסק"
          required
          value={form.idLabel}
          onChange={(e) => set("idLabel", e.target.value)}
          error={errors.idLabel}
          hint="מודפס לפני המספר, לדוגמה: עוסק פטור"
        />
        <Field
          label="מספר עוסק"
          required
          ltr
          inputMode="numeric"
          maxLength={9}
          value={form.businessId}
          onChange={(e) => set("businessId", e.target.value.replace(/\D/g, ""))}
          error={errors.businessId}
          hint="9 ספרות"
        />
        <Field
          label="אימייל"
          required
          ltr
          type="email"
          value={form.email}
          onChange={(e) => set("email", e.target.value)}
          error={errors.email}
          autoComplete="email"
        />
        <Field
          label="טלפון"
          ltr
          type="tel"
          value={form.phone ?? ""}
          onChange={(e) => set("phone", e.target.value)}
          error={errors.phone}
          hint="לא חובה"
          autoComplete="tel"
        />
      </div>

      <div className="card-body" style={{ borderTop: "1px solid var(--divider)" }}>
        <div className="field">
          <span className="field-label" id="customer-label-title">
            כותרת הלקוח בקבלה
          </span>
          <div className="segmented" role="group" aria-labelledby="customer-label-title">
            {(["עבור", "לכבוד"] as CustomerLabel[]).map((l) => (
              <button key={l} type="button" aria-pressed={form.customerLabel === l} onClick={() => set("customerLabel", l)}>
                {l}:
              </button>
            ))}
          </div>
          <span className="field-hint">מספר ח.פ./ת.ז. של הלקוח נשמר בכרטיס הלקוח ואינו מודפס בקבלה.</span>
        </div>
      </div>

      <div className="card-footer">
        {status && (
          <span className={`status-text ${status.kind}`} role="status">
            {status.text}
          </span>
        )}
        <button type="submit" className="btn btn-primary" disabled={!dirty || saving}>
          {saving ? "שומר…" : "שמירה"}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------

function AssetsCard({ settings }: { settings: Settings }) {
  return (
    <section className="card">
      <div className="card-header">
        <h2>לוגו וחתימה</h2>
        <p>PNG, JPG או SVG, עד 1MB. החלפה או הסרה משפיעות רק על קבלות שיופקו מעכשיו.</p>
      </div>
      <div className="card-body" style={{ display: "grid", gap: "var(--s-24)" }}>
        <AssetRow kind="logo" title="לוגו" sha={settings.logoSha256} hint="מוצג בפינה העליונה של הקבלה." />
        <AssetRow
          kind="signature"
          title="חתימה"
          sha={settings.signatureSha256}
          hint="לא חובה. מוצגת מעל קו החתימה כתמונה בלבד."
        />
      </div>
    </section>
  );
}

function TemplateCard() {
  return (
    <section className="card">
      <div className="card-header card-header-row">
        <div>
          <h2>תבנית הקבלה</h2>
          <p>טיוטה לדוגמה עם פרטי העסק, הלוגו והחתימה שנשמרו, ונתוני לקוח ותשלום לדוגמה. לא מופקת קבלה ולא נצרך מספר.</p>
        </div>
        <a className="btn" href="/api/receipts/template-preview.pdf" target="_blank" rel="noopener">
          תצוגה מקדימה (PDF)
        </a>
      </div>
    </section>
  );
}

function AssetRow({ kind, title, sha, hint }: { kind: "logo" | "signature"; title: string; sha: string | null; hint: string }) {
  const { setSettings } = useSettings();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<Settings>) {
    setBusy(true);
    setError(null);
    try {
      setSettings(await action());
    } catch (err) {
      setError((err as ApiFailure).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div className="asset-row">
      <div className={`asset-tile${sha ? "" : " empty"}`}>{sha ? <img src={assetUrl(sha)} alt={title} /> : "ללא"}</div>
      <div className="asset-actions">
        <h3 style={{ fontSize: "var(--fs-14)" }}>{title}</h3>
        <p className="field-hint">{hint}</p>
        <div style={{ display: "flex", gap: "var(--s-8)" }}>
          <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
            {sha ? "החלפה" : "העלאה"}
          </button>
          {sha && (
            <button type="button" className="btn btn-ghost btn-danger" disabled={busy} onClick={() => run(() => api.clearAsset(kind))}>
              הסרה
            </button>
          )}
        </div>
        {error && <span className="field-error" role="alert">{error}</span>}
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/svg+xml"
          className="visually-hidden"
          tabIndex={-1}
          aria-label={`קובץ ${title}`}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void run(() => api.uploadAsset(kind, file));
          }}
        />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

function CounterCard({ settings }: { settings: Settings }) {
  const { setSettings } = useSettings();
  const { blocked } = useIntegrity();
  const current = settings.nextReceiptNumber;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(String(current));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setValue(String(current)), [current]);

  const target = Number(value);
  const valid = Number.isInteger(target) && target > current;

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      setSettings(await api.setNextReceiptNumber(target));
      setEditing(false);
      setConfirming(false);
    } catch (err) {
      setError((err as ApiFailure).message);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <div className="card-header">
        <h2>מספור קבלות</h2>
        <p>רציף ואוטומטי. כל מספר משמש פעם אחת בלבד, גם אם הקבלה בוטלה.</p>
      </div>
      {blocked && (
        <div className="card-body" style={{ paddingBottom: 0 }}>
          <div className="notice notice-error" role="alert">
            <div>
              המספור נעול כל עוד הנתונים אינם עקביים: קפיצה במספור הייתה מסתירה רשומות חסרות של קבלות שהופקו.{" "}
              <Link to="/integrity">לעמוד שלמות הנתונים</Link>
            </div>
          </div>
        </div>
      )}
      <div className="card-body" style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: "var(--s-24)", flexWrap: "wrap" }}>
        <div>
          <div className="figure-label">מספר הקבלה הבא</div>
          <div className="figure num">
            <bdi>{current}</bdi>
          </div>
        </div>

        {!editing ? (
          <button type="button" className="btn" onClick={() => setEditing(true)} disabled={blocked}>
            קפיצה למספר גבוה יותר…
          </button>
        ) : (
          <div style={{ display: "flex", alignItems: "flex-start", gap: "var(--s-8)" }}>
            <Field
              label="מספר חדש"
              ltr
              inputMode="numeric"
              value={value}
              onChange={(e) => {
                setValue(e.target.value.replace(/\D/g, ""));
                setError(null);
              }}
              error={error ?? (value && !valid ? `חייב להיות גדול מ־${current}` : undefined)}
              hint="אפשר רק להגדיל"
            />
            <div style={{ display: "flex", gap: "var(--s-8)", paddingTop: 22 }}>
              <button type="button" className="btn btn-primary" disabled={!valid} onClick={() => setConfirming(true)}>
                עדכון
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => (setEditing(false), setValue(String(current)), setError(null))}>
                ביטול
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirming}
        title="לעדכן את מספור הקבלות?"
        confirmLabel="כן, לעדכן"
        busy={busy}
        onConfirm={apply}
        onCancel={() => setConfirming(false)}
      >
        המספר הבא ישתנה מ־<bdi className="num">{current}</bdi> ל־<bdi className="num">{valid ? target : ""}</bdi>. המספרים
        שבאמצע לא ישמשו לעולם, ואי אפשר להחזיר את המספור לאחור.
      </ConfirmDialog>
    </section>
  );
}
