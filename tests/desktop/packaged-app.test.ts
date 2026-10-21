/**
 * Smoke test of the packaged Windows app (release/win-unpacked/ReceiptApp.exe, from `npm run
 * desktop:build`), run as a user runs it: no terminal, no dev server. Everything happens in a throwaway
 * data root (--data-root), with synthetic data only; the real data folder is never involved.
 *
 * Covers: startup and data initialization, the security boundary (no Node in the page, the local server
 * refuses requests without the session), preview and issue, the stored PDF, cancellation, a verified
 * full backup, a second instance, a clean exit that releases the database, persistence across a restart,
 * demo mode in its own folder, and the package contents. Skipped when the app hasn't been built.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../../server/db/connection.js";
import { lockDatabase } from "../../server/db/init.js";
import { inspectPdf } from "../helpers/pdf.js";
import { removeDir } from "../helpers/app.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const exe = path.join(root, "release", "win-unpacked", "ReceiptApp.exe");
const built = process.platform === "win32" && fs.existsSync(exe);
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Running {
  child: ChildProcess;
  browser: Browser;
  page: Page;
  origin: string;
}

let dataRoot: string;
let demoRoot: string;
let port = 9400 + Math.floor(Math.random() * 400);

/** Starts the exe and connects to its window. ELECTRON_RUN_AS_NODE is set on purpose: the fuse must ignore it. */
async function launch(rootDir: string, extra: string[] = []): Promise<Running> {
  port += 1;
  const child = spawn(exe, [`--data-root=${rootDir}`, `--remote-debugging-port=${port}`, ...extra], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "ignore",
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { url: string; type: string }[];
      if (targets.some((t) => t.type === "page" && t.url.startsWith("http://127.0.0.1"))) break;
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null) throw new Error(`ReceiptApp.exe exited early (${child.exitCode})`);
    await sleep(250);
  }
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  const page = (await browser.pages()).find((p) => p.url().startsWith("http://127.0.0.1"));
  if (!page) throw new Error("the app window did not open");
  await page.waitForFunction(() => document.querySelector(".shell") !== null, { timeout: 15_000 });
  return { child, browser, page, origin: new URL(page.url()).origin };
}

