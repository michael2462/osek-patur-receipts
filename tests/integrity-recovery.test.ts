/**
 * Data consistency after a bad restore (RECOVERY.md): the app must name every missing historical
 * record, leave every PDF where it is, block issuing until the data is restored, and never move the
 * counter over a gap on its own. The only way past a gap that cannot be restored is an explicit,
 * audited acknowledgement of exactly the problems shown. All fixtures are synthetic.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../server/app.js";
import { archivePath } from "../server/domain/receipts.js";
import { updateSettings } from "../server/domain/settings.js";
import { createCustomer } from "../server/domain/customers.js";
import type { DB } from "../server/db/connection.js";
import { todayInIsrael } from "../shared/format.js";
import type { IntegrityReport, IssueResult } from "../shared/api-types.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";
import { freshDb } from "./helpers/db.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const today = todayInIsrael();
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const CUSTOMER = "לקוח לדוגמה";

let t: ReturnType<typeof testApp>;
let fake: FakePdfRenderer;
let customerId: number;
const extraDbs: DB[] = [];

beforeEach(async () => {
  fake = new FakePdfRenderer();
  t = testApp({ pdf: fake });
  updateSettings(t.db, VALID_SETTINGS);
  customerId = createCustomer(t.db, { name: CUSTOMER }).id;
});

afterEach(async () => {
  for (const db of extraDbs.splice(0)) db.close();
  await t.cleanup();
});

const form = () => ({
  issueToken: crypto.randomUUID(),
  customerId,
  paymentDate: today,
  amountAgorot: 120_000,
  paymentMethod: "bank_transfer",
  bankCode: "12",
  branch: "0345",
  accountNumber: "0067890123",
  paymentReference: "1001",
  description: "בדיקת שלמות נתונים",
});

const counter = (db: DB = t.db) => db.prepare("SELECT next_number FROM receipt_counters").pluck().get() as number;
const backupsDir = () => path.join(t.dataDir, "backups");

/** The app as it starts after a restore: a fresh startup pass over the same database and files. */
function restart(db: DB = t.db) {
  return buildApp({ db, files: t.files, pdf: fake, backupsDir: backupsDir() });
}

const health = async (app: ReturnType<typeof buildApp>) =>
  ((await app.inject({ method: "GET", url: "/api/health" })).json() as { integrity: IntegrityReport }).integrity;
const integrity = async (app: ReturnType<typeof buildApp>) =>
  (await app.inject({ method: "GET", url: "/api/integrity" })).json() as IntegrityReport;
const issue = (app: ReturnType<typeof buildApp>) => app.inject({ method: "POST", url: "/api/receipts", payload: form() });
const acknowledge = (app: ReturnType<typeof buildApp>, payload: object) =>
  app.inject({ method: "POST", url: "/api/integrity/acknowledge", payload });

/** A receipt file as an older database leaves it: in the archive, with no row. */
function unrecordedFile(number: number, paymentDate = today, content = `%PDF-1.4 receipt ${number} issued before the restore`) {
  const rel = archivePath(paymentDate, number, CUSTOMER);
  t.files.writeNew(rel, Buffer.from(content));
  return rel;
}

