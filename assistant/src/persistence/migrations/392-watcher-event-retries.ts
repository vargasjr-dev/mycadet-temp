import type { DrizzleDb } from "../db-connection.js";
import { getSqliteFrom } from "../db-connection.js";

/**
 * Add `attempts` and `retry_at` to `watcher_events`.
 *
 * `attempts` counts the runs that failed to process the event. `retry_at` is
 * when a still-pending event may be tried again; `NULL` means right away.
 *
 * Idempotent: the PRAGMA guard makes re-running a no-op once the columns
 * exist.
 */
export function migrateWatcherEventRetries(database: DrizzleDb): void {
  const raw = getSqliteFrom(database);

  const columns = raw
    .query<{ name: string }, []>(`PRAGMA table_info(watcher_events)`)
    .all();
  const columnNames = new Set(columns.map((c) => c.name));

  if (!columnNames.has("attempts")) {
    raw.exec(
      `ALTER TABLE watcher_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
    );
  }
  if (!columnNames.has("retry_at")) {
    raw.exec(`ALTER TABLE watcher_events ADD COLUMN retry_at INTEGER`);
  }
}
