/**
 * startServer, as the desktop app and `npm start` use it, over real files in a throwaway directory:
 * the exclusive database lock (one process per data directory), the per-launch session token, and a
 * clean close that releases everything. Synthetic data only.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../server/config.js";
import { startServer, type RunningServer } from "../server/start.js";
import { SESSION_COOKIE } from "../server/app.js";
import { removeDir } from "./helpers/app.js";
import { AUTO_BACKUP_DIR, listFullBackups, verifyFullBackup } from "../server/domain/full-backup.js";
import { FakePdfRenderer } from "./helpers/fake-pdf.js";

const dirs: string[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const d of dirs.splice(0)) removeDir(d);
});

function configFor(dataDir: string, extra: Record<string, string> = {}) {
  return loadConfig({ DATA_DIR: dataDir, PORT: "0", ...extra });
}
function newDataDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-app-start-"));
  dirs.push(d);
  return d;
}
async function start(dataDir: string, options: { accessToken?: string; lockWaitMs?: number } = {}) {
  const s = await startServer({ config: configFor(dataDir), pdf: new FakePdfRenderer(), log: () => {}, lockWaitMs: 200, ...options });
  servers.push(s);
  return s;
}

describe("one process per data directory", () => {
  it("refuses a second server on the same data directory while the first runs, and allows it after close", async () => {
    const dir = newDataDir();
    const first = await start(dir);
    await expect(start(dir)).rejects.toMatchObject({ code: "database_in_use" });
    // The first one is unaffected.
    const res = await fetch(`${first.url}/api/health`);
    expect(res.status).toBe(200);

    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const second = await start(dir);
    expect((await fetch(`${second.url}/api/health`)).status).toBe(200);
  });

  it("refuses another process, too: the lock is SQLite's, held on the file", async () => {
    const dir = newDataDir();
    await start(dir);
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "-e",
        `import { loadConfig } from "./server/config.ts";
         import { initDatabase } from "./server/db/init.ts";
         try { initDatabase(loadConfig({ DATA_DIR: process.argv[1] }), { exclusive: true, lockWaitMs: 200 }); console.log("OPENED"); }
         catch (e) { console.log("REFUSED " + e.code); }`,
        dir,
      ],
      { cwd: path.resolve(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    await new Promise((r) => child.on("exit", r));
    expect(out.trim()).toBe("REFUSED database_in_use");
  }, 30_000);

  it("close() releases the port, the database and the files", async () => {
    const dir = newDataDir();
    const s = await start(dir);
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await expect(fetch(`${s.url}/api/health`)).rejects.toThrow();
    // Nothing holds the database any more: it can be renamed (Windows refuses for open files).
    fs.renameSync(path.join(dir, "app.db"), path.join(dir, "app-moved.db"));
  });
});

describe("automatic daily full backup", () => {
  it("writes one verified full backup per day from the locked database, and not a second one", async () => {
    const dir = newDataDir();
    const autoDir = path.join(dir, "backups", AUTO_BACKUP_DIR);
    const s = await startServer({ config: configFor(dir), pdf: new FakePdfRenderer(), log: () => {}, autoBackup: true });
    servers.push(s);
    await expect.poll(() => listFullBackups(autoDir).length, { timeout: 5000 }).toBe(1);
    expect(verifyFullBackup(listFullBackups(autoDir)[0]!.path).ok).toBe(true);
    await s.close();
    servers.splice(servers.indexOf(s), 1);

    const again = await startServer({ config: configFor(dir), pdf: new FakePdfRenderer(), log: () => {}, autoBackup: true });
    servers.push(again);
    await new Promise((r) => setTimeout(r, 300));
    expect(listFullBackups(autoDir)).toHaveLength(1);
  });
});

describe("desktop session token", () => {
  it("answers only requests that carry the per-launch cookie", async () => {
    const s = await start(newDataDir(), { accessToken: "a".repeat(64) });
    expect((await fetch(`${s.url}/api/health`)).status).toBe(401);
    expect((await fetch(`${s.url}/api/health`, { headers: { cookie: `${SESSION_COOKIE}=${"b".repeat(64)}` } })).status).toBe(401);
    expect((await fetch(`${s.url}/api/health`, { headers: { cookie: `x=1; ${SESSION_COOKIE}=${"a".repeat(64)}` } })).status).toBe(200);
    const post = await fetch(`${s.url}/api/customers`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"x"}' });
    expect(post.status).toBe(401);
  });
});

describe("demo mode", () => {
  it("refuses a data directory holding a database it did not create", async () => {
    const dir = newDataDir();
    const s = await start(dir);
    await s.close();
    servers.splice(servers.indexOf(s), 1);
    await expect(startServer({ config: configFor(dir, { APP_MODE: "demo" }), pdf: new FakePdfRenderer(), log: () => {} })).rejects.toThrow(
      /demo/i,
    );
  });
});
