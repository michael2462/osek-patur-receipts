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
  [
    /issue date cannot be earlier than the last issued receipt/,
    "ההפקה חסומה בגלל תאריך לא תקין: לפי שעון המחשב היום מוקדם מתאריך הקבלה האחרונה שהופקה. לא הופקה קבלה ולא נצרך מספר. יש לתקן את התאריך והשעה במחשב ולנסות שוב.",
  ],
  [/integrity acknowledgements are append-only/, "אישורי פערים נשמרים לצמיתות ואינם ניתנים לשינוי."],
  [/issued receipts are immutable/, "קבלה שהופקה אינה ניתנת לעריכה."],
  [/issued receipts cannot be deleted/, "קבלה שהופקה אינה ניתנת למחיקה."],
  [/customer is archived/, "הלקוח בארכיון. יש להחזיר אותו מהארכיון כדי לרשום לו שעות."],
  [/work entry is billed on an issued receipt/, "הרישום כלול בקבלה שהופקה ולכן נעול."],
  [/work entry has been billed/, "הרישום הופיע בקבלה ולכן אי אפשר למחוק אותו."],
  // receipt_work_entries (I12): hours are billed at most once, on their own customer's live receipt.
  [/work entry is already billed on an issued receipt/, "רישום השעות כבר חויב בקבלה שהופקה, ולכן אי אפשר לחייב אותו שוב. הקבלה לא הופקה."],
  [/work entry belongs to a different customer/, "רישום השעות שייך ללקוח אחר ולכן אי אפשר לחייב אותו בקבלה זו. הקבלה לא הופקה."],
  [/cannot bill hours on a cancelled receipt/, "אי אפשר לחייב שעות בקבלה שבוטלה."],
  [/billing links are immutable|billing links cannot be deleted/, "הקישור בין שעות לקבלה נשמר לצמיתות ואינו ניתן לשינוי."],
  [/billing link does not match the work entry/, "פרטי השעות השתנו בזמן ההפקה ולכן לא חויבו. הקבלה לא הופקה; אפשר לנסות שוב."],
  [/hours can only be billed on receipts issued by this app/, "אפשר לחייב שעות רק בקבלות שהופקו באפליקציה."],
  [/archive instead/, "ללקוח יש קבלות או שעות עבודה, ולכן אי אפשר למחוק אותו. אפשר להעביר אותו לארכיון."],
  // cancellations (I6, Step 8): once per receipt, app receipts only, append-only.
  [/UNIQUE constraint failed: cancellations\.receipt_id/, "הקבלה כבר בוטלה. אי אפשר לבטל קבלה פעמיים."],
  [/only receipts issued by this app can be cancelled/, "אפשר לבטל כאן רק קבלות שהופקו באפליקציה. קבלה שיובאה ממערכת אחרת מבוטלת במערכת שבה הופקה."],
  [/cancellations are immutable|cancellations cannot be deleted/, "רשומת ביטול נשמרת לצמיתות ואינה ניתנת לשינוי או למחיקה."],
];

export function translateDbError(err: unknown): DomainError | null {
  if (!(err instanceof Error) || !/^SqliteError$/.test(err.constructor.name)) return null;
  // Not a rule violation: the database itself is unavailable (locked by another program, disk full or failing).
  const code = String((err as { code?: unknown }).code ?? "");
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) {
    return new DomainError("db_busy", "מסד הנתונים תפוס על ידי תוכנה אחרת (למשל עותק נוסף של האפליקציה). הפעולה לא בוצעה; אפשר לנסות שוב.", 503);
  }
  if (code.startsWith("SQLITE_FULL") || code.startsWith("SQLITE_IOERR")) {
    return new DomainError("db_io", "שגיאת דיסק בכתיבה למסד הנתונים (אולי הדיסק מלא). הפעולה לא בוצעה.", 500);
  }
  for (const [re, msg] of TRIGGER_MESSAGES) {
    if (re.test(err.message)) return new DomainError("integrity", msg, 409);
  }
  return new DomainError("integrity", "הפעולה נדחתה על ידי כללי שלמות הנתונים.", 409);
}
