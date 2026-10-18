import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { WorkEntriesResponse, WorkEntry } from "../shared/api-types.js";
import { todayInIsrael } from "../shared/format.js";
import { addMonths, entryAmountAgorot, formatHours, monthLabel, parseHours } from "../shared/hours.js";
import { testApp } from "./helpers/app.js";
import { cancel, insertReceipt, linkWork } from "./helpers/db.js";

let t: ReturnType<typeof testApp>;
let alice: number;
let bob: number;

beforeEach(async () => {
  t = testApp();
  alice = (await post("/api/customers", { name: "לקוחה א", hourlyRateAgorot: 6000 })).json().id;
  bob = (await post("/api/customers", { name: "לקוח ב" })).json().id;
});
afterEach(() => t.cleanup());

function post(url: string, payload: unknown) {
  return t.app.inject({ method: "POST", url, payload: payload as object });
}
async function addEntry(body: Record<string, unknown>) {
  const res = await post("/api/work-entries", { workDate: "2026-10-01", customerId: alice, minutes: 480, ...body });
  return { status: res.statusCode, body: res.json() as WorkEntry & { fields?: Record<string, string> } };
}
async function list(query = ""): Promise<WorkEntriesResponse> {
  return (await t.app.inject({ method: "GET", url: `/api/work-entries${query}` })).json();
}
const put = (id: number, payload: unknown) =>
  t.app.inject({ method: "PUT", url: `/api/work-entries/${id}`, payload: payload as object });
const del = (id: number) => t.app.inject({ method: "DELETE", url: `/api/work-entries/${id}` });

describe("hours arithmetic (integer minutes, integer agorot)", () => {
  it("parses hours as typed into whole minutes", () => {
    expect(parseHours("3")).toBe(180);
    expect(parseHours("3.5")).toBe(210);
    expect(parseHours("3,5")).toBe(210);
    expect(parseHours("3:20")).toBe(200);
    expect(parseHours("0.25")).toBe(15);
    expect(parseHours("7.75")).toBe(465);
    expect(parseHours("24")).toBe(1440);
    for (const bad of ["", "0", "0:00", "24.5", "25", "3.33", "3:60", "abc", "-1", "1.234"]) {
      expect(parseHours(bad), bad).toBeNull();
    }
  });

  it("formats minutes as H:MM for display and editing", () => {
    expect(formatHours(20)).toBe("0:20");
    expect(formatHours(90)).toBe("1:30");
    expect(formatHours(210)).toBe("3:30");
    expect(formatHours(180)).toBe("3:00");
    expect(formatHours(200)).toBe("3:20");
    expect(formatHours(1440)).toBe("24:00");
    expect(formatHours(10_170)).toBe("169:30");
    // The edit field shows the same text, and it parses back to the same minutes.
    for (const m of [1, 15, 20, 90, 200, 210, 465, 1440]) expect(parseHours(formatHours(m))).toBe(m);
  });

  it("computes amounts exactly: 32 h × ₪60 = ₪1,920.00; rounding is half-up per entry", () => {
    expect(entryAmountAgorot(32 * 60, 6000)).toBe(192_000);
    expect(entryAmountAgorot(20, 100)).toBe(33); // 33.33 agorot → 33
    expect(entryAmountAgorot(30, 1)).toBe(1); // 0.5 agora → 1
    expect(entryAmountAgorot(10, 1)).toBe(0);
  });

  it("navigates months", () => {
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(monthLabel("2026-10")).toMatch(/אוקטובר 2026/);
  });
});

