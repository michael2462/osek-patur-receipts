import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { BackupsOverview, BackupSummary, BackupVerification } from "../../../shared/api-types";
import { formatDateTime } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { desktop } from "../desktop";
import { useIntegrity } from "../integrity-context";
import "./IntegrityPage.css";
import "./BackupPage.css";

const KIND_LABEL = { auto: "אוטומטי", manual: "ידני" } as const;

const formatSize = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

type Verification = BackupVerification | "busy" | { error: string };

/**
 * Where the data lives, full backups (database + receipt files + logo and signature, verified after
 * writing) and, in the desktop app, restoring one. Restoring never deletes: the current data folder is
 * kept aside under a new name (desktop/main.ts, restoreFullBackup).
 */
export function BackupPage() {
  const { integrity } = useIntegrity();
  const [overview, setOverview] = useState<BackupsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"default" | "folder" | "restore" | null>(null);
  const [result, setResult] = useState<{
    kind: "ok" | "error";
    text: string;
    path?: string;
  } | null>(null);
  const [checks, setChecks] = useState<Record<string, Verification>>({});

  const load = useCallback(() => {
    api
      .backups()
      .then((o) => (setOverview(o), setError(null)))
      .catch((e: ApiFailure) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  async function backup(toFolder: boolean) {
    setResult(null);
    let target: string | null = null;
    if (toFolder) {
      target = (await desktop?.chooseBackupFolder()) ?? null;
      if (!target) return;
    }
    setBusy(toFolder ? "folder" : "default");
    try {
      const b = await api.createBackup(target);
      setResult({
        kind: "ok",
        text: `נוצר גיבוי מלא ונבדק: ${b.receiptCount} קבלות, ${b.fileCount} קבצים (${formatSize(b.totalBytes)}).`,
        path: b.path,
      });
      load();
    } catch (err) {
      setResult({ kind: "error", text: (err as ApiFailure).message });
    } finally {
      setBusy(null);
    }
  }

  async function verify(b: BackupSummary) {
    setChecks((c) => ({ ...c, [b.path]: "busy" }));
    try {
      const v = await api.verifyBackup(b.path);
      setChecks((c) => ({ ...c, [b.path]: v }));
    } catch (err) {
      setChecks((c) => ({
        ...c,
        [b.path]: { error: (err as ApiFailure).message },
      }));
    }
  }

  async function restore(folder: string | null) {
    if (!desktop) return;
    setResult(null);
    setBusy("restore");
    try {
      // On success the window reloads and the desktop app reports the outcome itself.
      const r = await desktop.restoreBackup(folder);
      if (r.message) setResult({ kind: r.restored ? "ok" : "error", text: r.message });
    } finally {
      setBusy(null);
    }
  }

  if (error)
    return (
      <div className="page">
        <div className="notice notice-error">{error}</div>
      </div>
    );
  if (!overview) return <div className="page" aria-busy="true" />;

  const { live } = overview;
  const latestSnapshot = overview.snapshots[0];

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>נתונים וגיבוי</h1>
          <p>
            כל הנתונים נשמרים במחשב הזה בלבד. גיבוי מלא כולל את מסד הנתונים, את קובצי ה-PDF של כל הקבלות והביטולים, ואת הלוגו והחתימה, ונבדק
            מיד אחרי שנכתב.
          </p>
        </div>
      </header>

      <section className="card">
        <div className="card-header">
          <h2>מיקום הנתונים</h2>
          <p>התיקייה הזאת אינה חלק מהתקנת התוכנה: עדכון, התקנה מחדש או הסרה של האפליקציה אינם משנים אותה.</p>
        </div>
        <div className="card-body bk-location">
          {overview.dataDir && <div className="ig-path bk-path">{overview.dataDir}</div>}
          <div className="ig-figures">
            <div>
              <div className="figure-label">קבלות רשומות</div>
              <div className="figure num">{live.receiptCount}</div>
            </div>
            <div>
              <div className="figure-label">מספר אחרון</div>
              <div className="figure num">{live.highestNumber ?? "—"}</div>
            </div>
            <div>
              <div className="figure-label">מספר הקבלה הבא</div>
              <div className="figure num">{live.nextNumber}</div>
            </div>
            <div>
              <div className="figure-label">שלמות הנתונים</div>
              <div className="bk-integrity">
                {integrity === null ? (
                  "—"
                ) : integrity.blocked ? (
                  <span className="ig-tag pending">נמצאה בעיה</span>
                ) : (
                  <span className="bk-ok">תקינה</span>
                )}{" "}
                <Link to="/integrity">לפרטים</Link>
              </div>
            </div>
          </div>
        </div>
        {desktop && (
          <div className="card-footer">
            <button type="button" className="btn" onClick={() => void desktop!.openDataFolder()}>
              פתיחת תיקיית הנתונים
            </button>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <h2>גיבוי מלא</h2>
          <p>
            בכל יום שבו האפליקציה נפתחת נוצר גיבוי מלא אוטומטי, ונשמרים עשרת האחרונים. גיבויים אוטומטיים נמצאים על אותו דיסק, ולכן כדאי
            לגבות מדי פעם גם לכונן חיצוני או לתיקייה מסונכרנת.
          </p>
        </div>
        {(result || !overview.autoDir) && (
          <div className="card-body">
            {result && (
              <div
                className={`notice ${result.kind === "ok" ? "notice-success" : "notice-error"}`}
                role={result.kind === "ok" ? "status" : "alert"}
              >
                <div>
                  {result.text}
                  {result.path && <div className="ig-path bk-result-path">{result.path}</div>}
                </div>
              </div>
            )}
            {!overview.autoDir && <p className="muted">גיבוי מלא אינו זמין בהפעלה הזאת.</p>}
          </div>
        )}
        <div className="card-footer">
          {result?.path && desktop && (
            <button type="button" className="btn btn-ghost footer-start" onClick={() => void desktop!.showFolder(result.path!)}>
              הצגת הגיבוי בתיקייה
            </button>
          )}
          {overview.canChooseFolder && desktop && (
            <button type="button" className="btn" disabled={busy !== null || !overview.autoDir} onClick={() => void backup(true)}>
              {busy === "folder" ? "מגבה…" : "גיבוי לתיקייה אחרת…"}
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null || !overview.autoDir}
            onClick={() => void backup(false)}
          >
            {busy === "default" ? "מגבה…" : "גיבוי עכשיו"}
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h2>גיבויים שמורים</h2>
          <p>הגיבויים המלאים בתיקיית הגיבויים של האפליקציה. „בדיקה” משווה כל קובץ לחתימה שנרשמה בגיבוי ובודקת את מסד הנתונים.</p>
        </div>
        <div className="card-body">
          {overview.backups.length === 0 ? (
            <div className="empty-state">עדיין אין גיבויים מלאים. הגיבוי האוטומטי הראשון נוצר בפתיחת האפליקציה.</div>
          ) : (
            <table className="ig-table bk-table">
              <thead>
                <tr>
                  <th>נוצר</th>
                  <th>סוג</th>
                  <th>קבלות</th>
                  <th>עד מספר</th>
                  <th>גודל</th>
                  <th>
                    <span className="visually-hidden">פעולות</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {overview.backups.map((b) => (
                  <BackupRow
                    key={b.path}
                    backup={b}
                    check={checks[b.path]}
                    busy={busy !== null}
                    onVerify={() => void verify(b)}
                    onRestore={desktop ? () => void restore(b.path) : null}
                  />
                ))}
              </tbody>
            </table>
          )}
          {latestSnapshot && (
            <p className="muted bk-note">
              בנוסף, לפני כל שינוי מבנה ופעם ביום נשמר עותק של מסד הנתונים בלבד ({overview.snapshots.length} עותקים, האחרון{" "}
              {formatDateTime(latestSnapshot.modifiedAt)}). הם משמשים את בדיקת השלמות, אך אינם כוללים את קובצי הקבלות.
            </p>
          )}
        </div>
        {desktop && (
          <div className="card-footer">
            <span className="card-footer-note footer-start">גיבוי שנשמר בכונן חיצוני או בתיקייה אחרת?</span>
            <button type="button" className="btn" disabled={busy !== null} onClick={() => void restore(null)}>
              {busy === "restore" ? "משחזר…" : "שחזור מתיקייה אחרת…"}
            </button>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <h2>שחזור</h2>
          {desktop ? (
            <p>
              השחזור מחליף את כל הנתונים בגיבוי שנבחר, אחרי בדיקה ואישור. שום דבר לא נמחק: תיקיית הנתונים הנוכחית נשמרת בשם חדש לצידה (
              <span className="ig-path">…-before-restore-…</span>), כך שאפשר לחזור אליה. קבלות שהופקו אחרי מועד הגיבוי לא יופיעו אחרי
              השחזור, ולכן משחזרים את הגיבוי העדכני ביותר שתקין.
            </p>
          ) : (
            <p>
              שחזור זמין באפליקציית שולחן העבודה. בהפעלה מהשרת המקומי: לסגור את השרת, לשמור את תיקיית הנתונים הנוכחית בצד, ולהעתיק במקומה את{" "}
              <span className="ig-path">app.db</span> ואת התיקיות <span className="ig-path">archive</span> ו־
              <span className="ig-path">assets</span> מתיקיית הגיבוי. הנוהל המלא נמצא בקובץ RECOVERY.md.
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

function BackupRow({
  backup: b,
  check,
  busy,
  onVerify,
  onRestore,
}: {
  backup: BackupSummary;
  check: Verification | undefined;
  busy: boolean;
  onVerify: () => void;
  onRestore: (() => void) | null;
}) {
  return (
    <>
      <tr>
        <td className="num nowrap">{formatDateTime(b.createdAt)}</td>
        <td>{KIND_LABEL[b.kind]}</td>
        <td className="num">{b.receiptCount}</td>
        <td className="num">{b.highestNumber ?? "—"}</td>
        <td className="num nowrap">{formatSize(b.totalBytes)}</td>
        <td className="bk-actions">
          <button type="button" className="link-button" onClick={onVerify} disabled={check === "busy"}>
            {check === "busy" ? "בודק…" : "בדיקה"}
          </button>
          {desktop && (
            <button type="button" className="link-button" onClick={() => void desktop!.showFolder(b.path)}>
              הצגה
            </button>
          )}
          {onRestore && (
            <button type="button" className="link-button" onClick={onRestore} disabled={busy}>
              שחזור…
            </button>
          )}
        </td>
      </tr>
      {check && check !== "busy" && (
        <tr className="bk-check-row">
          <td colSpan={6}>
            {"error" in check ? (
              <span className="bk-bad">{check.error}</span>
            ) : check.ok ? (
              <span className="bk-ok">
                הגיבוי תקין: כל הקבצים תואמים לחתימות, מסד הנתונים שלם, ונמצאו בו {check.receipts?.count ?? 0} קבלות עם קובצי המקור שלהן.
              </span>
            ) : (
              <span className="bk-bad">
                הגיבוי אינו תקין ואין לשחזר ממנו: {check.problems.slice(0, 3).join(" ")}
                {check.problems.length > 3 && ` ועוד ${check.problems.length - 3}.`}
              </span>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
