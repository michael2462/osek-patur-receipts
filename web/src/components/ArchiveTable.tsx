import type { MouseEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { ArchiveReceipt } from "../../../shared/api-types";
import { formatDate, formatMoney } from "../../../shared/format";
import { monthLabel } from "../../../shared/hours";
import { receiptPdfUrl } from "../api";
import "./ReceiptArchive.css";

const iconProps = {
  viewBox: "0 0 24 24",
  width: 16,
  height: 16,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export const OpenIcon = () => (
  <svg {...iconProps}>
    <path d="M14 4h6v6M20 4l-8.5 8.5" />
    <path d="M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
  </svg>
);

export const DownloadIcon = () => (
  <svg {...iconProps}>
    <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" />
  </svg>
);

const SOURCE_LABEL: Record<ArchiveReceipt["sourceSystem"], string | null> = {
  app: null,
  ypay: "ypay",
  yeshinvoice: "YeshInvoice",
  invoice4u: "Invoice4U",
};

/** "הופקה" / "מבוטלת" / "כפילות": cancelled and non-representative duplicates are listed but not counted. */
export function StatusBadge({ receipt }: { receipt: Pick<ArchiveReceipt, "status" | "countsInIncome" | "duplicateStatus"> }) {
  if (receipt.status === "cancelled") {
    return (
      <span className="badge badge-cancelled" title="מבוטלת: לא נספרת בהכנסות">
        מבוטלת
      </span>
    );
  }
  if (!receipt.countsInIncome) {
    const label = receipt.duplicateStatus === "confirmed_duplicate" ? "כפילות" : "כפילות אפשרית";
    return (
      <span className="badge badge-duplicate" title={`${label}: נספרת פעם אחת בלבד, דרך הקבלה המקורית`}>
        {label}
      </span>
    );
  }
  return <span className="badge badge-ok">הופקה</span>;
}

/** Counts and income of a group, by the archive rule: only receipts that count in income are summed. */
export function groupFigures(receipts: ArchiveReceipt[]) {
  let income = 0;
  let counted = 0;
  for (const r of receipts) {
    if (r.countsInIncome) {
      income += r.amountAgorot;
      counted += 1;
    }
  }
  return { income, counted, total: receipts.length };
}

export function receiptCountLabel(n: number): string {
  if (n === 0) return "אין קבלות";
  if (n === 1) return "קבלה אחת";
  return `${n} קבלות`;
}

/** "3 קבלות נספרו" (in income). */
export function countedReceiptsLabel(n: number): string {
  if (n === 0) return "אף קבלה לא נספרה";
  if (n === 1) return "קבלה אחת נספרה";
  return `${n} קבלות נספרו`;
}

interface ArchiveTableProps {
  receipts: ArchiveReceipt[];
  /** Group rows under payment-month headings (Year → Month). */
  groupByMonth?: boolean;
  showCustomer?: boolean;
  label: string;
}

/**
 * The archive's receipt list: number, customer, payment date, issue date, amount, status and the stored
 * original (open / download). A table on wide screens, stacked rows on narrow ones.
 */
export function ArchiveTable({ receipts, groupByMonth = false, showCustomer = true, label }: ArchiveTableProps) {
  const navigate = useNavigate();
  const groups: { key: string; receipts: ArchiveReceipt[] }[] = [];
  for (const r of receipts) {
    const key = groupByMonth ? r.paymentDate.slice(0, 7) : "all";
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.receipts.push(r);
    else groups.push({ key, receipts: [r] });
  }
  const columns = showCustomer ? 7 : 6;

  const openRow = (e: MouseEvent<HTMLTableRowElement>, id: number) => {
    if ((e.target as HTMLElement).closest("a, button")) return;
    if (window.getSelection()?.toString()) return; // selecting text, not opening
    navigate(`/receipts/${id}`);
  };

  return (
    <div className="archive-table-wrap">
      <table className={showCustomer ? "archive-table" : "archive-table no-customer"} aria-label={label}>
        <thead>
          <tr>
            <th scope="col">מספר</th>
            {showCustomer && <th scope="col">לקוח</th>}
            <th scope="col">תאריך תשלום</th>
            <th scope="col">תאריך הפקה</th>
            <th scope="col" className="c-amount">
              סכום
            </th>
            <th scope="col">סטטוס</th>
            <th scope="col" className="c-pdf">
              קובץ
            </th>
          </tr>
        </thead>
        {groups.map((g) => {
          const f = groupFigures(g.receipts);
          return (
            <tbody key={g.key}>
              {groupByMonth && (
                <tr className="archive-group">
                  <th scope="rowgroup" colSpan={columns}>
                    <span className="archive-group-title">{monthLabel(g.key)}</span>
                    <span className="archive-group-figures">
                      {receiptCountLabel(f.total)}
                      {" · "}
                      <bdi dir="ltr">{formatMoney(f.income)}</bdi>
                      {f.counted !== f.total && <span className="muted"> (נספרו {f.counted})</span>}
                    </span>
                  </th>
                </tr>
              )}
              {g.receipts.map((r) => (
                <tr key={r.id} className={r.countsInIncome ? "archive-row" : "archive-row is-excluded"} onClick={(e) => openRow(e, r.id)}>
                  <td className="c-num">
                    <Link to={`/receipts/${r.id}`} className="archive-number" aria-label={`קבלה ${r.number}`}>
                      <bdi>{r.number}</bdi>
                    </Link>
                    {SOURCE_LABEL[r.sourceSystem] && (
                      <span className="archive-source" title="קבלה שיובאה ממערכת קודמת">
                        <bdi>{SOURCE_LABEL[r.sourceSystem]}</bdi>
                      </span>
                    )}
                  </td>
                  {showCustomer && (
                    <td className="c-cust">
                      <bdi>{r.customerName}</bdi>
                    </td>
                  )}
                  <td className="c-pay num">
                    <span className="m-label">שולמה </span>
                    <bdi>{formatDate(r.paymentDate)}</bdi>
                    <span className="m-only">
                      {" · "}
                      <span className="m-label">הופקה </span>
                      <bdi>{formatDate(r.issueDate)}</bdi>
                    </span>
                  </td>
                  <td className="c-issue num">
                    <bdi>{formatDate(r.issueDate)}</bdi>
                  </td>
                  <td className="c-amount num">
                    <bdi dir="ltr" className="archive-amount">
                      {formatMoney(r.amountAgorot)}
                    </bdi>
                    {!r.countsInIncome && <span className="archive-not-counted">לא נספרת</span>}
                  </td>
                  <td className="c-status">
                    <StatusBadge receipt={r} />
                  </td>
                  <td className="c-pdf">
                    <span className="archive-pdf">
                      <a
                        className="btn btn-sm"
                        href={receiptPdfUrl(r.id)}
                        target="_blank"
                        rel="noopener"
                        title={`פתיחת קובץ המקור של קבלה ${r.number}`}
                      >
                        <OpenIcon />
                        <span>PDF</span>
                      </a>
                      <a
                        className="btn btn-sm btn-square"
                        href={receiptPdfUrl(r.id, true)}
                        download
                        aria-label={`הורדת קובץ המקור של קבלה ${r.number}`}
                        title="הורדת קובץ המקור"
                      >
                        <DownloadIcon />
                      </a>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}