describe("database older than the archive", () => {
  it("names every missing record and every lost number, blocks issuing, and leaves the files alone", async () => {
    // Before the restore the business issued 800005–800008; the restored database knows none of them,
    // and 800007's file is gone too (both its record and its original are lost).
    const files = [unrecordedFile(800005), unrecordedFile(800006, "2026-09-02"), unrecordedFile(800008)];
    const before = files.map((f) => t.files.read(f));
    const app = restart();

    const report = await health(app);
    expect(report.blocked).toBe(true);
    expect(report.unrecorded.map((u) => [u.path, u.number, u.acknowledged])).toEqual(files.map((f, i) => [f, [800005, 800006, 800008][i], null]));
    expect(report.unrecorded.map((u) => u.sha256)).toEqual(before.map(sha256));
    expect(report.missingNumbers).toEqual([800007]);
    expect(report.newerBackups).toEqual([]);
    expect(report.live).toEqual({ receiptCount: 0, highestNumber: null, nextNumber: 800005 });
    expect(report.blockReasons.join(" ")).toContain("800005, 800006, 800008");
    expect(report.blockReasons.join(" ")).toContain("800007");
    expect(await integrity(app)).toEqual(report);

    for (const url of ["/api/receipts/check", "/api/receipts"]) {
      const res = await app.inject({ method: "POST", url, payload: form() });
      expect(res.statusCode, url).toBe(409);
      expect(res.json().error).toBe("data_inconsistent");
      expect(res.json().message).toContain("שלמות הנתונים");
    }
    const jump = await app.inject({ method: "PUT", url: "/api/settings/receipt-counter", payload: { nextNumber: 800009 } });
    expect(jump.statusCode).toBe(409);
    expect(jump.json().error).toBe("data_inconsistent");

    expect(counter()).toBe(800005);
    expect(t.db.prepare("SELECT COUNT(*) FROM receipts").pluck().get()).toBe(0);
    expect(t.files.list("archive").sort()).toEqual([...files].sort());
    files.forEach((f, i) => expect(t.files.read(f).equals(before[i]!)).toBe(true));
    await app.close();
  });

  it("blocks even when the unrecorded file's number is below the counter", async () => {
    const issued = (await issue(t.app)).json() as IssueResult; // 800005; the counter is now 800006
    const old = unrecordedFile(800001, "2026-06-10"); // a historical receipt the database never heard of
    const app = restart();
    const report = await health(app);
    expect(report.blocked).toBe(true);
    expect(report.unrecorded).toMatchObject([{ path: old, number: 800001, acknowledged: null }]);
    expect(report.missingNumbers).toEqual([]);
    expect((await issue(app)).json().error).toBe("data_inconsistent");

    // Acknowledging a gap below the counter records it without moving the counter.
    const ack = await acknowledge(app, { reason: "קבלה היסטורית שהועתקה לארכיון ללא רשומה", unrecorded: [old] });
    expect(ack.statusCode).toBe(200);
    expect(ack.json().blocked).toBe(false);
    expect(ack.json().acknowledgements).toMatchObject([{ counterFrom: null, counterTo: null, unrecordedFiles: 1, missingNumbers: [] }]);
    expect(counter()).toBe(800006);
    expect((await issue(app)).json().receipt.number).toBe(800006);
    expect((await app.inject({ method: "GET", url: `/api/receipts/${issued.receipt.id}/pdf` })).statusCode).toBe(200);
    await app.close();
  });

  it("acknowledging exactly the problems shown moves the counter past every file, once, and keeps the gap visible", async () => {
    const files = [unrecordedFile(800005), unrecordedFile(800006), unrecordedFile(800008)];
    const app = restart();

    // A reason is required, and the set must be exactly what the owner saw.
    expect((await acknowledge(app, { reason: "", unrecorded: files, missingNumbers: [800007] })).statusCode).toBe(400);
    const partial = await acknowledge(app, { reason: "אין גיבוי עדכני יותר", unrecorded: files.slice(0, 2), missingNumbers: [800007] });
    expect(partial.statusCode).toBe(409);
    expect(partial.json().error).toBe("state_changed");
    const noGap = await acknowledge(app, { reason: "אין גיבוי עדכני יותר", unrecorded: files });
    expect(noGap.json().error).toBe("state_changed");
    expect(counter()).toBe(800005);

    const ok = await acknowledge(app, { reason: "אין גיבוי עדכני יותר של מסד הנתונים; הקבלות נמסרו ללקוחות", unrecorded: files, missingNumbers: [800007] });
    expect(ok.statusCode).toBe(200);
    const report = ok.json() as IntegrityReport;
    expect(report.blocked).toBe(false);
    expect(report.blockReasons).toEqual([]);
    expect(report.missingNumbers).toEqual([]);
    expect(report.unrecorded.every((u) => u.acknowledged?.reason.startsWith("אין גיבוי"))).toBe(true);
    expect(report.acknowledgements).toMatchObject([
      { unrecordedFiles: 3, missingNumbers: [800007], originals: 0, counterFrom: 800005, counterTo: 800009 },
    ]);
    expect(counter()).toBe(800009);
    expect(t.files.list("archive")).toEqual(files); // nothing moved, nothing deleted

    const items = t.db.prepare("SELECT kind, number, path FROM integrity_acknowledged_items ORDER BY number").all();
    expect(items).toEqual([
      { kind: "unrecorded_file", number: 800005, path: files[0] },
      { kind: "unrecorded_file", number: 800006, path: files[1] },
      { kind: "missing_number", number: 800007, path: null },
      { kind: "unrecorded_file", number: 800008, path: files[2] },
    ]);
    const actions = t.db.prepare("SELECT action FROM audit_events ORDER BY id").pluck().all();
    expect(actions).toEqual(expect.arrayContaining(["integrity_acknowledged", "counter_changed"]));
    const counterAudit = JSON.parse(t.db.prepare("SELECT detail FROM audit_events WHERE action = 'counter_changed'").pluck().get() as string);
    expect(counterAudit).toMatchObject({ from: 800005, to: 800009, reason: "integrity_acknowledged" });

    // Issuing resumes with the first number that was never used.
    const res = await issue(app);
    expect(res.statusCode).toBe(201);
    expect(res.json().receipt.number).toBe(800009);

    // Acknowledging again with nothing pending is refused, and the acknowledgement itself is permanent.
    expect((await acknowledge(app, { reason: "ניסיון חוזר" })).json().error).toBe("nothing_to_acknowledge");
    expect(() => t.db.prepare("DELETE FROM integrity_acknowledgements").run()).toThrow(/append-only/);
    expect(() => t.db.prepare("UPDATE integrity_acknowledged_items SET number = 1").run()).toThrow(/append-only/);

    // A new unrecorded file blocks again; the earlier acknowledgement stays on record.
    const later = unrecordedFile(800010, "2026-11-03");
    const again = await integrity(app);
    expect(again.blocked).toBe(true);
    expect(again.unrecorded.filter((u) => !u.acknowledged).map((u) => u.path)).toEqual([later]);
    expect(again.acknowledgements).toHaveLength(1);
    expect((await issue(app)).json().error).toBe("data_inconsistent");
    await app.close();
  });

  it("an acknowledged file that is later changed counts as a new problem", async () => {
    const rel = unrecordedFile(800005);
    const app = restart();
    expect((await acknowledge(app, { reason: "אין גיבוי עדכני יותר", unrecorded: [rel] })).statusCode).toBe(200);
    expect((await integrity(app)).blocked).toBe(false);
    const abs = path.join(t.dataDir, rel);
    fs.chmodSync(abs, 0o666);
    fs.appendFileSync(abs, " changed afterwards");
    const report = await integrity(app);
    expect(report.blocked).toBe(true);
    expect(report.unrecorded).toMatchObject([{ path: rel, acknowledged: null }]);
    await app.close();
  });
});