describe("work entries API", () => {
  it("prefills the rate from the customer's default and stores a copy", async () => {
    const { status, body } = await addEntry({});
    expect(status).toBe(201);
    expect(body).toMatchObject({ minutes: 480, hourlyRateAgorot: 6000, amountAgorot: 48_000, billedReceiptId: null });

    await t.app.inject({ method: "PUT", url: `/api/customers/${alice}`, payload: { name: "לקוחה א", hourlyRateAgorot: 9000 } });
    const after = (await t.app.inject({ method: "GET", url: `/api/work-entries/${body.id}` })).json();
    expect(after.hourlyRateAgorot).toBe(6000);
  });

  it("allows overriding the rate per entry, or no rate at all", async () => {
    expect((await addEntry({ hourlyRateAgorot: 7500 })).body).toMatchObject({ hourlyRateAgorot: 7500, amountAgorot: 60_000 });
    expect((await addEntry({ hourlyRateAgorot: null })).body).toMatchObject({ hourlyRateAgorot: null, amountAgorot: null });
    expect((await addEntry({ customerId: bob })).body).toMatchObject({ hourlyRateAgorot: null }); // no default
  });

  it("validates input with Hebrew field messages", async () => {
    const tomorrow = new Date(Date.now() + 36 * 3600_000).toISOString().slice(0, 10);
    const cases: [Record<string, unknown>, string][] = [
      [{ minutes: 0 }, "minutes"],
      [{ minutes: 1441 }, "minutes"],
      [{ minutes: 90.5 }, "minutes"],
      [{ workDate: "2026-02-30" }, "workDate"],
      [{ workDate: tomorrow > todayInIsrael() ? tomorrow : "2999-01-01" }, "workDate"],
      [{ customerId: undefined }, "customerId"],
      [{ customerId: 9999 }, "customerId"],
      [{ hourlyRateAgorot: 0 }, "hourlyRateAgorot"],
    ];
    for (const [body, field] of cases) {
      const res = await addEntry(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(Object.keys(res.body.fields!)).toContain(field);
    }
  });

  it("refuses new hours for an archived customer (API and DB)", async () => {
    await post(`/api/customers/${bob}/archive`, {});
    const res = await addEntry({ customerId: bob });
    expect(res.status).toBe(400);
    expect(res.body.fields!.customerId).toMatch(/בארכיון/);
    expect(() =>
      t.db
        .prepare(
          "INSERT INTO work_entries (work_date, customer_id, minutes, created_at, updated_at) VALUES ('2026-10-01', ?, 60, 'x', 'x')",
        )
        .run(bob),
    ).toThrow(/archived/);
  });

  it("keeps an archived customer's existing entries visible and editable in place", async () => {
    const { body: e } = await addEntry({ customerId: bob });
    await post(`/api/customers/${bob}/archive`, {});
    const listed = (await list("?month=2026-10")).entries.find((x) => x.id === e.id)!;
    expect(listed).toMatchObject({ customerName: "לקוח ב", customerArchived: true });
    const res = await put(e.id, { workDate: "2026-10-01", customerId: bob, minutes: 300, description: "תיקון" });
    expect(res.statusCode).toBe(200);
    // ...but an entry can't be moved onto an archived customer
    const { body: other } = await addEntry({});
    expect((await put(other.id, { workDate: "2026-10-01", customerId: bob, minutes: 60 })).statusCode).toBe(400);
  });

  it("allows several entries for the same customer and day, and reports them", async () => {
    const { body: first } = await addEntry({ minutes: 120 });
    await addEntry({ minutes: 90 });
    const info = (await t.app.inject({ method: "GET", url: `/api/work-entries/same-day?customerId=${alice}&date=2026-10-01` })).json();
    expect(info).toEqual({ entryCount: 2, minutes: 210 });
    const excl = (
      await t.app.inject({
        method: "GET",
        url: `/api/work-entries/same-day?customerId=${alice}&date=2026-10-01&excludeId=${first.id}`,
      })
    ).json();
    expect(excl).toEqual({ entryCount: 1, minutes: 90 });
  });

  it("edits and deletes unbilled entries, with audit events", async () => {
    const { body: e } = await addEntry({});
    const res = await put(e.id, { workDate: "2026-10-02", customerId: alice, minutes: 450, description: "סדנה", hourlyRateAgorot: 6000 });
    expect(res.json()).toMatchObject({ workDate: "2026-10-02", minutes: 450, amountAgorot: 45_000 });
    expect((await del(e.id)).statusCode).toBe(204);
    const actions = t.db.prepare("SELECT action FROM audit_events WHERE entity = 'work_entry'").pluck().all();
    expect(actions).toEqual(["created", "updated", "deleted"]);
  });
});

describe("listing, filters and totals", () => {
  beforeEach(async () => {
    // October: Alice 4 × 8 h at ₪60 (= 32 h, ₪1,920), Bob 2.5 h with no rate. September: Alice 1 h.
    for (const d of ["2026-10-01", "2026-10-05", "2026-10-08", "2026-10-12"]) await addEntry({ workDate: d });
    await addEntry({ workDate: "2026-10-10", customerId: bob, minutes: 150 });
    await addEntry({ workDate: "2026-09-30", minutes: 60 });
  });

  it("lists the month newest first with exact totals", async () => {
    const r = await list("?month=2026-10");
    expect(r.entries.map((e) => e.workDate)).toEqual(["2026-10-12", "2026-10-10", "2026-10-08", "2026-10-05", "2026-10-01"]);
    expect(r.totals).toEqual({ entryCount: 5, minutes: 32 * 60 + 150, amountAgorot: 192_000, unratedMinutes: 150 });
  });

  it("totals per customer for the month, regardless of the customer filter", async () => {
    const r = await list(`?month=2026-10&customerId=${alice}`);
    expect(r.entries).toHaveLength(4);
    expect(r.totals).toMatchObject({ minutes: 1920, amountAgorot: 192_000 });
    expect(r.byCustomer.map((c) => [c.customerName, c.minutes, c.amountAgorot])).toEqual([
      ["לקוחה א", 1920, 192_000],
      ["לקוח ב", 150, 0],
    ]);
  });

  it("filters by billing status; billed entries lock, and cancelling the receipt unlocks them", async () => {
    const entries = (await list(`?month=2026-10&customerId=${alice}`)).entries;
    const [a, b] = entries as [WorkEntry, WorkEntry];
    const receipt = insertReceipt(t.db, alice, { customer_name: "לקוחה א" });
    linkWork(t.db, receipt, a.id);
    linkWork(t.db, receipt, b.id); // several entries → one receipt

    const billed = await list("?month=2026-10&status=billed");
    expect(billed.entries.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
    expect(billed.entries[0]).toMatchObject({ billedReceiptNumber: 800005, everBilled: true });
    expect((await list("?month=2026-10&status=unbilled")).totals.entryCount).toBe(3);

    // Locked: no edit, no delete (domain and DB)
    const edit = await put(a.id, { workDate: a.workDate, customerId: alice, minutes: 60 });
    expect(edit.statusCode).toBe(409);
    expect((await del(a.id)).statusCode).toBe(409);
    expect(() => t.db.prepare("UPDATE work_entries SET minutes = 60 WHERE id = ?").run(a.id)).toThrow(/billed/);

    // Cancelling the receipt returns them to unbilled: editable again, but kept (not deletable) for history
    cancel(t.db, receipt);
    expect((await list("?month=2026-10&status=unbilled")).totals.entryCount).toBe(5);
    const reopened = await put(a.id, { workDate: a.workDate, customerId: alice, minutes: 420 });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({ billedReceiptId: null, everBilled: true, minutes: 420 });
    const delRes = await del(a.id);
    expect(delRes.statusCode).toBe(409);
    expect(delRes.json().message).toMatch(/היסטוריה/);
  });

  it("rejects a malformed month", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/work-entries?month=2026-13" })).statusCode).toBe(400);
  });
});
