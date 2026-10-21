import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { IntegrityReport } from "../../../shared/api-types";
import { formatDateTime } from "../../../shared/format";
import { api, ApiFailure } from "../api";
import { useIntegrity } from "../integrity-context";
import { useSettings } from "../settings-context";
import { ConfirmDialog } from "../components/ConfirmDialog";
import "./IntegrityPage.css";

const PROBLEM_LABEL = { missing: "הקובץ חסר", hash_mismatch: "הקובץ שונה מהמקור שנשמר" } as const;

/** "archive/2026/09/800006_x.pdf" → "09/2026". */
const monthOf = (path: string) => {
  const m = /^archive\/(\d{4})\/(\d{2})\//.exec(path);
  return m ? `${m[2]}/${m[1]}` : "";
};

/**
 * The state of the data directory (RECOVERY.md): what the startup check found, why issuing is blocked,
 * and how to restore. Restoring from a backup is the one action the page recommends; the explicit
 * acknowledgement of a gap that has no backup anywhere is kept at the bottom, folded, as a last resort
 * that fixes nothing and is meant to be taken only after a professional review.
 */
export function IntegrityPage() {
  const { integrity, setIntegrity, reload } = useIntegrity();
  const [error, setError] = useState<string | null>(null);

  // Re-read on entry: the owner may have just restored files or a database backup.
  useEffect(() => {
    api
      .integrity()
      .then((r) => {
        setIntegrity(r);
        setError(null);
      })
      .catch((e: ApiFailure) => setError(e.message));
  }, [setIntegrity]);

  if (error) return <div className="page"><div className="notice notice-error">{error}</div></div>;
  if (!integrity) return <div className="page" aria-busy="true" />;

  const pendingUnrecorded = integrity.unrecorded.filter((u) => !u.acknowledged);
  const pendingProblems = integrity.problems.filter((p) => !p.acknowledged);
  const hasAcknowledged = integrity.acknowledgements.length > 0;

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>שלמות הנתונים</h1>
          <p>
            בכל הפעלה האפליקציה משווה בין מסד הנתונים, קובצי הקבלות בארכיון והגיבויים. קבלה היא מסמך חשבונאי: כל מספר משמש
            פעם אחת, וכל קבלה שהופקה חייבת להישאר רשומה ושמורה כקובץ המקור שלה.
          </p>
        </div>
        <button type="button" className="btn" onClick={reload}>
          בדיקה מחדש
        </button>
      </header>

      <StatusCard integrity={integrity} />

      {integrity.blocked && <SafeRecoveryCard integrity={integrity} />}

      {integrity.newerBackups.length > 0 && <NewerBackupsCard integrity={integrity} />}
      {integrity.unrecorded.length > 0 && <UnrecordedCard integrity={integrity} />}
      {integrity.problems.length > 0 && <ProblemsCard integrity={integrity} />}

      {!integrity.blocked && <GeneralAdviceCard />}

      {integrity.blocked && integrity.newerBackups.length === 0 && (
        <LastResortCard
          integrity={integrity}
          pendingUnrecorded={pendingUnrecorded.map((u) => u.path)}
          pendingOriginals={pendingProblems.map((p) => p.receiptId)}
          onDone={(r) => setIntegrity(r)}
        />
      )}

      {hasAcknowledged && <AcknowledgementsCard integrity={integrity} />}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

function StatusCard({ integrity }: { integrity: IntegrityReport }) {
  if (integrity.blocked) {
    return (
      <section className="ig-status blocked" role="alert">
        <div>
          <h2>הפקת קבלות חסומה: הנתונים אינם עקביים</h2>
          <p>
            שום קובץ לא הוזז, לא שונה ולא נמחק, ומספור הקבלות לא השתנה. כל הקבלות שכבר הופקו שמורות. ההפקה תתאפשר שוב אחרי
            שהנתונים ישוחזרו מגיבוי לפי ההנחיות שלמטה.
          </p>
          <ul className="ig-reasons">
            {integrity.blockReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      </section>
    );
  }
  const acknowledged = integrity.unrecorded.some((u) => u.acknowledged) || integrity.problems.some((p) => p.acknowledged);
  if (acknowledged) {
    return (
      <section className="ig-status acknowledged" role="status">
        <div>
          <h2>הנתונים עקביים, עם פערים שנרשמו במפורש</h2>
          <p>
            רשומות או קבצים של קבלות שלא ניתן היה לשחזר נרשמו לצמיתות כפער (ראו למטה). הקבלות האלה אינן מופיעות ברשימת
            הקבלות ובסיכומים. הפקת קבלות פועלת.
          </p>
        </div>
      </section>
    );
  }
  return (
    <section className="ig-status ok" role="status">
      <div>
        <h2>הנתונים עקביים</h2>
        <p>
          בבדיקה האחרונה ({formatDateTime(integrity.checkedAt)}) נבדקו {integrity.receiptsChecked} קבלות: לכל קבלה רשומה יש קובץ מקור
          תקין, ואין בארכיון קבצים ללא רשומה.
        </p>
      </div>
    </section>
  );
}

/** The one recommended action while blocked: restore the database and the archive together, from a backup. */
function SafeRecoveryCard({ integrity }: { integrity: IntegrityReport }) {
  const newerBackup = integrity.newerBackups[0];
  const dbOlder = integrity.unrecorded.some((u) => !u.acknowledged) || newerBackup !== undefined;
  const archiveOlder = integrity.problems.some((p) => !p.acknowledged);

  return (
    <section className="card ig-safe" aria-labelledby="ig-safe-title">
      <div className="card-header">
        <span className="ig-safe-tag">הפעולה הבטוחה</span>
        <h2 id="ig-safe-title">מה לעשות עכשיו: לשחזר מגיבוי</h2>
        <p>
          מסד הנתונים <code className="ig-inline-code">app.db</code> ותיקיית הארכיון <code className="ig-inline-code">archive/</code> מתארים את
          אותן קבלות משני צדדים, ולכן משחזרים אותם יחד, מאותו רגע. שחזור הוא הדרך היחידה שמחזירה את הרשומות החסרות.
        </p>
      </div>
      <div className="card-body">
        <p className="ig-reassure">
          יש גיבוי מלא מלפני הבעיה? הדרך הפשוטה ביותר היא לשחזר אותו בעמוד <Link to="/backup">נתונים וגיבוי</Link>: מסד הנתונים
          והקבצים משוחזרים יחד, והתיקייה הנוכחית נשמרת בצד. השלבים שלמטה מיועדים לשחזור ידני.
        </p>
        {newerBackup && (
          <div className="notice notice-info ig-safe-hint" role="status">
            <div>
              <strong>נמצא הגיבוי שצריך לשחזר.</strong> הקובץ <span className="ig-path">backups/{newerBackup.file}</span> מכיל{" "}
              {newerBackup.receiptCount} קבלות (עד מספר {newerBackup.highestNumber ?? "—"}), יותר ממסד הנתונים הנוכחי. זהו הקובץ לשלב 2.
            </div>
          </div>
        )}
        <ol className="ig-steps">
          <li>
            <strong>לסגור את האפליקציה</strong> ולהעתיק את תיקיית <code>data/</code> כולה, כפי שהיא עכשיו, לתיקייה אחרת. שום דבר לא נמחק
            בשלב הזה, ואם משהו ישתבש אפשר לחזור לעותק הזה.
          </li>
          {dbOlder && (
            <li>
              <strong>לאתר את מסד הנתונים העדכני ביותר.</strong>{" "}
              {newerBackup
                ? `הגיבוי ${newerBackup.file} שצוין למעלה מכיל את הקבלות שחסרות במסד הנוכחי.`
                : "לבדוק בתיקיית data/backups/ (גיבוי יומי אוטומטי) ובכל גיבוי חיצוני של התיקייה: גיבוי מתאים מכיר כל מספר קבלה שיש לו קובץ בארכיון."}{" "}
              להעתיק אותו אל <code>data/app.db</code> (אחרי שהעותק הנוכחי נשמר בצד), ולמחוק קבצי <code>app.db-wal</code> ו־
              <code>app.db-shm</code> ישנים אם קיימים.
            </li>
          )}
          {archiveOlder && (
            <li>
              <strong>לשחזר את קובצי המקור החסרים</strong> מגיבוי של תיקיית <code>archive/</code>, לאותו נתיב בדיוק. האפליקציה מזהה קובץ
              משוחזר לפי החתימה שנרשמה בהפקה, ולכן רק הקובץ המקורי יתקבל.
            </li>
          )}
          <li>
            <strong>להפעיל את האפליקציה</strong> ולחזור לעמוד הזה. אם הכול תקין, יוצג „הנתונים עקביים” וההפקה תתאפשר שוב מאליה.
          </li>
        </ol>
        <p className="ig-reassure">
          לא בטוחים איזה גיבוי מתאים? לעצור כאן ולהתייעץ עם רואה החשבון או עם מי שהתקין את התוכנה. כל עוד לא משחזרים דבר, שום
          דבר לא משתנה, ואין שום לחץ זמן. הנוהל המלא באנגלית נמצא בקובץ <code className="ig-inline-code">RECOVERY.md</code> בתיקיית
          האפליקציה.
        </p>
      </div>
    </section>
  );
}

function GeneralAdviceCard() {
  return (
    <section className="card">
      <div className="card-header">
        <h2>איך לגבות נכון</h2>
        <p>
          מסד הנתונים וקובצי הקבלות מגובים תמיד יחד, כגיבוי מלא: האפליקציה יוצרת גיבוי כזה פעם ביום, ואפשר ליצור גיבוי נוסף, לבדוק
          גיבויים ולשחזר בעמוד <Link to="/backup">נתונים וגיבוי</Link>. כדאי לשמור מדי פעם עותק גם מחוץ למחשב.
        </p>
      </div>
    </section>
  );
}

function NewerBackupsCard({ integrity }: { integrity: IntegrityReport }) {
  const { live } = integrity;
  return (
    <section className="card">
      <div className="card-header">
        <h2>נמצא גיבוי עדכני יותר של מסד הנתונים</h2>
        <p>
          בתיקיית <code className="ig-inline-code">data/backups/</code> יש גיבוי שמכיל קבלות שמסד הנתונים הנוכחי אינו מכיר. זה הסימן
          הברור ביותר שמסד נתונים ישן שוחזר. הפתרון הוא לשחזר את הגיבוי הזה. כל עוד הוא קיים, אי אפשר לרשום את הפער כבלתי ניתן
          לשחזור, כי הוא כן ניתן לשחזור.
        </p>
      </div>
      <div className="card-body">
        <table className="ig-table">
          <thead>
            <tr>
              <th>קובץ</th>
              <th>קבלות</th>
              <th>מספר אחרון</th>
              <th>המספר הבא</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>מסד הנתונים הנוכחי (app.db)</td>
              <td className="num">{live.receiptCount}</td>
              <td className="num">{live.highestNumber ?? "—"}</td>
              <td className="num">{live.nextNumber}</td>
              <td>
                <span className="ig-tag pending">ישן מדי</span>
              </td>
            </tr>
            {integrity.newerBackups.map((b) => (
              <tr key={b.file}>
                <td>
                  <span className="ig-path">backups/{b.file}</span>
                </td>
                <td className="num">{b.receiptCount}</td>
                <td className="num">{b.highestNumber ?? "—"}</td>
                <td className="num">{b.nextNumber}</td>
                <td>
                  <span className="ig-tag restore">לשחזר את הקובץ הזה</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function UnrecordedCard({ integrity }: { integrity: IntegrityReport }) {
  return (
    <section className="card">
      <div className="card-header">
        <h2>קובצי קבלות ללא רשומה במסד הנתונים</h2>
        <p>
          הקבלות האלה הופקו ונמסרו כנראה ללקוחות, אבל מסד הנתונים הנוכחי אינו מכיר אותן: הרשומות ההיסטוריות שלהן חסרות. הקבצים
          נשארים בארכיון בדיוק כפי שהם, אך אינם מופיעים ברשימת הקבלות ובסיכומים עד שתשוחזר הרשומה שלהם.
        </p>
      </div>
      <div className="card-body">
        <table className="ig-table">
          <thead>
            <tr>
              <th>מספר</th>
              <th>חודש תשלום</th>
              <th>קובץ</th>
              <th>מצב</th>
            </tr>
          </thead>
          <tbody>
            {integrity.unrecorded.map((u) => (
              <tr key={u.path}>
                <td className="num">{u.number}</td>
                <td className="num">{monthOf(u.path)}</td>
                <td>
                  <span className="ig-path">{u.path}</span>
                </td>
                <td>
                  {u.acknowledged ? (
                    <span className="ig-tag acked" title={u.acknowledged.reason}>
                      נרשם כפער {formatDateTime(u.acknowledged.at)}
                    </span>
                  ) : (
                    <span className="ig-tag pending">רשומה חסרה</span>
                  )}
                </td>
              </tr>
            ))}
            {integrity.missingNumbers.map((n) => (
              <tr key={`missing-${n}`}>
                <td className="num">{n}</td>
                <td />
                <td className="muted">אין קובץ בארכיון</td>
                <td>
                  <span className="ig-tag pending">רשומה וקובץ חסרים</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ProblemsCard({ integrity }: { integrity: IntegrityReport }) {
  return (
    <section className="card">
      <div className="card-header">
        <h2>קבלות רשומות שקובץ המקור שלהן חסר או שונה</h2>
        <p>
          הקבלות רשומות במסד הנתונים, אבל קובץ ה-PDF שנשמר בהפקה חסר או שונה מהחתימה שנרשמה. קבלה שהופקה אינה מופקת מחדש לעולם,
          ולכן ההורדה שלהן חסומה עד שהקובץ ישוחזר מגיבוי של תיקיית הארכיון.
        </p>
      </div>
      <div className="card-body">
        <table className="ig-table">
          <thead>
            <tr>
              <th>קבלה</th>
              <th>בעיה</th>
              <th>קובץ</th>
              <th>מצב</th>
            </tr>
          </thead>
          <tbody>
            {integrity.problems.map((p) => (
              <tr key={p.receiptId}>
                <td className="num">
                  <Link to={`/receipts/${p.receiptId}`}>{p.number}</Link>
                </td>
                <td>
                  {PROBLEM_LABEL[p.problem]}
                  {p.document === "cancellation" && <span className="muted"> · הודעת הביטול</span>}
                </td>
                <td>
                  <span className="ig-path">{p.path}</span>
                </td>
                <td>
                  {p.acknowledged ? (
                    <span className="ig-tag acked" title={p.acknowledged.reason}>
                      נרשם כפער {formatDateTime(p.acknowledged.at)}
                    </span>
                  ) : (
                    <span className="ig-tag pending">לא שוחזר</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * The last resort, folded by default: record permanently that a gap has no backup anywhere. It restores
 * nothing; it only moves the counter past the highest number that has a file, so no number is reused.
 */
function LastResortCard({
  integrity,
  pendingUnrecorded,
  pendingOriginals,
  onDone,
}: {
  integrity: IntegrityReport;
  pendingUnrecorded: string[];
  pendingOriginals: number[];
  onDone: (r: IntegrityReport) => void;
}) {
  const { reload: reloadSettings } = useSettings();
  const [reason, setReason] = useState("");
  const [checkedBackups, setCheckedBackups] = useState(false);
  const [checkedReviewed, setCheckedReviewed] = useState(false);
  const [checkedPermanent, setCheckedPermanent] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const numbersWithFile = integrity.unrecorded.filter((u) => !u.acknowledged).map((u) => u.number);
  const highest = Math.max(0, ...numbersWithFile, ...integrity.missingNumbers);
  const target = highest + 1;
  const moves = target > integrity.live.nextNumber;
  const ready = reason.trim().length >= 5 && checkedBackups && checkedReviewed && checkedPermanent;

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.acknowledgeIntegrity({
        reason: reason.trim(),
        unrecorded: pendingUnrecorded,
        missingNumbers: integrity.missingNumbers,
        originals: pendingOriginals,
      });
      setConfirming(false);
      onDone(r);
      reloadSettings(); // the next receipt number may have moved
    } catch (err) {
      const e = err as ApiFailure;
      setConfirming(false);
      setError(e.body?.fields?.reason ?? e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="card ig-last-resort">
      <summary>
        <span className="ig-last-resort-tag">אפשרות חריגה</span>
        <span className="ig-last-resort-title">רישום פער שאין לו שום גיבוי (צעד אחרון בלבד)</span>
        <span className="ig-last-resort-hint">לא תיקון ולא שחזור. רק אחרי שכל הגיבויים נבדקו ואחרי התייעצות עם רואה החשבון.</span>
      </summary>

      <div className="card-body ig-ack-form">
        <div className="notice notice-warning" role="note">
          <div>
            <strong>הרישום אינו משחזר דבר.</strong> הוא קובע לצמיתות שהפערים שמוצגים בעמוד הזה נבדקו ושאין להם שום גיבוי. הרשומות
            החסרות יישארו חסרות: הקבלות האלה לא ייכללו ברשימת הקבלות ולא בסיכומי ההכנסות, גם לצורכי דיווח. הדבר היחיד שמשתנה הוא
            שמספר הקבלה הבא מתקדם אל מעבר למספר האחרון שיש לו קובץ, כדי שאף מספר לא ישמש פעמיים. לפני הרישום יש לעבור על הפער
            עם רואה החשבון או יועץ המס, ולשמור תיעוד של הקבלות החסרות (למשל המייל שבו נשלחו ללקוח).
          </div>
        </div>

        <div className="ig-figures">
          <div>
            <div className="figure-label">קבצים ללא רשומה</div>
            <div className="figure num">{pendingUnrecorded.length}</div>
          </div>
          <div>
            <div className="figure-label">מספרים ללא רשומה וללא קובץ</div>
            <div className="figure num">{integrity.missingNumbers.length}</div>
          </div>
          <div>
            <div className="figure-label">קובצי מקור חסרים או שונים</div>
            <div className="figure num">{pendingOriginals.length}</div>
          </div>
          <div>
            <div className="figure-label">מספר הקבלה הבא</div>
            <div className="figure num">
              {moves ? (
                <>
                  <bdi>{integrity.live.nextNumber}</bdi> ← <bdi>{target}</bdi>
                </>
              ) : (
                <bdi>{integrity.live.nextNumber}</bdi>
              )}
            </div>
          </div>
        </div>

        <div className="field">
          <label htmlFor="ack-reason">
            מה קרה, ואיפה הקבלות החסרות <span className="required">*</span>
          </label>
          <textarea
            id="ack-reason"
            className="input"
            rows={3}
            maxLength={1000}
            value={reason}
            onChange={(e) => (setReason(e.target.value), setError(null))}
            placeholder="למשל: הדיסק הוחלף ב־12/10 והגיבוי האחרון של מסד הנתונים הוא מ־10/10; הקבלות 800012–800014 נמסרו ללקוחות במייל, והעתקים נשמרו אצל רואה החשבון."
          />
          <span className="field-hint">נרשם לצמיתות ביומן הביקורת, לצד הפערים שנרשמו.</span>
        </div>

        <label className="ig-check">
          <input type="checkbox" checked={checkedBackups} onChange={(e) => setCheckedBackups(e.target.checked)} />
          <span>
            בדקתי את תיקיית <code className="ig-inline-code">data/backups/</code> ואת כל הגיבויים החיצוניים, ואין בהם מסד נתונים או קובצי
            ארכיון שמשלימים את הפער.
          </span>
        </label>
        <label className="ig-check">
          <input type="checkbox" checked={checkedReviewed} onChange={(e) => setCheckedReviewed(e.target.checked)} />
          <span>הפער נבדק עם רואה החשבון או עם איש מקצוע אחר, ויש לי תיעוד של הקבלות החסרות מחוץ לאפליקציה.</span>
        </label>
        <label className="ig-check">
          <input type="checkbox" checked={checkedPermanent} onChange={(e) => setCheckedPermanent(e.target.checked)} />
          <span>
            אני מבין/ה שהרישום אינו משחזר את הרשומות החסרות, שהקבלות האלה לא ייכללו בסיכומים
            {moves ? `, ושמספר הקבלה הבא יתקדם ל־${target} באופן בלתי הפיך` : ""}.
          </span>
        </label>

        {error && (
          <div className="notice notice-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <div className="card-footer">
        <span className="ig-footer-note">כל התיבות והסיבה נדרשות. הפעולה נרשמת לצמיתות.</span>
        <button type="button" className="btn btn-danger" disabled={!ready || busy} onClick={() => setConfirming(true)}>
          רישום הפער לצמיתות ושחרור ההפקה…
        </button>
      </div>

      <ConfirmDialog
        open={confirming}
        title="לרשום את הפער לצמיתות?"
        confirmLabel="כן, לרשום לצמיתות"
        danger
        busy={busy}
        onConfirm={apply}
        onCancel={() => setConfirming(false)}
      >
        <p>
          <strong>הפעולה אינה משחזרת את הרשומות החסרות.</strong> אם קיים גיבוי כלשהו, יש לבטל ולשחזר אותו במקום.
        </p>
        {pendingUnrecorded.length > 0 && (
          <p>
            {pendingUnrecorded.length === 1 ? "קובץ קבלה אחד" : `${pendingUnrecorded.length} קובצי קבלות`} ללא רשומה (מספרים{" "}
            {numbersWithFile.join(", ")}) יירשמו כפער. הקבצים לא יוזזו ולא ישונו, והקבלות לא ייכללו בסיכומים.
          </p>
        )}
        {integrity.missingNumbers.length > 0 && <p>המספרים {integrity.missingNumbers.join(", ")} יירשמו כמספרים שאבדו: אין להם רשומה ואין קובץ.</p>}
        {pendingOriginals.length > 0 && (
          <p>{pendingOriginals.length === 1 ? "קבלה אחת" : `${pendingOriginals.length} קבלות`} שקובץ המקור שלהן חסר או שונה יירשמו כפער. ההורדה שלהן תישאר חסומה.</p>
        )}
        {moves && (
          <p>
            מספר הקבלה הבא יתקדם מ־<bdi className="num">{integrity.live.nextNumber}</bdi> ל־<bdi className="num">{target}</bdi>. אי אפשר
            להחזיר את המספור לאחור.
          </p>
        )}
        <p>הרישום נשמר לצמיתות ביומן הביקורת ואינו ניתן לביטול.</p>
      </ConfirmDialog>
    </details>
  );
}

function AcknowledgementsCard({ integrity }: { integrity: IntegrityReport }) {
  return (
    <section className="card">
      <div className="card-header">
        <h2>פערים שנרשמו</h2>
        <p>רישומים לצמיתות של פערים שלא ניתן היה לשחזר. כל רישום מופיע גם ביומן הביקורת.</p>
      </div>
      <div className="card-body">
        <table className="ig-table">
          <thead>
            <tr>
              <th>מועד</th>
              <th>מה קרה</th>
              <th>קבצים ללא רשומה</th>
              <th>מספרים שאבדו</th>
              <th>קובצי מקור</th>
              <th>מספור</th>
            </tr>
          </thead>
          <tbody>
            {integrity.acknowledgements.map((a) => (
              <tr key={a.batch}>
                <td className="num">{formatDateTime(a.at)}</td>
                <td>{a.reason}</td>
                <td className="num">{a.unrecordedFiles}</td>
                <td className="num">{a.missingNumbers.length ? a.missingNumbers.join(", ") : "—"}</td>
                <td className="num">{a.originals}</td>
                <td className="num">{a.counterFrom !== null ? `${a.counterFrom} ← ${a.counterTo}` : "ללא שינוי"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
