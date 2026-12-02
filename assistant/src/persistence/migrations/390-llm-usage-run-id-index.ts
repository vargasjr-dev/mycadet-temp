import type { DrizzleDb } from "../db-connection.js";

/**
 * Index `llm_usage_events.run_id`.
 *
 * Workflow leaves stamp their usage rows with the workflow run's id, and a run
 * with a spending limit re-reads its total every few seconds while it runs, so
 * the lookup must not scan the whole ledger.
 *
 * Idempotent: `IF NOT EXISTS` makes re-running a no-op.
 */
export function migrateLlmUsageRunIdIndex(database: DrizzleDb): void {
  database.run(
    `CREATE INDEX IF NOT EXISTS idx_llm_usage_events_run_id ON llm_usage_events(run_id)`,
  );
}
