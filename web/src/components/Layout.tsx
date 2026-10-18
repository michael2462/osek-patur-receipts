import { useEffect, useState } from "react";
import { NavLink, Outlet, Link } from "react-router-dom";
import type { IntegrityReport } from "../../../shared/api-types";
import { useSettings } from "../settings-context";
import { api, assetUrl } from "../api";
import { ClockIcon, HomeIcon, PlusIcon, ReceiptIcon, SettingsIcon, UsersIcon } from "./icons";

const NAV = [
  { to: "/", label: "לוח בקרה", icon: HomeIcon, end: true },
  { to: "/receipts", label: "קבלות", icon: ReceiptIcon },
  { to: "/customers", label: "לקוחות", icon: UsersIcon },
  { to: "/hours", label: "שעות עבודה", icon: ClockIcon },
  { to: "/settings", label: "הגדרות", icon: SettingsIcon },
];

export function Layout() {
  const { settings } = useSettings();
  const name = settings?.businessName.trim() || "קבלות";
  const [integrity, setIntegrity] = useState<IntegrityReport | null>(null);
  const [demo, setDemo] = useState(false);

  // The server checks every stored original at startup; a missing or changed file must not go unnoticed.
  useEffect(() => {
    api
      .health()
      .then((h) => {
        setIntegrity(h.integrity);
        setDemo(h.demo);
        if (h.demo && !document.title.startsWith("DEMO")) document.title = `DEMO · ${document.title}`;
      })
      .catch(() => undefined);
  }, []);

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
        {demo && (
          <div className="demo-banner" role="status">
            <strong>DEMO</strong> מצב הדגמה: נתונים פיקטיביים, מסד נתונים וארכיון נפרדים. שום דבר כאן לא משפיע על הנתונים האמיתיים.
          </div>
        )}
        {integrity && integrity.problems.length > 0 && (
          <div className="notice notice-error integrity-banner" role="alert">
            קובץ המקור של {integrity.problems.length === 1 ? "קבלה" : `${integrity.problems.length} קבלות`} חסר או שונה
            מהקובץ שנשמר בהפקה ({integrity.problems.map((p) => p.number).join(", ")}). ההורדה שלהן חסומה. יש לשחזר את
            תיקיית הנתונים מגיבוי.
          </div>
        )}
        <Outlet />
      </main>
    </div>
  );
}
