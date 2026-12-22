import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

export function migratePendingInteractions(database: DrizzleDb): void {
  getSqliteFrom(database).exec(`
    CREATE TABLE IF NOT EXISTS pending_interactions (
      request_id TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT,
      kind TEXT NOT NULL,
      resolver_pid INTEGER NOT NULL,
      tool_name TEXT,
      risk_level TEXT,
      prompt TEXT,
      answer TEXT
    );
    CREATE INDEX IF NOT EXISTS pending_interactions_conversation_kind
      ON pending_interactions(conversation_id, kind);
  `);
}
