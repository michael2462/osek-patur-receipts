import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/heebo/400.css";
import "@fontsource/heebo/700.css";

interface Health {
  ok: boolean;
  schemaVersion: number;
  nextReceiptNumber: number | null;
}

// Temporary setup page: proves the RTL page, bundled Hebrew font and API proxy work.
// Replaced by the real UI shell in build step 1.
function SetupCheck() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setHealth)
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <main style={{ fontFamily: "Heebo, sans-serif", padding: 32, lineHeight: 1.6 }}>
      <h1>קבלות — בדיקת התקנה</h1>
      {error && <p>שגיאה בחיבור לשרת: {error}</p>}
      {health && (
        <ul>
          <li>שרת: {health.ok ? "תקין" : "לא תקין"}</li>
          <li>גרסת סכמה: {health.schemaVersion}</li>
          <li>
            מספר הקבלה הבא: <bdi>{health.nextReceiptNumber}</bdi>
          </li>
        </ul>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SetupCheck />
  </StrictMode>,
);
