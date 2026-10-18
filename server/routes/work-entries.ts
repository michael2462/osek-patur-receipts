import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { BillingStatusFilter } from "../../shared/api-types.js";
import {
  createWorkEntry,
  deleteWorkEntry,
  getWorkEntry,
  listWorkEntries,
  sameDayInfo,
  updateWorkEntry,
} from "../domain/work-entries.js";
import { DomainError } from "../domain/errors.js";

const STATUSES: BillingStatusFilter[] = ["unbilled", "billed", "all"];

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DomainError("not_found", "הרישום לא נמצא.", 404);
  return id;
}

type IdParams = { Params: { id: string } };

export function workEntryRoutes(app: FastifyInstance, { db }: { db: DB }): void {
  app.get<{ Querystring: { month?: string; customerId?: string; status?: string } }>("/api/work-entries", async (req) =>
    listWorkEntries(db, {
      month: req.query.month || undefined,
      customerId: parseId(req.query.customerId),
      status: STATUSES.find((s) => s === req.query.status) ?? "all",
    }),
  );

  app.get<{ Querystring: { customerId?: string; date?: string; excludeId?: string } }>(
    "/api/work-entries/same-day",
    async (req) => {
      const customerId = parseId(req.query.customerId);
      const date = req.query.date ?? "";
      if (!customerId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { entryCount: 0, minutes: 0 };
      return sameDayInfo(db, customerId, date, parseId(req.query.excludeId));
    },
  );

  app.get<IdParams>("/api/work-entries/:id", async (req) => getWorkEntry(db, parseId(req.params.id)!));
  app.post("/api/work-entries", async (req, reply) => reply.code(201).send(createWorkEntry(db, req.body)));
  app.put<IdParams>("/api/work-entries/:id", async (req) => updateWorkEntry(db, parseId(req.params.id)!, req.body));
  app.delete<IdParams>("/api/work-entries/:id", async (req, reply) => {
    deleteWorkEntry(db, parseId(req.params.id)!);
    return reply.code(204).send();
  });
}
