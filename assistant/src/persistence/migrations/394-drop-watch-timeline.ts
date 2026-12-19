import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

export function migrateDropWatchTimeline(database: DrizzleDb): void {
  // The delete trigger belongs to conversations and would survive dropping the table.
  getSqliteFrom(database).exec(`
    DROP TRIGGER IF EXISTS delete_watch_timeline;
    DROP TRIGGER IF EXISTS guard_watch_timeline_insert;
    DROP TABLE IF EXISTS watch_timeline_entries;
  `);
}
