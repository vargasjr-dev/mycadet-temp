import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { schema } from "../schema/index.js";
import { migrateDropWatchTimeline } from "./394-drop-watch-timeline.js";

test("retiring the timeline leaves conversation deletion working across upgrades", () => {
  using sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  sqlite.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY);
    INSERT INTO conversations VALUES ('keep'), ('delete');
    CREATE TABLE watch_timeline_entries (conversation_id TEXT);
    CREATE TRIGGER delete_watch_timeline AFTER DELETE ON conversations BEGIN
      DELETE FROM watch_timeline_entries WHERE conversation_id = OLD.id;
    END;
  `);
  migrateDropWatchTimeline(db);
  migrateDropWatchTimeline(db);
  sqlite.exec("DELETE FROM conversations WHERE id = 'delete'");
  expect(sqlite.query("SELECT id FROM conversations").all()).toEqual([
    { id: "keep" },
  ]);
  expect(
    sqlite
      .query(
        "SELECT name FROM sqlite_master WHERE name = 'watch_timeline_entries'",
      )
      .get(),
  ).toBeNull();
});
