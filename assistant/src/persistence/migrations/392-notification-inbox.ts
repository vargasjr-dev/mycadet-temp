import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// The singleton timestamp also marks the legacy import complete, including
// when the last item expires. Workspace file migrations run after DB setup.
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
