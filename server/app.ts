import Fastify, { type FastifyInstance } from "fastify";
import type { DB } from "./db/connection.js";
import { currentVersion } from "./db/migrate.js";

export interface AppDeps {
  db: DB;
}

export function buildApp({ db }: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/api/health", async () => {
    const counter = db.prepare("SELECT next_number FROM receipt_counters WHERE series = 'main'").get() as
      | { next_number: number }
      | undefined;
    return {
      ok: true,
      schemaVersion: currentVersion(db),
      nextReceiptNumber: counter?.next_number ?? null,
    };
  });

  return app;
}
