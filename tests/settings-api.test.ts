import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testApp, VALID_SETTINGS, TINY_PNG } from "./helpers/app.js";
import { isValidIsraeliId, isValidPhone } from "../shared/validation.js";
import { formatMoney, parseMoney, formatDate, todayInIsrael, parseDisplayDate, formatDateTime, addDays } from "../shared/format.js";

let t: ReturnType<typeof testApp>;
beforeEach(() => {
  t = testApp();
});
afterEach(async () => {
  await t.cleanup();
});

const put = (url: string, payload: unknown) => t.app.inject({ method: "PUT", url, payload: payload as object });

describe("settings", () => {
  it("starts empty and reports which required fields are missing", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/settings" });
    expect(res.statusCode).toBe(200);
    const s = res.json();
    expect(s.missing).toEqual(["businessName", "businessId", "email"]);
    expect(s.nextReceiptNumber).toBe(800005);
  });

  it("saves valid settings, normalises an empty phone to null, and audits the change", async () => {
    const res = await put("/api/settings", { ...VALID_SETTINGS, phone: "  " });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ businessName: "עסק לדוגמה", phone: null, missing: [] });
    const events = t.db.prepare("SELECT action, detail FROM audit_events").all() as { action: string; detail: string }[];
    expect(events.map((e) => e.action)).toEqual(["settings_changed"]);
    expect(JSON.parse(events[0]!.detail).changed).toContain("businessId");
  });

  it("rejects invalid fields with Hebrew field messages and changes nothing", async () => {
    const res = await put("/api/settings", { ...VALID_SETTINGS, businessId: "111111111", email: "nope" });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(Object.keys(body.fields).sort()).toEqual(["businessId", "email"]);
    expect(body.fields.businessId).toMatch(/מספר עוסק/);
    const after = (await t.app.inject({ method: "GET", url: "/api/settings" })).json();
    expect(after.businessId).toBe("");
  });
});

describe("receipt counter (forward only)", () => {
  it("moves forward, rejects going back, and audits", async () => {
    expect((await put("/api/settings/receipt-counter", { nextNumber: 800010 })).json().nextReceiptNumber).toBe(800010);
    const back = await put("/api/settings/receipt-counter", { nextNumber: 800009 });
    expect(back.statusCode).toBe(409);
    expect(back.json().message).toMatch(/רק להגדיל/);
    expect((await put("/api/settings/receipt-counter", { nextNumber: 800010 })).statusCode).toBe(200); // no-op
    const actions = t.db.prepare("SELECT action FROM audit_events").pluck().all();
    expect(actions).toEqual(["counter_changed"]);
  });

  it("rejects non-integers", async () => {
    expect((await put("/api/settings/receipt-counter", { nextNumber: 800010.5 })).statusCode).toBe(400);
    expect((await put("/api/settings/receipt-counter", { nextNumber: "800010" })).statusCode).toBe(400);
  });
});

describe("logo and signature assets", () => {
  const upload = (kind: string, body: Buffer, type = "image/png") =>
    t.app.inject({ method: "PUT", url: `/api/settings/${kind}`, payload: body, headers: { "content-type": type } });

  it("stores a PNG by content hash, serves it safely, and deduplicates", async () => {
    const res = await upload("logo", TINY_PNG);
    expect(res.statusCode).toBe(200);
    const sha = res.json().logoSha256;
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const asset = await t.app.inject({ method: "GET", url: `/api/assets/${sha}` });
    expect(asset.headers["content-type"]).toBe("image/png");
    expect(asset.headers["content-security-policy"]).toContain("sandbox");
    expect(asset.rawPayload.equals(TINY_PNG)).toBe(true);
    await upload("signature", TINY_PNG);
    expect(t.db.prepare("SELECT COUNT(*) FROM assets").pluck().get()).toBe(1);
  });

  it("rejects non-images, mislabelled files and active SVG", async () => {
    expect((await upload("logo", Buffer.from("hello"), "image/png")).statusCode).toBe(400);
    const evil = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const res = await upload("logo", evil, "image/svg+xml");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("unsafe_svg");
    const ok = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    expect((await upload("logo", ok, "image/svg+xml")).statusCode).toBe(200);
  });

  it("clearing the logo keeps the asset (old receipts may embed it)", async () => {
    const sha = (await upload("logo", TINY_PNG)).json().logoSha256;
    const cleared = await t.app.inject({ method: "DELETE", url: "/api/settings/logo" });
    expect(cleared.json().logoSha256).toBeNull();
    expect((await t.app.inject({ method: "GET", url: `/api/assets/${sha}` })).statusCode).toBe(200);
  });

  it("never overwrites a stored file", async () => {
    await upload("logo", TINY_PNG);
    const sha = t.db.prepare("SELECT path FROM assets").pluck().get() as string;
    expect(() => t.files.writeNew(sha, Buffer.from("x"))).toThrow(/EEXIST/);
    expect(() => t.files.writeNew("../escape.txt", Buffer.from("x"))).toThrow(/escapes/);
  });
});

describe("shared helpers", () => {
  it("validates Israeli IDs and phones", () => {
    expect(isValidIsraeliId("000000018")).toBe(true);
    expect(isValidIsraeliId("111111111")).toBe(false);
    expect(isValidIsraeliId("12345678a")).toBe(false);
    expect(isValidPhone("050-1234567")).toBe(true);
    expect(isValidPhone("+972501234567")).toBe(true);
    expect(isValidPhone("12")).toBe(false);
  });

  it("reads typed dates day-first and shows timestamps as DD/MM/YYYY HH:MM in Israel time", () => {
    const today = "2026-10-18";
    expect(parseDisplayDate("18/10/2026", today)).toBe("2026-10-18");
    expect(parseDisplayDate("1.2.26", today)).toBe("2026-02-01");
    expect(parseDisplayDate("05-09-2025", today)).toBe("2025-09-05");
    expect(parseDisplayDate("3/4", today)).toBe("2026-04-03");
    expect(parseDisplayDate("18102026", today)).toBe("2026-10-18");
    expect(parseDisplayDate("181026", today)).toBe("2026-10-18");
    for (const bad of ["", "31/02/2026", "13/13/2026", "2026-10-18", "abc", "1/1/1999", "18/10/202"]) {
      expect(parseDisplayDate(bad, today), bad).toBeNull();
    }
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(formatDateTime("2026-10-18T12:37:00.000Z")).toBe("18/10/2026 15:37");
    expect(formatDateTime("2026-01-05T22:05:00.000Z")).toBe("06/01/2026 00:05"); // winter time, next day in Israel
  });

  it("formats money and dates", () => {
    expect(formatMoney(192000)).toBe("₪ 1,920.00");
    expect(formatMoney(341250)).toBe("₪ 3,412.50");
    expect(parseMoney("1,920.5")).toBe(192050);
    expect(parseMoney("₪ 3,412.50")).toBe(341250);
    expect(parseMoney("12.345")).toBeNull();
    expect(parseMoney("-5")).toBeNull();
    expect(formatDate("2026-10-14")).toBe("14/10/2026");
    // 22:30 UTC on 16 Oct is already 17 Oct in Israel.
    expect(todayInIsrael(new Date("2026-10-16T22:30:00Z"))).toBe("2026-10-17");
  });
});
