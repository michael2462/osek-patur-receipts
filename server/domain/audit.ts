import type { DB } from "../db/connection.js";

export function audit(db: DB, entity: string, entityId: number | null, action: string, detail?: unknown): void {
  db.prepare("INSERT INTO audit_events (at, entity, entity_id, action, detail) VALUES (?, ?, ?, ?, ?)").run(
    new Date().toISOString(),
    entity,
    entityId,
    action,
    detail === undefined ? null : JSON.stringify(detail),
  );
}
