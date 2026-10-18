import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { Customer } from "../../../shared/api-types";
import { formatMoney } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { CustomerForm } from "../components/CustomerForm";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { CustomerHours } from "../components/CustomerHours";
import { CustomerReceipts } from "../components/CustomerReceipts";
import { countedReceiptsLabel } from "../components/ArchiveTable";

export function CustomerPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setCustomer(null);
    setEditing(false);
    api
      .getCustomer(Number(id))
      .then(setCustomer)
      .catch((e: ApiFailure) => setLoadError(e.message));
  }, [id]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError((err as ApiFailure).message);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) {
    return (
      <div className="page">
        <Breadcrumb />
        <div className="notice notice-error">{loadError}</div>
      </div>
    );
  }
  if (!customer) return <div className="page" aria-busy="true" />;

  const archived = customer.archivedAt !== null;
  const referenced = customer.receiptCount + customer.workEntryCount > 0;

  return (
    <div className="page">
      <Breadcrumb />
      <header className="page-header">
        <div>
          <h1 className="title-row">
            <bdi>{customer.name}</bdi>
            {archived && <span className="badge">בארכיון</span>}
          </h1>
          <p>
            {customer.receiptCount === 0 ? (
              "עדיין אין קבלות"
            ) : (
              <>
                הכנסות <bdi dir="ltr">{formatMoney(customer.incomeAgorot)}</bdi>
                {" · "}
                {countedReceiptsLabel(customer.countedReceiptCount)}
                {customer.cancelledReceiptCount > 0 && ` · ${customer.cancelledReceiptCount} מבוטלות`}
              </>
            )}
          </p>
        </div>
        {!editing && (
          <div className="actions">
            <button type="button" className="btn" onClick={() => setEditing(true)}>
              עריכה
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                run(async () =>
                  setCustomer(archived ? await api.restoreCustomer(customer.id) : await api.archiveCustomer(customer.id)),
                )
              }
            >
              {archived ? "החזרה מהארכיון" : "העברה לארכיון"}
            </button>
            {!referenced && (
              <button type="button" className="btn btn-ghost btn-danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
                מחיקה
              </button>
            )}
          </div>
        )}
      </header>

      {actionError && <div className="notice notice-error">{actionError}</div>}

      {archived && !editing && (
        <div className="notice" role="status">
          הלקוח בארכיון: הוא לא יוצע בבחירת לקוח לקבלה חדשה, וכל ההיסטוריה שלו נשמרת.
        </div>
      )}

      {editing ? (
        <section className="card">
          <div className="card-header">
            <h2>עריכת פרטים</h2>
            <p>השינויים לא משפיעים על קבלות שכבר הופקו או על שעות שכבר נרשמו.</p>
          </div>
          <CustomerForm
            customer={customer}
            onSaved={(c) => (setCustomer(c), setEditing(false))}
            onCancel={() => setEditing(false)}
            onUseExisting={(m) => navigate(`/customers/${m.id}`)}
          />
        </section>
      ) : (
        <section className="card">
          <div className="card-header">
            <h2>פרטים</h2>
          </div>
          <dl className="card-body details">
            <Detail label="טלפון" value={customer.phone} ltr />
            <Detail label="אימייל" value={customer.email} ltr />
            <Detail label="מספר מזהה" value={customer.taxId} ltr hint="לא מודפס בקבלה" />
            <Detail
              label="תעריף שעתי"
              value={customer.hourlyRateAgorot === null ? null : formatMoney(customer.hourlyRateAgorot)}
              ltr
            />
            <Detail label="כתובת" value={customer.address} wide />
            <Detail label="הערות" value={customer.notes} wide hint="פרטיות" multiline />
          </dl>
          {referenced && (
            <div className="card-footer card-footer-note">
              ללקוח יש קבלות או שעות עבודה, ולכן אי אפשר למחוק אותו. אפשר להעביר אותו לארכיון.
            </div>
          )}
        </section>
      )}

      <CustomerReceipts customer={customer} />

      <CustomerHours
        customer={customer}
        onChanged={() => api.getCustomer(customer.id).then(setCustomer).catch(() => undefined)}
      />

      <ConfirmDialog
        open={confirmDelete}
        title="למחוק את הלקוח?"
        confirmLabel="מחיקה לצמיתות"
        busy={busy}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() =>
          run(async () => {
            await api.deleteCustomer(customer.id);
            navigate("/customers", { replace: true });
          }).finally(() => setConfirmDelete(false))
        }
      >
        הלקוח <bdi>{customer.name}</bdi> לא מופיע באף קבלה או רישום שעות, ולכן אפשר למחוק אותו. המחיקה סופית.
      </ConfirmDialog>
    </div>
  );
}

function Breadcrumb() {
  return (
    <nav aria-label="מיקום" className="breadcrumb">
      <Link to="/customers">לקוחות</Link>
    </nav>
  );
}

function Detail({
  label,
  value,
  ltr,
  wide,
  hint,
  multiline,
}: {
  label: string;
  value: string | null;
  ltr?: boolean;
  wide?: boolean;
  hint?: string;
  multiline?: boolean;
}) {
  let content: ReactNode = <span className="muted">—</span>;
  if (value) content = ltr ? <bdi className="ltr-inline">{value}</bdi> : value;
  return (
    <div className={wide ? "detail span-2" : "detail"}>
      <dt>
        {label}
        {hint && <span className="muted"> · {hint}</span>}
      </dt>
      <dd className={multiline ? "pre-line" : undefined}>{content}</dd>
    </div>
  );
}
