import { Link } from "react-router-dom";

/** Any address the app doesn't know (an old link, a typo in the address bar). */
export function NotFoundPage() {
  return (
    <div className="page">
      <header className="page-header">
        <h1>העמוד לא נמצא</h1>
      </header>
      <div className="empty-state">
        <p style={{ margin: "0 0 var(--s-16)" }}>הכתובת הזאת אינה קיימת באפליקציה. ייתכן שהקישור ישן או שגוי.</p>
        <Link to="/" className="btn btn-primary">
          חזרה ללוח הבקרה
        </Link>
      </div>
    </div>
  );
}
