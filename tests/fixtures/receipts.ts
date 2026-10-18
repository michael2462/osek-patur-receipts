/**
 * Synthetic receipts for template tests and sample renders. Every name, ID, email, phone and bank
 * detail here is invented; nothing comes from real receipts.
 */
import type { ReceiptDocument, ReceiptImage } from "../../server/pdf/receipt-template.js";

/** A plain geometric mark standing in for a logo. */
export const SAMPLE_LOGO: ReceiptImage = {
  mime: "image/svg+xml",
  data: Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="6" y="6" width="108" height="108" rx="22" fill="#000"/>` +
      `<path d="M30 88V34l30 30 30-30v54" fill="none" stroke="#fff" stroke-width="12" stroke-linejoin="round" stroke-linecap="round"/></svg>`,
  ),
};

/** A scribble standing in for a signature image. */
export const SAMPLE_SIGNATURE: ReceiptImage = {
  mime: "image/svg+xml",
  data: Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80"><path d="M8 60c20-50 30-50 34-10s14 10 26-20 18 40 30 10 20-30 40 0 30 10 54-8" ` +
      `fill="none" stroke="#000" stroke-width="3" stroke-linecap="round"/></svg>`,
  ),
};

export const SAMPLE_BUSINESS = {
  name: "Sample Studio",
  idLabel: "עוסק פטור",
  businessId: "000000018",
  phone: "050-0000000",
  email: "studio@example.com",
};

/** The common case: one bank transfer, a description, a logo, no withholding. */
export const typicalReceipt: ReceiptDocument = {
  variant: "original",
  number: 800005,
  issueDate: "2026-10-14",
  business: SAMPLE_BUSINESS,
  customerLabel: "עבור",
  customerName: 'לקוחה לדוגמה בע"מ',
  payments: [
    {
      method: "bank_transfer",
      date: "2026-10-12",
      bankCode: "12",
      branch: "0345",
      accountNumber: "0067890123",
      reference: "4455",
      amountAgorot: 320_000,
    },
  ],
  withholdingAgorot: 0,
  description: "ליווי ועיצוב (חודש ספטמבר)",
  logo: SAMPLE_LOGO,
  signature: null,
};

export const draftReceipt: ReceiptDocument = { ...typicalReceipt, variant: "draft", number: null };

/** Every optional field left out: no logo, phone, description, signature or payment details. */
export const minimalReceipt: ReceiptDocument = {
  variant: "original",
  number: 800006,
  issueDate: "2026-10-15",
  business: { ...SAMPLE_BUSINESS, phone: null },
  customerLabel: "עבור",
  customerName: "דנה",
  payments: [{ method: "cash", date: "2026-10-15", bankCode: null, branch: null, accountNumber: null, reference: null, amountAgorot: 50_000 }],
  withholdingAgorot: 0,
  description: null,
  logo: null,
  signature: null,
};

/** Stress case on one page: long names, a seven-digit amount, withholding, wrapping details, a signature. */
export const longReceipt: ReceiptDocument = {
  variant: "original",
  number: 800007,
  issueDate: "2026-10-16",
  business: {
    name: "Sample Studio for Design, Illustration & Interactive Media",
    idLabel: "עוסק פטור",
    businessId: "000000018",
    phone: "+972-50-000-0000",
    email: "very.long.address.for.testing@studio-example-domain.co.il",
  },
  customerLabel: "לכבוד",
  customerName: 'העמותה הישראלית לקידום חינוך, תרבות ואמנות בפריפריה (ע"ר) — Israeli Association for Arts',
  payments: [
    {
      method: "bank_transfer",
      date: "2026-10-01",
      bankCode: "31",
      branch: "0099",
      accountNumber: "000123456789012",
      reference: "2026/10/987654321-ABCDEFGHIJKLMNOP",
      amountAgorot: 123_456_789,
    },
  ],
  withholdingAgorot: 1_234_500,
  description:
    "פרויקט עיצוב שפה גרפית מלאה, כולל לוגו, מערכת צבעים וטיפוגרפיה, מסמכי מותג ותבניות לרשתות החברתיות.\n" +
    "שלב ב׳: הנגשת האתר בהתאם לתקן 5568 (WCAG 2.1 AA), ופגישות עבודה ב-12/10, 13/10 ו-14/10.",
  logo: SAMPLE_LOGO,
  signature: SAMPLE_SIGNATURE,
};

/** Spills onto a second page: several payments in different methods and a very long description. */
export const overflowReceipt: ReceiptDocument = {
  ...longReceipt,
  number: 800008,
  customerLabel: "עבור",
  customerName: "Acme Design Ltd.",
  payments: [
    { method: "cheque", date: "2026-10-01", bankCode: "20", branch: "0500", accountNumber: "123456", reference: "000777", amountAgorot: 100_000 },
    { method: "bit", date: "2026-10-02", bankCode: null, branch: null, accountNumber: null, reference: "BIT-55501", amountAgorot: 25_050 },
    { method: "credit_card", date: "2026-10-03", bankCode: null, branch: null, accountNumber: null, reference: null, amountAgorot: 9_900 },
    { method: "other", date: "2026-10-04", bankCode: null, branch: null, accountNumber: null, reference: "שובר מתנה מס׳ 12/34", amountAgorot: 15_000 },
  ],
  withholdingAgorot: 0,
  description: Array.from({ length: 70 }, (_, i) => `שורה ${i + 1}: פירוט עבודה לדוגמה, כולל טקסט ארוך שנועד לבדוק גלישה בין עמודים.`).join("\n"),
};

export const SAMPLE_RECEIPTS = {
  typical: typicalReceipt,
  draft: draftReceipt,
  minimal: minimalReceipt,
  long: longReceipt,
  overflow: overflowReceipt,
} satisfies Record<string, ReceiptDocument>;
