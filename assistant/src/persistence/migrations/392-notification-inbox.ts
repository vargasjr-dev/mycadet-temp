import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// Preserve the last write timestamp even after all inbox items expire.
export function migrateNotificationInbox(database: DrizzleDb): void {
  getSqliteFrom(database).exec(`
    CREATE TABLE IF NOT EXISTS notification_inbox (
      id TEXT PRIMARY KEY NOT NULL,
      payload TEXT NOT NULL,
      expires_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS notification_inbox_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      updated_at TEXT NOT NULL
    );
  `);
}
