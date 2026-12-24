import type { Database } from "bun:sqlite";

import { getTableConfig } from "drizzle-orm/sqlite-core";

import { getMemoryDb } from "../../persistence/db-connection.js";
import { memoryJobs } from "../../persistence/schema/memory-core.js";
import { jsonObjectSchema } from "./json-object-schema.js";
import { useTestDatabases } from "./test-database.js";

export function createJobTable(sqlite: Database) {
  const columns = getTableConfig(memoryJobs).columns.map(
    (column) => column.name,
  );
  sqlite.exec(`CREATE TABLE memory_jobs (${columns.join(",")})`);
}
export function queuedJobs() {
  const db = getMemoryDb();
  if (!db) {
    throw new Error("Missing memory database");
  }
  return db
    .select()
    .from(memoryJobs)
    .all()
    .map(({ id, type, payload, runAfter }) => ({
      id,
      type,
      payload: jsonObjectSchema.parse(JSON.parse(payload)),
      runAfter,
    }));
}
export function useMemoryJobQueue() {
  const open = useTestDatabases();
  return {
    openQueue() {
      createJobTable(open("memory"));
    },
    queuedMessages() {
      return queuedJobs()
        .filter((job) => job.type === "index_message_lexical")
        .map((job) => job.payload.messageId);
    },
  };
}
