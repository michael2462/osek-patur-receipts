/**
 * Child process for the crash tests: issues one receipt against a real (file) database and kills
 * itself with SIGKILL at the requested point, so nothing gets to clean up, exactly like a crash.
 *
 *   node --import tsx tests/helpers/crash-issue.ts <dataDir> <mode> <customerId> <paymentDate> <token>
 *   mode: during-render | after-file-write | before-move | after-commit
 */
import path from "node:path";
import { openDatabase } from "../../server/db/connection.js";
import { issueReceipt } from "../../server/domain/receipts.js";
import { LocalFileStore } from "../../server/storage/file-store.js";
import { FakePdfRenderer } from "./fake-pdf.js";

const [dataDir, mode, customerId, paymentDate, token] = process.argv.slice(2) as [string, string, string, string, string];

const crash = (point: string) => {
  process.stdout.write(`REACHED ${point}\n`);
  process.kill(process.pid, "SIGKILL");
};

const db = openDatabase(path.join(dataDir, "app.db"));
const pdf = new FakePdfRenderer();
if (mode === "during-render") pdf.duringRender = () => crash("during-render");

await issueReceipt(
  { db, files: new LocalFileStore(dataDir), pdf },
  {
    issueToken: token,
    customerId: Number(customerId),
    paymentDate,
    amountAgorot: 150_000,
    paymentMethod: "bank_transfer",
    bankCode: "12",
    branch: "0345",
    accountNumber: "0067890123",
    paymentReference: "777",
    description: "בדיקת קריסה",
  },
  {
    afterFileWritten: mode === "after-file-write" ? () => crash("after-file-write") : undefined,
    afterCommit: mode === "before-move" ? () => crash("before-move") : undefined,
  },
);
if (mode === "after-commit") crash("after-commit");
process.stdout.write("NOT CRASHED\n");
