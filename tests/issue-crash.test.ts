/**
 * Application interruption and recovery: a child process issues a receipt and is killed (SIGKILL)
 * mid-way; the "restarted" app (buildApp runs the startup check) must end up consistent.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../server/app.js";
import { loadConfig } from "../server/config.js";
import { initDatabase } from "../server/db/init.js";
import { openDatabase, type DB } from "../server/db/connection.js";
import { createCustomer } from "../server/domain/customers.js";
import { archivePath } from "../server/domain/receipts.js";
import { updateSettings } from "../server/domain/settings.js";
import { LocalFileStore } from "../server/storage/file-store.js";
import { todayInIsrael } from "../shared/format.js";
import { VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const projectRoot = path.resolve(import.meta.dirname, "..");
const paymentDate = todayInIsrael();
let dataDir: string;
let customerId: number;
let db: DB | null = null;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-crash-"));
  const init = initDatabase(loadConfig({ DATA_DIR: dataDir }));
  updateSettings(init.db, VALID_SETTINGS);
  customerId = createCustomer(init.db, { name: "לקוח קריסה" }).id;
  init.db.close();
});

afterEach(() => {
  db?.close();
  db = null;
  for (const f of fs.readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    fs.chmodSync(path.join(f.parentPath, f.name), 0o666);
    fs.unlinkSync(path.join(f.parentPath, f.name)); // not rmSync: it skips Hebrew names on Windows
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function crashDuringIssue(mode: string, token = crypto.randomUUID()) {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", "tests/helpers/crash-issue.ts", dataDir, mode, String(customerId), paymentDate, token],
    { cwd: projectRoot, encoding: "utf8", timeout: 60_000 },
  );
  expect(r.stdout, r.stderr).toContain(`REACHED ${mode}`); // it got to the crash point…
  expect(r.stdout).not.toContain("NOT CRASHED"); // …and died there
  return token;
}

/** What the next start of the app sees. */
function restart() {
  db = openDatabase(path.join(dataDir, "app.db"));
  const files = new LocalFileStore(dataDir);
  const app = buildApp({ db, files, pdf: new FakePdfRenderer() });
  const counter = () => db!.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
  const receipts = () => db!.prepare("SELECT number, pdf_path FROM receipts ORDER BY number").all();
  return { app, files, counter, receipts };
}

const issueBody = (token = crypto.randomUUID()) => ({
  issueToken: token,
  customerId,
  paymentDate,
  amountAgorot: 150_000,
  paymentMethod: "bank_transfer",
  bankCode: "12",
  branch: "0345",
  accountNumber: "0067890123",
  paymentReference: "777",
  description: "בדיקת קריסה",
});

const target = () => archivePath(paymentDate, 800005, "לקוח קריסה");

describe("crash during issuance", () => {
  it("while rendering: nothing was written; the next issue gets 800005", async () => {
    crashDuringIssue("during-render");
    const s = restart();
    const health = (await s.app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity).toMatchObject({ quarantined: [], recovered: [], unrecorded: [], problems: [] });
    expect(s.counter()).toBe(800005);
    expect(s.files.list("archive")).toEqual([]);
    expect((await s.app.inject({ method: "POST", url: "/api/receipts", payload: issueBody() })).json().receipt.number).toBe(800005);
    await s.app.close();
  }, 90_000);

  it("after the file was written, before commit: the row is gone, the file is quarantined, 800005 is reused", async () => {
    const token = crashDuringIssue("after-file-write");
    // What the crash left: a pending file, nothing in the archive, and no committed row.
    const files = new LocalFileStore(dataDir);
    expect(files.list("tmp/issuing")).toEqual([`tmp/issuing/${token}.pdf`]);
    expect(files.list("archive")).toEqual([]);

    const s = restart();
    expect(s.receipts()).toEqual([]);
    expect(s.counter()).toBe(800005);
    const health = (await s.app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity).toMatchObject({ problems: [], unrecorded: [], recovered: [] });
    expect(health.integrity.quarantined).toEqual([`quarantine/NOT-ISSUED_${health.integrity.checkedAt.replace(/[:.]/g, "-")}_${token}.pdf`]);
    expect(s.files.list("archive")).toEqual([]);
    expect(s.files.list("tmp/issuing")).toEqual([]);
    expect(s.files.list("quarantine")).toHaveLength(1);

    // Retrying the very same request (same token) issues it properly now.
    const retry = await s.app.inject({ method: "POST", url: "/api/receipts", payload: issueBody(token) });
    expect(retry.statusCode).toBe(201);
    expect(retry.json().receipt.number).toBe(800005);
    expect(s.files.list("archive")).toEqual([target()]);
    expect(s.counter()).toBe(800006);
    await s.app.close();
  }, 90_000);

  it("after commit, before the file was moved into the archive: the move is finished at startup", async () => {
    const token = crashDuringIssue("before-move");
    const s = restart();
    expect(s.receipts()).toEqual([{ number: 800005, pdf_path: target() }]);
    const health = (await s.app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity).toMatchObject({ receiptsChecked: 1, recovered: [target()], quarantined: [], unrecorded: [], problems: [] });
    expect(s.files.list("archive")).toEqual([target()]);
    expect(s.files.list("tmp/issuing")).toEqual([]);
    const retry = await s.app.inject({ method: "POST", url: "/api/receipts", payload: issueBody(token) });
    expect(retry.json()).toMatchObject({ replayed: true, receipt: { number: 800005 } });
    expect(s.counter()).toBe(800006);
    await s.app.close();
  }, 90_000);

  it("right after commit: the receipt and its file are intact, and a retry replays instead of issuing again", async () => {
    const token = crashDuringIssue("after-commit");
    const s = restart();
    expect(s.receipts()).toEqual([{ number: 800005, pdf_path: target() }]);
    expect(s.counter()).toBe(800006);
    const health = (await s.app.inject({ method: "GET", url: "/api/health" })).json();
    expect(health.integrity).toMatchObject({ receiptsChecked: 1, quarantined: [], recovered: [], unrecorded: [], problems: [] });

    // The browser never got the answer, so it retries with the same token: no second receipt.
    const retry = await s.app.inject({ method: "POST", url: "/api/receipts", payload: issueBody(token) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ replayed: true, receipt: { number: 800005 } });
    const id = retry.json().receipt.id;
    const dl = await s.app.inject({ method: "GET", url: `/api/receipts/${id}/pdf` });
    expect(dl.statusCode).toBe(200);
    expect(crypto.createHash("sha256").update(dl.rawPayload).digest("hex")).toBe(retry.json().receipt.pdfSha256);
    expect(s.counter()).toBe(800006);
    await s.app.close();
  }, 90_000);
});
