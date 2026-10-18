import type { DB } from "../db/connection.js";

const locks = new WeakMap<DB, Promise<unknown>>();

/**
 * Runs state-changing work on one database strictly one piece after another (I10's process-level
 * mutex): issuing a receipt, and acknowledging an inconsistency, which moves the receipt counter.
 */
export function serialized<T>(db: DB, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(db) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  locks.set(db, run.catch(() => undefined));
  return run;
}
