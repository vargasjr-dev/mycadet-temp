import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";

// A deadline distinguishes transient cross-process requests from live listings
// and durable plugin prompts. Existing rows keep their original semantics.
export function migratePendingReplies(database: DrizzleDb) {
  const raw = getSqliteFrom(database);
  const columns = raw
    .query<{ name: string }, []>("PRAGMA table_info(pending_interactions)")
    .all();
  if (!columns.some((c) => c.name === "expires_at")) {
    raw.exec("ALTER TABLE pending_interactions ADD COLUMN expires_at INTEGER");
  }
  if (!columns.some((c) => c.name === "reply")) {
    raw.exec("ALTER TABLE pending_interactions ADD COLUMN reply TEXT");
  }
}
