import { NavLink, Outlet, Link } from "react-router-dom";
import { useSettings } from "../settings-context";
import { assetUrl } from "../api";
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
        <Outlet />
      </main>
    </div>
  );
}
