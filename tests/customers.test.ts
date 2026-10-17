import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Customer, CustomerMatch } from "../shared/api-types.js";
import { compareNames, nameIncludes, normalizeName } from "../shared/customer-match.js";
import { snapshotCustomer } from "../server/domain/customers.js";
import { israeliIdWarning } from "../shared/validation.js";
import { testApp } from "./helpers/app.js";
import { addWorkEntry, insertReceipt } from "./helpers/db.js";

let t: ReturnType<typeof testApp>;
beforeEach(() => {
  t = testApp();
});
afterEach(() => t.cleanup());

async function create(body: Record<string, unknown>) {
  const res = await t.app.inject({ method: "POST", url: "/api/customers", payload: body });
  return { status: res.statusCode, body: res.json() as Customer & { fields?: Record<string, string> } };
}
const get = async (url: string) => (await t.app.inject({ method: "GET", url })).json();

describe("customers API", () => {
  it("creates a customer with only a name; optional fields are stored as null", async () => {
    const { status, body } = await create({ name: "  לקוח לדוגמה  ", email: "", phone: "" });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      name: "לקוח לדוגמה",
      taxId: null,
      email: null,
      phone: null,
      address: null,
      notes: null,
      hourlyRateAgorot: null,
      archivedAt: null,
      receiptCount: 0,
      workEntryCount: 0,
    });
  });

  it("stores every optional field", async () => {
    const { body } = await create({
      name: "סטודיו לדוגמה",
      taxId: "000-000-018",
      email: "client@example.com",
      phone: "+44 20 7946 0000",
      address: "רחוב הדוגמה 1, תל אביב",
      notes: "פרטי, לא מודפס",
      hourlyRateAgorot: 6000,
    });
    expect(body).toMatchObject({ taxId: "000-000-018", phone: "+44 20 7946 0000", hourlyRateAgorot: 6000 });
  });

  it("rejects invalid fields with Hebrew field messages", async () => {
    const { status, body } = await create({
      name: " ",
      email: "nope",
      phone: "12",
      hourlyRateAgorot: 0,
    });
    expect(status).toBe(400);
    expect(Object.keys(body.fields!).sort()).toEqual(["email", "hourlyRateAgorot", "name", "phone"]);
    expect(body.fields!.name).toBe("שדה חובה");
  });

  it("accepts any identifier as text: foreign, non-standard, or a 9-digit number with a bad check digit", async () => {
    for (const taxId of ["123456789", "GB 123 4567 89", "DE-811569869", "12-34"]) {
      const { status, body } = await create({ name: `לקוח ${taxId}`, taxId });
      expect(status).toBe(201);
      expect(body.taxId).toBe(taxId);
    }
  });

  it("warns (never blocks) only for exactly 9 digits that fail the Israeli check digit", () => {
    expect(israeliIdWarning("123456789")).toMatch(/ספרת הביקורת/);
    expect(israeliIdWarning("123-456-789")).toMatch(/ספרת הביקורת/);
    expect(israeliIdWarning("000000018")).toBeNull();
    expect(israeliIdWarning("12345678")).toBeNull(); // not 9 digits: not checked
    expect(israeliIdWarning("GB123456789")).toBeNull();
    expect(israeliIdWarning("")).toBeNull();
  });

  it("edits a customer and audits only the changed field names", async () => {
    const { body: c } = await create({ name: "לקוח א", email: "a@example.com" });
    const res = await t.app.inject({
      method: "PUT",
      url: `/api/customers/${c.id}`,
      payload: { name: "לקוח א", email: "b@example.com", hourlyRateAgorot: 7000 },
    });
    expect(res.json()).toMatchObject({ email: "b@example.com", hourlyRateAgorot: 7000 });
    const events = t.db.prepare("SELECT action, detail FROM audit_events WHERE entity = 'customer' ORDER BY id").all();
    expect(events).toEqual([
      { action: "created", detail: null },
      { action: "updated", detail: JSON.stringify({ changed: ["email", "hourlyRateAgorot"] }) },
    ]);
  });

  it("returns 404 for unknown customers", async () => {
    expect((await t.app.inject({ method: "GET", url: "/api/customers/999" })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: "/api/customers/abc" })).statusCode).toBe(404);
  });
});

