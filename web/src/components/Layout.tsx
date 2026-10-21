import { NavLink, Outlet, Link } from "react-router-dom";
import type { IntegrityReport } from "../../../shared/api-types";
import { useSettings } from "../settings-context";
import { useIntegrity } from "../integrity-context";
import { assetUrl } from "../api";
import { ArchiveBoxIcon, ClockIcon, HomeIcon, PlusIcon, ReceiptIcon, SettingsIcon, UsersIcon } from "./icons";

const NAV = [
  { to: "/", label: "לוח בקרה", icon: HomeIcon, end: true },
  { to: "/receipts", label: "קבלות", icon: ReceiptIcon },
  { to: "/customers", label: "לקוחות", icon: UsersIcon },
  { to: "/hours", label: "שעות עבודה", icon: ClockIcon },
  { to: "/settings", label: "הגדרות", icon: SettingsIcon },
  { to: "/backup", label: "נתונים וגיבוי", icon: ArchiveBoxIcon },
];

export function Layout() {
  const { settings } = useSettings();
  const { health, integrity } = useIntegrity();
  const name = settings?.businessName.trim() || "קבלות";

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            {settings?.logoSha256 ? <img src={assetUrl(settings.logoSha256)} alt="" /> : name.slice(0, 1)}
          </div>
          <bdi className="brand-name">{name}</bdi>
        </div>

        <Link to="/receipts/new" className="btn btn-primary btn-block">
          <PlusIcon />
          קבלה חדשה
        </Link>

        <nav className="nav" aria-label="ניווט ראשי">
          {NAV.map(({ to, label, icon: Icon, end }) => (
            <NavLink key={to} to={to} end={end}>
              <Icon />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-footer">נתונים נשמרים במחשב זה בלבד</div>
      </aside>

      <main className="content">
        {health?.demo && (
          <div className="demo-banner" role="status">
            <strong>DEMO</strong> מצב הדגמה: נתונים פיקטיביים, מסד נתונים וארכיון נפרדים. שום דבר כאן לא משפיע על הנתונים האמיתיים.
          </div>
        )}
        {integrity && <IntegrityNotices integrity={integrity} />}
        <Outlet />
      </main>
    </div>
  );
}

/** What the startup check of the data directory found (issue-recovery.ts, RECOVERY.md). */
function IntegrityNotices({ integrity }: { integrity: IntegrityReport }) {
  const { blocked, blockReasons, recovered, quarantined, unrecorded, problems } = integrity;
  const acknowledgedOnly = !blocked && (unrecorded.some((u) => u.acknowledged) || problems.some((p) => p.acknowledged));
  return (
    <>
      {blocked && (
        <div className="notice notice-error integrity-banner" role="alert">
          <div>
            <strong>הפקת קבלות חסומה: הנתונים אינם עקביים.</strong> {blockReasons[0]}
            {blockReasons.length > 1 && ` ועוד ${blockReasons.length - 1} ${blockReasons.length === 2 ? "בעיה" : "בעיות"}.`} שום קובץ
            לא הוזז ולא נמחק, וכל הקבלות שהופקו שמורות. הפעולה הבטוחה היא לשחזר מגיבוי.{" "}
            <Link to="/integrity">
              <strong>להנחיות השחזור</strong>
            </Link>
          </div>
        </div>
      )}
      {acknowledgedOnly && (
        <div className="notice notice-warning integrity-banner" role="status">
          <div>
            יש פערים בנתונים שנרשמו במפורש כבלתי ניתנים לשחזור (רשומות או קבצים של קבלות). הקבלות האלה אינן נכללות בסיכומים. הפקת
            קבלות פועלת.{" "}
            <Link to="/integrity">לפרטים</Link>
          </div>
        </div>
      )}
      {(recovered.length > 0 || quarantined.length > 0) && (
        <div className="notice notice-info integrity-banner" role="status">
          <div>
            בהפעלה האחרונה נמצאה הפקה שנקטעה באמצע.{" "}
            {recovered.length > 0 && "הקבלה כבר הופקה, וקובץ המקור שלה הועבר לארכיון. "}
            {quarantined.length > 0 &&
              "הפקה שלא הושלמה לא נרשמה ולא צרכה מספר; הקובץ שלה הועבר לתיקיית quarantine לעיון בלבד."}
          </div>
        </div>
      )}
    </>
  );
}
