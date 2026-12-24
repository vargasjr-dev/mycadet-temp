import { getTableConfig } from "drizzle-orm/sqlite-core";

import { getMemorySqlite } from "../../persistence/db-connection.js";
import { memoryJobs } from "../../persistence/schema/memory-core.js";
import { useTestDatabases } from "./test-database.js";

export function useLexicalIndexQueue() {
  const open = useTestDatabases();
  return {
    openQueue() {
      const columns = getTableConfig(memoryJobs).columns.map(
        (column) => column.name,
      );
      open("memory").exec(`CREATE TABLE memory_jobs (${columns.join(",")})`);
    },
    queuedMessages() {
      const db = getMemorySqlite();
      if (!db) {
        throw new Error("Missing memory database");
      }
      return db
        .query<{ id: string }, []>(
          "SELECT json_extract(payload,'$.messageId') AS id FROM memory_jobs WHERE type='index_message_lexical'",
        )
        .all()
        .map((row) => row.id);
    },
  };
}
