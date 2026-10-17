import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { CustomerStatusFilter } from "../../shared/api-types.js";
import {
  createCustomer,
  deleteCustomer,
  findSimilarCustomers,
  getCustomer,
  listCustomers,
  setCustomerArchived,
  updateCustomer,
} from "../domain/customers.js";
import { DomainError } from "../domain/errors.js";

const STATUSES: CustomerStatusFilter[] = ["active", "archived", "all"];

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new DomainError("not_found", "הלקוח לא נמצא.", 404);
  return id;
}

type IdParams = { Params: { id: string } };

export function customerRoutes(app: FastifyInstance, { db }: { db: DB }): void {
  // Default is active only, which is what customer pickers use.
  app.get<{ Querystring: { status?: string } }>("/api/customers", async (req) => {
    const status = STATUSES.find((s) => s === req.query.status) ?? "active";
    return listCustomers(db, status);
  });

  app.get<{ Querystring: { name?: string; excludeId?: string } }>("/api/customers/similar", async (req) => {
    const exclude = req.query.excludeId ? Number(req.query.excludeId) : undefined;
    return findSimilarCustomers(db, req.query.name ?? "", exclude);
  });

  app.get<IdParams>("/api/customers/:id", async (req) => getCustomer(db, parseId(req.params.id)));
  app.post("/api/customers", async (req, reply) => reply.code(201).send(createCustomer(db, req.body)));
  app.put<IdParams>("/api/customers/:id", async (req) => updateCustomer(db, parseId(req.params.id), req.body));
  app.post<IdParams>("/api/customers/:id/archive", async (req) => setCustomerArchived(db, parseId(req.params.id), true));
  app.post<IdParams>("/api/customers/:id/restore", async (req) =>
    setCustomerArchived(db, parseId(req.params.id), false),
  );
  app.delete<IdParams>("/api/customers/:id", async (req, reply) => {
    deleteCustomer(db, parseId(req.params.id));
    return reply.code(204).send();
  });
}