describe("a newer backup of the database exists", () => {
  it("is reported by name, blocks issuing and refuses acknowledgement until it is restored", async () => {
    // The business issued two receipts; the daily backup captured them.
    await issue(t.app);
    await issue(t.app);
    fs.mkdirSync(backupsDir(), { recursive: true });
    t.db.prepare("VACUUM INTO ?").run(path.join(backupsDir(), "app-2026-10-17.db"));
    fs.writeFileSync(path.join(backupsDir(), "app-broken.db"), "not a database"); // skipped, never blocks
    fs.writeFileSync(path.join(backupsDir(), "notes.txt"), "ignored");

    // Then an older database was restored over app.db: it knows no receipts.
    const old = freshDb();
    extraDbs.push(old);
    updateSettings(old, VALID_SETTINGS);
    customerId = createCustomer(old, { name: CUSTOMER }).id;
    const app = restart(old);

    const report = await health(app);
    expect(report.blocked).toBe(true);
    expect(report.newerBackups).toEqual([{ file: "app-2026-10-17.db", receiptCount: 2, highestNumber: 800006, nextNumber: 800007 }]);
    expect(report.unrecorded.map((u) => u.number)).toEqual([800005, 800006]);
    expect(report.live).toEqual({ receiptCount: 0, highestNumber: null, nextNumber: 800005 });
    expect(report.blockReasons[0]).toContain("app-2026-10-17.db");

    expect((await issue(app)).json().error).toBe("data_inconsistent");
    const ack = await acknowledge(app, { reason: "ניסיון לאשר למרות גיבוי", unrecorded: report.unrecorded.map((u) => u.path) });
    expect(ack.statusCode).toBe(409);
    expect(ack.json().error).toBe("newer_backup_exists");
    expect(ack.json().message).toContain("app-2026-10-17.db");
    expect(counter(old)).toBe(800005);

    // The backup is left for the owner to restore. Only its deliberate removal lifts that part of the block.
    fs.unlinkSync(path.join(backupsDir(), "app-2026-10-17.db"));
    const after = await integrity(app);
    expect(after.newerBackups).toEqual([]);
    expect(after.blocked).toBe(true); // the unrecorded files still stand
    await app.close();
  });

  it("the live database's own backups are never 'newer'", async () => {
    await issue(t.app);
    fs.mkdirSync(backupsDir(), { recursive: true });
    t.db.prepare("VACUUM INTO ?").run(path.join(backupsDir(), "app-2026-10-18.db"));
    await issue(t.app); // the live database moves ahead of its backup
    const report = await integrity(t.app);
    expect(report.newerBackups).toEqual([]);
    expect(report.blocked).toBe(false);
  });
});

