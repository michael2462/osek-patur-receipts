import type { FastifyInstance } from "fastify";
import type { DB } from "../db/connection.js";
import type { IntegrityMonitor } from "../domain/issue-recovery.js";
import { serialized } from "../domain/issue-lock.js";

/** The data directory's consistency (RECOVERY.md): what blocks issuing, and the explicit way out. */
export function integrityRoutes(app: FastifyInstance, { db, integrity }: { db: DB; integrity: IntegrityMonitor }): void {
  app.get("/api/integrity", async () => integrity.current());

  // Acknowledges exactly the problems the owner saw (409 state_changed otherwise), with a reason, and
  // moves the counter past every number that has a file. Refused while a newer backup exists. Runs
  // under the issue lock, so it never races a receipt being issued.
  app.post("/api/integrity/acknowledge", async (req) => serialized(db, async () => integrity.acknowledge(req.body)));
}
