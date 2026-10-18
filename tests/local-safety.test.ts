/**
 * Local-only safeguards: requests must be addressed to this machine (DNS rebinding), changes must not
 * come from another site's page, the UI can't be framed, and demo mode can't open the real data.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEMO_MARKER, demoDataDirProblem, markDemoDataDir } from "../server/demo.js";
import { testApp, VALID_SETTINGS } from "./helpers/app.js";

describe("requests from outside this machine", () => {
  let t: ReturnType<typeof testApp>;
  beforeEach(() => (t = testApp()));
  afterEach(() => t.cleanup());

  it("serves requests addressed to localhost or 127.0.0.1 on any port", async () => {
    for (const host of ["127.0.0.1:4317", "localhost:5173", "LOCALHOST", "[::1]:4317"]) {
      expect((await t.app.inject({ method: "GET", url: "/api/settings", headers: { host } })).statusCode, host).toBe(200);
    }
  });

  it("refuses a request addressed to another host name (DNS rebinding), reads included", async () => {
    for (const host of ["attacker.example:4317", "127.0.0.1.attacker.example", "localhost.attacker.example:4317"]) {
      const res = await t.app.inject({ method: "GET", url: "/api/settings", headers: { host } });
      expect(res.statusCode, host).toBe(421);
      expect(res.body).not.toContain("businessName");
    }
  });

  it("refuses changes sent from another site's page", async () => {
    const put = (origin: string) =>
      t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS, headers: { origin } });
    expect((await put("http://evil.example")).statusCode).toBe(403);
    expect((await put("null")).statusCode).toBe(403);
    expect((await put("http://127.0.0.1:5173")).statusCode).toBe(200);
    expect((await put("http://localhost:4317")).statusCode).toBe(200);
    // No Origin at all (curl, the tests themselves) is not a browser page of another site.
    expect((await t.app.inject({ method: "PUT", url: "/api/settings", payload: VALID_SETTINGS })).statusCode).toBe(200);
  });

  it("can't be framed by another page", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/health" });
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("demo mode never opens the real data", () => {
  let root: string;
  let real: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-demo-guard-"));
    real = path.join(root, "data");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "app.db"), "");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("refuses the real data directory however it is spelled", () => {
    const spellings = [real, `${real}${path.sep}`, path.join(real, "..", "data")];
    if (process.platform === "win32") spellings.push(real.toUpperCase(), real.replace(/data$/, "DATA"));
    for (const dir of spellings) expect(demoDataDirProblem(dir, real), dir).toMatch(/real data directory/);
  });

  it("refuses a directory through a junction to the real one", () => {
    const link = path.join(root, "link");
    fs.symlinkSync(real, link, "junction");
    expect(demoDataDirProblem(link, real)).toMatch(/real data directory/);
  });

  it("refuses any other directory holding a database demo mode did not create (e.g. a copy of the real data)", () => {
    const copy = path.join(root, "copy");
    fs.mkdirSync(copy);
    fs.copyFileSync(path.join(real, "app.db"), path.join(copy, "app.db"));
    expect(demoDataDirProblem(copy, real)).toMatch(new RegExp(DEMO_MARKER));
  });

  it("accepts a new directory, and its own demo directory on later starts", () => {
    const demo = path.join(root, "demo");
    expect(demoDataDirProblem(demo, real)).toBeNull();
    markDemoDataDir(demo);
    fs.writeFileSync(path.join(demo, "app.db"), "");
    expect(demoDataDirProblem(demo, real)).toBeNull();
  });
});