describe("a committed receipt's original is missing or changed", () => {
  it("blocks issuing and the download until restored or acknowledged, and clears when the file is restored", async () => {
    const { receipt } = (await issue(t.app)).json() as IssueResult;
    const rel = archivePath(today, 800005, CUSTOMER);
    const abs = path.join(t.dataDir, rel);
    const original = fs.readFileSync(abs);
    fs.chmodSync(abs, 0o666);
    fs.unlinkSync(abs);

    const app = restart();
    const report = await health(app);
    expect(report.blocked).toBe(true);
    expect(report.problems).toMatchObject([{ receiptId: receipt.id, number: 800005, path: rel, problem: "missing", acknowledged: null }]);
    expect((await issue(app)).json().error).toBe("data_inconsistent");
    expect((await app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).json().error).toBe("pdf_integrity");

    // Restoring the archive from a backup (here: the same bytes) resolves it without a restart.
    fs.writeFileSync(abs, original);
    const restored = await integrity(app);
    expect(restored.problems).toEqual([]);
    expect(restored.blocked).toBe(false);
    expect((await app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).statusCode).toBe(200);

    // Lost for good: acknowledged with a reason. Issuing resumes; the download stays refused (never re-rendered).
    fs.chmodSync(abs, 0o666);
    fs.unlinkSync(abs);
    expect((await integrity(app)).blocked).toBe(true);
    const ack = await acknowledge(app, { reason: "הקובץ אבד בכשל דיסק ואין גיבוי של הארכיון", originals: [receipt.id] });
    expect(ack.statusCode).toBe(200);
    expect(ack.json()).toMatchObject({ blocked: false, problems: [{ receiptId: receipt.id, problem: "missing", acknowledged: { reason: expect.stringContaining("כשל דיסק") } }] });
    expect(ack.json().acknowledgements).toMatchObject([{ originals: 1, unrecordedFiles: 0, counterFrom: null, counterTo: null }]);
    expect(counter()).toBe(800006);
    expect((await issue(app)).json().receipt.number).toBe(800006);
    expect((await app.inject({ method: "GET", url: `/api/receipts/${receipt.id}/pdf` })).json().error).toBe("pdf_integrity");
    expect(fake.calls).toBe(2); // one render per issued receipt; nothing re-rendered
    await app.close();
  });

  it("a changed original acknowledged once blocks again if it changes again", async () => {
    const { receipt } = (await issue(t.app)).json() as IssueResult;
    const abs = path.join(t.dataDir, archivePath(today, 800005, CUSTOMER));
    fs.chmodSync(abs, 0o666);
    fs.appendFileSync(abs, "first change");
    const app = restart();
    expect((await integrity(app)).problems).toMatchObject([{ problem: "hash_mismatch", acknowledged: null }]);
    expect((await acknowledge(app, { reason: "שונה בטעות; המקור נשמר במייל", originals: [receipt.id] })).statusCode).toBe(200);
    expect((await integrity(app)).blocked).toBe(false);
    fs.appendFileSync(abs, "second change");
    const report = await integrity(app);
    expect(report.blocked).toBe(true);
    expect(report.problems).toMatchObject([{ problem: "hash_mismatch", acknowledged: null }]);
    await app.close();
  });
});
