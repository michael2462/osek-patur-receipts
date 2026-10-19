import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import { getDashboard } from "../domain/dashboard.js";

/** The dashboard (Step 9): read-only figures reusing the archive and work-entries calculations. */
export function dashboardRoutes(app: FastifyInstance, { db }: { db: DB }): void {
  app.get<{ Querystring: Record<string, unknown> }>("/api/dashboard", async (req) => getDashboard(db, req.query ?? {}));
}
