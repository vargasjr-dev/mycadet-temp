import type { DrizzleDb } from "../db-connection.js";
import { getSqliteFrom } from "../db-connection.js";

/**
 * Add a nullable `max_cost_usd REAL` column to `workflow_runs`.
 *
 * The spending limit a run was started with, persisted so a run resumed after
 * a crash is held to the same limit instead of running unbounded. `NULL` (all
 * pre-existing rows, and runs started without a limit) means no limit.
 *
 * Idempotent: the PRAGMA guard makes re-running a no-op once the column
 * exists.
 */
export function migrateWorkflowRunMaxCost(database: DrizzleDb): void {
  const raw = getSqliteFrom(database);

  const columns = raw
    .query<{ name: string }, []>(`PRAGMA table_info(workflow_runs)`)
    .all();
  const columnNames = new Set(columns.map((c) => c.name));

  if (!columnNames.has("max_cost_usd")) {
    raw.exec(`ALTER TABLE workflow_runs ADD COLUMN max_cost_usd REAL`);
  }
}