/** Closes the window as a user does, and waits for the process to finish its shutdown. */
async function closeApp(app: Running): Promise<number | null> {
  await app.browser.disconnect();
  spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${app.child.pid}).CloseMainWindow() | Out-Null`]);
  const deadline = Date.now() + 20_000;
  while (app.child.exitCode === null && Date.now() < deadline) await sleep(200);
  return app.child.exitCode;
}

/** A JSON request from inside the window (same origin, with the window's session). */
function api<T = unknown>(app: Running, method: string, url: string, body?: unknown) {
  return app.page.evaluate(
    async (method, url, body) => {
      const res = await fetch(url, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    method,
    url,
    body,
  ) as Promise<{ status: number; body: T }>;
}

function download(app: Running, url: string): Promise<Buffer> {
  return app.page
    .evaluate(async (url) => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return btoa(s);
    }, url)
    .then((b64) => Buffer.from(b64, "base64"));
}

const log = () => fs.readFileSync(path.join(dataRoot, "logs", "main.log"), "utf8");

beforeAll(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-packaged-"));
  demoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-packaged-demo-"));
});
afterAll(() => {
  spawnSync("powershell", ["-NoProfile", "-Command", "Get-Process ReceiptApp -ErrorAction SilentlyContinue | Stop-Process -Force"]);
  removeDir(dataRoot);
  removeDir(demoRoot);
});

describe.skipIf(!built)("packaged app (ReceiptApp.exe)", () => {
  let app: Running;
  let receipt: { id: number; number: number; pdfSha256: string };

  it("starts on its own: serves the built UI on 127.0.0.1, creates its data folder and a verified backup", async () => {
    app = await launch(dataRoot);
    expect(app.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await app.page.title()).toBe("קבלות");
    expect(fs.existsSync(path.join(dataRoot, "data", "app.db"))).toBe(true);
    expect(fs.readdirSync(path.join(dataRoot, "data", "backups", "full"))).toHaveLength(1);
    expect(log()).toMatch(/server on http:\/\/127\.0\.0\.1:\d+/);
    const health = await api<{ desktop: { version: string } | null; demo: boolean; nextReceiptNumber: number }>(app, "GET", "/api/health");
    expect(health.body.desktop?.version).toBe(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
    expect(health.body.demo).toBe(false);
    expect(health.body.nextReceiptNumber).toBe(800005);
  });

  it("keeps the page away from Node, and the local server away from anything but the window", async () => {
    const page = await app.page.evaluate(() => ({
      require: typeof (globalThis as { require?: unknown }).require,
      process: typeof (globalThis as { process?: unknown }).process,
      bridge: Object.keys((window as unknown as { receiptDesktop?: object }).receiptDesktop ?? {}).sort(),
    }));
    expect(page.require).toBe("undefined");
    expect(page.process).toBe("undefined");
    expect(page.bridge).toEqual(["chooseBackupFolder", "isDesktop", "openDataFolder", "restoreBackup", "showFolder"]);
    // Another program on this computer, without the window's session cookie.
    expect((await fetch(`${app.origin}/api/health`)).status).toBe(401);
    expect((await fetch(`${app.origin}/api/receipts`)).status).toBe(401);
  });

  it("previews (a marked draft that uses no number) and issues a receipt whose PDF is stored once", async () => {
    expect((await api(app, "PUT", "/api/settings", { businessName: "סטודיו לבדיקה", idLabel: "עוסק פטור", businessId: "000000018", email: "test@example.com", phone: null, customerLabel: "עבור" })).status).toBe(200);
    const customer = await api<{ id: number }>(app, "POST", "/api/customers", { name: "לקוחה לבדיקה" });
    const form = { issueToken: crypto.randomUUID(), customerId: customer.body.id, paymentDate: new Date().toISOString().slice(0, 10), amountAgorot: 98_765, paymentMethod: "cash", description: "בדיקת אפליקציה ארוזה" };

    const preview = await app.page.evaluate(async (form) => {
      const res = await fetch("/api/receipts/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(form) });
      return { status: res.status, type: res.headers.get("content-type"), size: (await res.arrayBuffer()).byteLength };
    }, form);
    expect(preview).toMatchObject({ status: 200, type: "application/pdf" });
    expect((await api<{ nextReceiptNumber: number }>(app, "GET", "/api/health")).body.nextReceiptNumber).toBe(800005);

    const issued = await api<{ receipt: typeof receipt }>(app, "POST", "/api/receipts", form);
    expect(issued.status).toBe(201);
    receipt = issued.body.receipt;
    expect(receipt.number).toBe(800005);
    const again = await api<{ replayed: boolean }>(app, "POST", "/api/receipts", form);
    expect(again.body.replayed).toBe(true); // a retried request never issues twice

    const pdf = await download(app, `/api/receipts/${receipt.id}/pdf`);
    expect(sha256(pdf)).toBe(receipt.pdfSha256);
    const s = inspectPdf(pdf);
    expect(s.pageCount).toBe(1);
    expect(s.lang).toBe("he");
    expect(s.hasSignature).toBe(false);
    expect(s.fonts.every((f) => /Heebo/.test(f.baseFont) && f.embedded)).toBe(true);
    const stored = fs.readdirSync(path.join(dataRoot, "data", "archive"), { recursive: true }).map(String).filter((f) => f.endsWith(".pdf"));
    expect(stored).toHaveLength(1);
    expect(sha256(fs.readFileSync(path.join(dataRoot, "data", "archive", stored[0]!)))).toBe(receipt.pdfSha256);
  });

  it("cancels with a separate document and leaves the original byte for byte", async () => {
    const res = await api<{ receipt: { status: string; cancellation: { pdfSha256: string } } }>(app, "POST", `/api/receipts/${receipt.id}/cancel`, {
      cancelToken: crypto.randomUUID(),
      reason: "בדיקת ביטול",
    });
    expect(res.status).toBe(201);
    expect(res.body.receipt.status).toBe("cancelled");
    expect(sha256(await download(app, `/api/receipts/${receipt.id}/cancellation.pdf`))).toBe(res.body.receipt.cancellation.pdfSha256);
    expect(sha256(await download(app, `/api/receipts/${receipt.id}/pdf`))).toBe(receipt.pdfSha256);
  });

  it("makes a full backup and verifies it", async () => {
    const made = await api<{ path: string; receiptCount: number; verified: boolean }>(app, "POST", "/api/backups", {});
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ receiptCount: 1, verified: true });
    const check = await api<{ ok: boolean; receipts: { cancellations: number } }>(app, "POST", "/api/backups/verify", { path: made.body.path });
    expect(check.body.ok).toBe(true);
    expect(check.body.receipts.cancellations).toBe(1);
  });

  it("a second launch on the same data hands over to the running window and exits", async () => {
    const second = spawnSync(exe, [`--data-root=${dataRoot}`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 20_000 });
    expect(second.status).toBe(0);
    expect((await api(app, "GET", "/api/health")).status).toBe(200);
  });

  it("closes cleanly: the backend stops and the database is released", async () => {
    expect(await closeApp(app)).toBe(0);
    expect(log()).toMatch(/INFO stopped/);
    const db = openDatabase(path.join(dataRoot, "data", "app.db"), { timeoutMs: 0 });
    try {
      expect(() => lockDatabase(db, 0)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("keeps everything across a restart", async () => {
    app = await launch(dataRoot);
    const list = await api<{ number: number; status: string }[]>(app, "GET", "/api/receipts");
    expect(list.body).toEqual([expect.objectContaining({ number: 800005, status: "cancelled" })]);
    expect((await api<{ nextReceiptNumber: number }>(app, "GET", "/api/health")).body.nextReceiptNumber).toBe(800006);
    expect((await api<{ backups: unknown[] }>(app, "GET", "/api/backups")).body.backups).toHaveLength(2); // no second automatic backup today
    expect(await closeApp(app)).toBe(0);
  });

  it("runs demo mode in its own folder, marked DEMO, without touching the real data", async () => {
    const before = fs.statSync(path.join(dataRoot, "data", "app.db")).mtimeMs;
    const demo = await launch(demoRoot, ["--demo"]);
    try {
      expect((await api<{ demo: boolean }>(demo, "GET", "/api/health")).body.demo).toBe(true);
      expect(await demo.page.title()).toMatch(/DEMO/);
      expect(await demo.page.$(".demo-banner")).not.toBeNull();
      expect(fs.existsSync(path.join(demoRoot, "data", "DEMO-DATA.txt"))).toBe(true);
    } finally {
      expect(await closeApp(demo)).toBe(0);
    }
    expect(fs.statSync(path.join(dataRoot, "data", "app.db")).mtimeMs).toBe(before);
  });

  it("contains only the app: no data, databases, PDFs, receipt examples or secrets", () => {
    const asar = createRequire(import.meta.url)("@electron/asar") as { listPackage: (p: string) => string[] };
    const files = asar.listPackage(path.join(root, "release", "win-unpacked", "resources", "app.asar")).map((f) => f.replace(/\\/g, "/"));
    expect(files).toContain("/main.mjs");
    expect(files).toContain("/web/index.html");
    const forbidden = files.filter((f) => /\.(db|sqlite3?|pdf|pem|key)$|\.db-(wal|shm)$|\/\.env|\/data\/|receipt-candidates|\/receipts\/|receipt-(analysis|template-spec|data-model)/i.test(f));
    expect(forbidden).toEqual([]);
  });
});
