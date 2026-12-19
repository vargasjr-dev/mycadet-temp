import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "../schema/index.js";
import { migrateCreateWatchTimelineEntries } from "./367-create-watch-timeline-entries.js";
import { migrateWatchTimelineScreenshotBlob } from "./368-watch-timeline-screenshot-blob.js";
import { migrateWatchTimelineLifetime } from "./393-watch-timeline-lifetime.js";

test("cleans existing orphans and enforces watch retention even with foreign keys off", () => {
  const sqlite = new Database(":memory:");
  try {
    const db = drizzle(sqlite, { schema });
    sqlite.exec(
      "PRAGMA foreign_keys=OFF; CREATE TABLE conversations(id TEXT PRIMARY KEY); INSERT INTO conversations VALUES ('keep')",
    );
    migrateCreateWatchTimelineEntries(db);
    migrateWatchTimelineScreenshotBlob(db);
    const insert = sqlite.query(`INSERT INTO watch_timeline_entries
 (id,conversation_id,session_id,at_ms,kind,text,created_at,screenshot)
 VALUES (?,?, 'session',0,'observation','private',0,X'0102')`);
    insert.run("orphan", "gone");
    insert.run("live", "keep");
    migrateWatchTimelineLifetime(db);
    migrateWatchTimelineLifetime(db);
    const rows = () =>
      sqlite.query("SELECT id FROM watch_timeline_entries").all();
    expect(rows()).toEqual([{ id: "live" }]);
    sqlite.exec("DELETE FROM conversations");
    expect(rows()).toEqual([]);
    expect(() => insert.run("late", "keep")).toThrow(
      "Missing watch conversation",
    );
  } finally {
    sqlite.close();
  }
});
