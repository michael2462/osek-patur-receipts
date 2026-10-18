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

/**
 * What a person types for a date, as 'YYYY-MM-DD', or null: "18/10/2026", "18.10.26", "18-10-2026",
 * "18/10" (this year) and digits only ("18102026", "181026"). Day first, always.
 */
export function parseDisplayDate(input: string, today = todayInIsrael()): string | null {
  const s = input.trim();
  let d: string, m: string, y: string;
  const sep = /^(\d{1,2})[/.\-](\d{1,2})(?:[/.\-](\d{2}|\d{4}))?$/.exec(s);
  const digits = /^(\d{2})(\d{2})(\d{2}|\d{4})$/.exec(s);
  if (sep) [, d, m, y] = sep as unknown as [string, string, string, string];
  else if (digits) [, d, m, y] = digits as unknown as [string, string, string, string];
  else return null;
  const year = y === undefined ? today.slice(0, 4) : y.length === 2 ? `20${y}` : y;
  const iso = `${year}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso) && iso >= "2000-01-01" ? iso : null;
}

/** 'YYYY-MM-DD' shifted by whole days. */
export function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const dateTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Jerusalem",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** A UTC timestamp shown in Israel time: "18/10/2026 15:37". */
export function formatDateTime(isoTimestamp: string): string {
  return dateTimeFormatter.format(new Date(isoTimestamp)).replace(",", "");
}
