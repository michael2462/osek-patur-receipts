/** Formatting shared by the UI and the PDF. Money is integer agorot; dates are 'YYYY-MM-DD'. */

const moneyFormatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 192000 → "₪ 1,920.00" (symbol, space, Western digits, matching the user's receipts). */
export function formatMoney(agorot: number): string {
  return `₪ ${moneyFormatter.format(agorot / 100)}`;
}

/** "1,920.50" / "1920.5" / "1920" → 192050. Returns null for anything that isn't a valid amount. */
export function parseMoney(input: string): number | null {
  const cleaned = input.replace(/[₪,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, frac = ""] = cleaned.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** "2026-10-14" → "14/10/2026". */
export function formatDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

/** Today's date in Israel as 'YYYY-MM-DD' (issue dates follow local time, not UTC). */
export function todayInIsrael(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(now);
}

/** 480 minutes → "8:00"; 450 → "7:30". */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}
