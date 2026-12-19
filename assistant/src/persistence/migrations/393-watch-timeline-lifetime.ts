import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// Bulk deletion can run in a separate sqlite3 process. Triggers work even
// on connections that have not enabled PRAGMA foreign_keys, and avoid a
// rebuild of the table containing screenshots.
export function migrateWatchTimelineLifetime(database: DrizzleDb): void {
  getSqliteFrom(database).exec(`
    CREATE TRIGGER IF NOT EXISTS delete_watch_timeline
    AFTER DELETE ON conversations
    BEGIN
      DELETE FROM watch_timeline_entries WHERE conversation_id = OLD.id;
    END;

    CREATE TRIGGER IF NOT EXISTS guard_watch_timeline_insert
    BEFORE INSERT ON watch_timeline_entries
    WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id)
    BEGIN
      SELECT RAISE(ABORT, 'Missing watch conversation');
    END;

    DELETE FROM watch_timeline_entries
    WHERE NOT EXISTS (SELECT 1 FROM conversations WHERE id = watch_timeline_entries.conversation_id);
  `);
}
