import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "../schema/index.js";
import { migrateWatcherEventRetries } from "./395-watcher-event-retries.js";

test("existing events start eligible and rerunning the migration preserves retries", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(
      "CREATE TABLE watcher_events (id TEXT PRIMARY KEY, disposition TEXT)",
    );
    sqlite.exec("INSERT INTO watcher_events VALUES ('evt', 'pending')");
    const db = drizzle(sqlite, { schema });
    migrateWatcherEventRetries(db);
    const event = sqlite.query("SELECT * FROM watcher_events");
    expect(event.get()).toEqual({
      id: "evt",
      disposition: "pending",
      attempts: 0,
      retry_at: null,
    });

    sqlite.exec("UPDATE watcher_events SET attempts = 1, retry_at = 123");
    migrateWatcherEventRetries(db);
    expect(event.get()).toMatchObject({ attempts: 1, retry_at: 123 });
  } finally {
    sqlite.close();
  }
});
