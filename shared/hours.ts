/**
 * Work-hours arithmetic. Durations are integer minutes and money is integer agorot; no floating-point
 * hours are ever stored. Shared by the UI, the API and (later) receipt lines built from hours.
 */

export const MAX_ENTRY_MINUTES = 24 * 60;

/**
 * Parses what a person types into minutes: "3" → 180, "3.5" / "3,5" → 210, "3:20" → 200, "0.25" → 15.
 * Decimal input must land on a whole minute (steps of 0.05 h = 3 min); anything else should be typed
 * as H:MM. Returns null for invalid, zero or over-24h input.
 */
export function parseHours(input: string): number | null {
  const s = input.trim().replace(",", ".");
  let minutes: number;
  const hm = /^(\d{1,2}):([0-5]\d)$/.exec(s);
  const dec = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(s);
  if (hm) {
    minutes = Number(hm[1]) * 60 + Number(hm[2]);
  } else if (dec) {
    const hundredths = Number((dec[2] ?? "").padEnd(2, "0"));
    if ((hundredths * 60) % 100 !== 0) return null; // not a whole number of minutes
    minutes = Number(dec[1]) * 60 + (hundredths * 60) / 100;
  } else {
    return null;
  }
  return minutes > 0 && minutes <= MAX_ENTRY_MINUTES ? minutes : null;
}

/**
 * H:MM for display and for edit fields: 20 → "0:20", 90 → "1:30", 210 → "3:30", 10_170 → "169:30".
 * parseHours reads the same form back, so an edited value round-trips exactly.
 */
export function formatHours(minutes: number): string {
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Line amount in agorot: minutes × hourly rate / 60, rounded half-up to a whole agora. */
export function entryAmountAgorot(minutes: number, hourlyRateAgorot: number): number {
  return Math.floor((minutes * hourlyRateAgorot + 30) / 60);
}

// ---------------------------------------------------------------------------------------------
// Months ('YYYY-MM')
// ---------------------------------------------------------------------------------------------

export function isMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const index = y * 12 + (m - 1) + delta;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

const monthFormatter = new Intl.DateTimeFormat("he-IL", { month: "long", year: "numeric", timeZone: "UTC" });

/** "2026-10" → "אוקטובר 2026". */
export function monthLabel(month: string): string {
  return monthFormatter.format(new Date(`${month}-01T00:00:00Z`));
}
