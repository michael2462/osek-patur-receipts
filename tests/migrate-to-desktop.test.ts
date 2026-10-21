/**
 * scripts/migrate-to-desktop.ts: moving the browser setup's data folder into the desktop app's, run as
 * the user runs it (a separate process). The source must stay byte-for-byte untouched, the target is
 * never merged into, and the result must match the source. Synthetic data only, in throwaway folders.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../server/config.js";
import { startServer } from "../server/start.js";
import { openDatabase } from "../server/db/connection.js";
import { initDatabase, lockDatabase } from "../server/db/init.js";
import { todayInIsrael } from "../shared/format.js";
import { removeDir, TINY_PNG, VALID_SETTINGS } from "./helpers/app.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const script = path.resolve(import.meta.dirname, "..", "scripts", "migrate-to-desktop.ts");
const dirs: string[] = [];
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-migrate-"));
  dirs.push(d);
  return d;
};

/** Every file under `dir` → sha256. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = path.join(e.parentPath, e.name);
    out[path.relative(dir, full)] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  }
  return out;
}

function run(from: string, to: string, apply: boolean) {
  const r = spawnSync(process.execPath, ["--import", "tsx", script, `--from=${from}`, `--to=${to}`, ...(apply ? ["--apply"] : [])], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const figures = (dbFile: string) => {
  const db = openDatabase(dbFile);
  try {
    return {
      receipts: db.prepare("SELECT number, pdf_path, pdf_sha256 FROM receipts ORDER BY id").all(),
      cancellations: db.prepare("SELECT receipt_id, pdf_sha256 FROM cancellations").all(),
      customers: db.prepare("SELECT COUNT(*) FROM customers").pluck().get(),
      next: db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").pluck().get(),
      business: db.prepare("SELECT business_name FROM settings").pluck().get(),
    };
  } finally {
    db.close();
  }
};

// One synthetic source: two receipts (one cancelled), a logo, issued through the real server on real files.
let source: string;
let sourceSnapshot: Record<string, string>;
beforeAll(async () => {
  source = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-migrate-source-"));
  const server = await startServer({ config: loadConfig({ DATA_DIR: source, PORT: "0" }), pdf: new FakePdfRenderer(), log: () => {} });
  const call = async (method: string, url: string, body?: unknown, type = "application/json") => {
    const res = await fetch(server.url + url, {
      method,
      headers: body === undefined ? {} : { "content-type": type },
      body: body === undefined ? undefined : body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body),
    });
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json();
  };
  try {
    await call("PUT", "/api/settings", VALID_SETTINGS);
    await call("PUT", "/api/settings/logo", TINY_PNG, "image/png");
    const customer = await call("POST", "/api/customers", { name: "לקוחה להעברה" });
    const issue = (amountAgorot: number) =>
      call("POST", "/api/receipts", { issueToken: crypto.randomUUID(), customerId: customer.id, paymentDate: todayInIsrael(), amountAgorot, paymentMethod: "cash" });
    await issue(120_000);
    const second = await issue(80_000);
    await call("POST", `/api/receipts/${second.receipt.id}/cancel`, { cancelToken: crypto.randomUUID(), reason: "טעות בסכום" });
  } finally {
    await server.close();
  }
  sourceSnapshot = snapshot(source);
});
afterAll(() => removeDir(source));
afterEach(() => {
  expect(snapshot(source)).toEqual(sourceSnapshot); // every run leaves the source byte-for-byte as it was
  for (const d of dirs.splice(0)) removeDir(d);
});

describe("migrating to the desktop data folder", () => {
  it("a dry run checks and reports, and creates nothing", () => {
    const to = path.join(tempDir(), "data");
    const r = run(source, to, false);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/receipts:\s+2 \(highest number 800006, next number 800007\)/);
    expect(r.out).toMatch(/cancellations:\s+1/);
    expect(fs.existsSync(path.dirname(to)) && fs.readdirSync(path.dirname(to))).toEqual([]);
  });

  it("applies: the target matches the source record for record and hash for hash, and the backup is kept", () => {
    const parent = tempDir();
    const to = path.join(parent, "data");
    const r = run(source, to, true);
    expect(r.code, r.out).toBe(0);
    expect(figures(path.join(to, "app.db"))).toEqual(figures(path.join(source, "app.db")));
    for (const [rel, sha] of Object.entries(sourceSnapshot)) {
      if (rel.startsWith("archive") || rel.startsWith("assets")) expect(snapshot(to)[rel]).toBe(sha);
    }
    const kept = fs.readdirSync(parent).filter((n) => n.startsWith("migration-"));
    expect(kept).toHaveLength(1);
    expect(fs.readdirSync(path.join(parent, kept[0]!))).toEqual([expect.stringMatching(/^receipt-app-backup-/)]);
  });

  it("keeps a fresh, empty target aside instead of deleting it", () => {
    const to = path.join(tempDir(), "data");
    initDatabase(loadConfig({ DATA_DIR: to })).db.close(); // the app was started once
    const r = run(source, to, true);
    expect(r.code, r.out).toBe(0);
    expect(fs.readdirSync(path.dirname(to)).filter((n) => n.startsWith("data-before-restore-"))).toHaveLength(1);
    expect(figures(path.join(to, "app.db")).receipts).toHaveLength(2);
  });

  it("never merges into a target that already holds business data", () => {
    const to = path.join(tempDir(), "data");
    const { db } = initDatabase(loadConfig({ DATA_DIR: to }));
    db.prepare("INSERT INTO customers (name, created_at, updated_at) VALUES ('לקוח קיים', '2026-01-01', '2026-01-01')").run();
    db.close();
    const before = snapshot(to);
    const r = run(source, to, true);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/already holds business data/);
    expect(snapshot(to)).toEqual(before);
    expect(fs.readdirSync(path.dirname(to))).toEqual(["data"]); // the refused run's work folder is gone
  });

  it("refuses while the app has the target open", () => {
    const to = path.join(tempDir(), "data");
    const { db } = initDatabase(loadConfig({ DATA_DIR: to }));
    lockDatabase(db, 0);
    try {
      const r = run(source, to, true);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/in use/);
    } finally {
      db.close();
    }
  });

  it("refuses a source with an interrupted issue, and a target inside the source", () => {
    const interrupted = tempDir();
    fs.cpSync(source, interrupted, { recursive: true });
    fs.mkdirSync(path.join(interrupted, "tmp", "issuing"), { recursive: true });
    fs.writeFileSync(path.join(interrupted, "tmp", "issuing", "x.pdf"), "%PDF-");
    const a = run(interrupted, path.join(tempDir(), "data"), true);
    expect(a.code).toBe(1);
    expect(a.out).toMatch(/interrupted/);

    const b = run(source, path.join(source, "desktop"), true);
    expect(b.code).toBe(1);
    expect(b.out).toMatch(/separate folders/);
  });
});
