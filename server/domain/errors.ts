/** An expected, user-facing failure. `message` is Hebrew and safe to show in the UI. */
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Integrity triggers raise with English messages; this maps them to Hebrew for the UI. */
const TRIGGER_MESSAGES: [RegExp, string][] = [
  [/receipt counter can only move forward/, "אפשר רק להגדיל את מספר הקבלה הבא."],
  [/receipt counter must be above every existing number/, "המספר חייב להיות גדול מכל מספר קבלה קיים."],
  [/receipt number must equal the next number/, "מספור הקבלות השתנה בזמן ההפקה. הקבלה לא הופקה; אפשר לנסות שוב."],
  [/issue date cannot be earlier than the last issued receipt/, "תאריך ההפקה מוקדם מהקבלה האחרונה שהופקה. יש לבדוק את שעון המחשב."],
  [/issued receipts are immutable/, "קבלה שהופקה אינה ניתנת לעריכה."],
  [/issued receipts cannot be deleted/, "קבלה שהופקה אינה ניתנת למחיקה."],
  [/customer is archived/, "הלקוח בארכיון. יש להחזיר אותו מהארכיון כדי לרשום לו שעות."],
  [/work entry is billed on an issued receipt/, "הרישום כלול בקבלה שהופקה ולכן נעול."],
  [/work entry has been billed/, "הרישום הופיע בקבלה ולכן אי אפשר למחוק אותו."],
  [/archive instead/, "ללקוח יש קבלות או שעות עבודה, ולכן אי אפשר למחוק אותו. אפשר להעביר אותו לארכיון."],
];

export function translateDbError(err: unknown): DomainError | null {
  if (!(err instanceof Error) || !/^SqliteError$/.test(err.constructor.name)) return null;
  for (const [re, msg] of TRIGGER_MESSAGES) {
    if (re.test(err.message)) return new DomainError("integrity", msg, 409);
  }
  return new DomainError("integrity", "הפעולה נדחתה על ידי כללי שלמות הנתונים.", 409);
}