describe("archive and delete (I13)", () => {
  it("hides archived customers from the default list but keeps them in 'all' and 'archived'", async () => {
    const { body: a } = await create({ name: "פעיל" });
    const { body: b } = await create({ name: "בארכיון" });
    await t.app.inject({ method: "POST", url: `/api/customers/${b.id}/archive` });

    const names = (list: Customer[]) => list.map((c) => c.name);
    expect(names(await get("/api/customers"))).toEqual(["פעיל"]);
    expect(names(await get("/api/customers?status=archived"))).toEqual(["בארכיון"]);
    expect(names(await get("/api/customers?status=all")).sort()).toEqual(["בארכיון", "פעיל"].sort());

    const restored = (await t.app.inject({ method: "POST", url: `/api/customers/${b.id}/restore` })).json();
    expect(restored.archivedAt).toBeNull();
    expect(a.id).not.toBe(b.id);
  });

  it("hard-deletes a customer nothing refers to", async () => {
    const { body: c } = await create({ name: "זמני" });
    expect((await t.app.inject({ method: "DELETE", url: `/api/customers/${c.id}` })).statusCode).toBe(204);
    expect((await t.app.inject({ method: "GET", url: `/api/customers/${c.id}` })).statusCode).toBe(404);
  });

  it("refuses to delete a customer with a receipt or work entry, and keeps the row", async () => {
    const { body: withReceipt } = await create({ name: "עם קבלה" });
    const { body: withHours } = await create({ name: "עם שעות" });
    insertReceipt(t.db, withReceipt.id, { customer_name: "עם קבלה" });
    addWorkEntry(t.db, withHours.id);

    for (const c of [withReceipt, withHours]) {
      const res = await t.app.inject({ method: "DELETE", url: `/api/customers/${c.id}` });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toMatch(/לארכיון/);
      expect((await t.app.inject({ method: "GET", url: `/api/customers/${c.id}` })).statusCode).toBe(200);
    }
    expect((await get(`/api/customers/${withReceipt.id}`)).receiptCount).toBe(1);
    expect((await get(`/api/customers/${withHours.id}`)).workEntryCount).toBe(1);
  });

  it("can archive a referenced customer; its receipt stays linked", async () => {
    const { body: c } = await create({ name: "לקוח ותיק" });
    insertReceipt(t.db, c.id, { customer_name: "לקוח ותיק" });
    const res = await t.app.inject({ method: "POST", url: `/api/customers/${c.id}/archive` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ receiptCount: 1 });
    expect(res.json().archivedAt).toMatch(/Z$/);
  });
});

describe("history is not changed by customer edits (I11)", () => {
  it("snapshots the identity fields, and later edits leave the receipt's snapshot alone", async () => {
    const { body: c } = await create({ name: "לקוח א", taxId: "000000018", address: "כתובת ישנה" });
    const snapshot = snapshotCustomer(t.db, c.id);
    expect(snapshot).toEqual({ name: "לקוח א", taxId: "000000018", address: "כתובת ישנה", email: null, phone: null });
    const r = insertReceipt(t.db, c.id, { customer_name: snapshot.name, customer_snapshot: JSON.stringify(snapshot) });

    await t.app.inject({
      method: "PUT",
      url: `/api/customers/${c.id}`,
      payload: { name: "לקוח א בע״מ", address: "כתובת חדשה", hourlyRateAgorot: 9000 },
    });

    const row = t.db.prepare("SELECT customer_name, customer_snapshot FROM receipts WHERE id = ?").get(r) as {
      customer_name: string;
      customer_snapshot: string;
    };
    expect(row.customer_name).toBe("לקוח א");
    expect(JSON.parse(row.customer_snapshot)).toEqual(snapshot);
  });

  it("changing the default rate doesn't change existing work entries", async () => {
    const { body: c } = await create({ name: "לקוח שעות", hourlyRateAgorot: 6000 });
    const w = addWorkEntry(t.db, c.id, 480, 6000);
    await t.app.inject({ method: "PUT", url: `/api/customers/${c.id}`, payload: { name: "לקוח שעות", hourlyRateAgorot: 8000 } });
    expect(t.db.prepare("SELECT hourly_rate_agorot FROM work_entries WHERE id = ?").pluck().get(w)).toBe(6000);
  });
});

describe("duplicate warning", () => {
  it("finds same and similar names, including archived ones, without blocking creation", async () => {
    const { body: a } = await create({ name: "דנה כהן" });
    const { body: b } = await create({ name: "סטודיו אור בע\"מ" });
    await t.app.inject({ method: "POST", url: `/api/customers/${b.id}/archive` });

    const similar = (name: string, exclude?: number) =>
      get(`/api/customers/similar?name=${encodeURIComponent(name)}${exclude ? `&excludeId=${exclude}` : ""}`) as Promise<
        CustomerMatch[]
      >;
    expect(await similar("דנה כהן")).toEqual([{ id: a.id, name: "דנה כהן", archived: false, kind: "same" }]);
    expect(await similar("סטודיו אור")).toEqual([{ id: b.id, name: "סטודיו אור בע\"מ", archived: true, kind: "same" }]);
    expect((await similar("דנה כהו"))[0]?.kind).toBe("similar");
    expect(await similar("יוסי לוי")).toEqual([]);
    expect(await similar("דנה כהן", a.id)).toEqual([]);

    // Same name is allowed: the warning is advisory only.
    expect((await create({ name: "דנה כהן" })).status).toBe(201);
  });

  it("normalises Hebrew names for matching", () => {
    expect(normalizeName("  דנה כהן-לוי בע״מ ")).toBe("דנה כהנ לוי");
    expect(normalizeName("שָׁלוֹם")).toBe("שלומ");
    expect(compareNames("כהן דנה", "דנה כהן")).toBe("same");
    expect(compareNames("Studio Or Ltd.", "studio or")).toBe("same");
    expect(compareNames("דנה", "דנה כהן")).toBe("similar");
    expect(compareNames("מיכל לוי", "מיכאל לוי")).toBe("similar");
    expect(compareNames("אבי", "אבן")).toBe(null); // too short for a typo match
    expect(compareNames("רון", "דן")).toBe(null);
    expect(nameIncludes("דנה כהן", "כהן")).toBe(true);
    expect(nameIncludes("דנה כהן", "")).toBe(true);
    expect(nameIncludes("דנה כהן", "לוי")).toBe(false);
  });
});
