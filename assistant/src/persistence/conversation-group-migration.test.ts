import { beforeEach, describe, expect, test } from "bun:test";

import { useTestDatabases } from "../__tests__/helpers/test-database.js";
import { ensureGroupMigration } from "./conversation-group-migration.js";
import { rawAll, rawExec, rawGet, rawRun } from "./raw-query.js";
import { wrapSqliteForSlowQueryLogging } from "./slow-query-log.js";

const open = useTestDatabases();

function openLegacyDatabase() {
  const db = open("main");
  wrapSqliteForSlowQueryLogging(db);
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      created_at INTEGER,
      updated_at INTEGER,
      source TEXT,
      schedule_job_id TEXT,
      conversation_type TEXT
    )
  `);
  return db;
}

test("migrates and backfills each newly opened database", () => {
  for (const id of ["first", "second"]) {
    const db = openLegacyDatabase();
    db.run("INSERT INTO conversations (id, source) VALUES (?, 'schedule')", [
      id,
    ]);

    ensureGroupMigration();

    expect(
      db
        .query(
          "SELECT id, group_id, display_order, is_pinned FROM conversations",
        )
        .get(),
    ).toEqual({
      id,
      group_id: "system:scheduled",
      display_order: null,
      is_pinned: 0,
    });
  }
});

// Simulate a legacy install that has the `system:reflections` system group
// plus a conversation pointing at it. The migration must:
//   1. Seed the current system groups (without `system:reflections`).
//   2. Move the legacy conversation to `system:background` (step 6).
//   3. Delete the orphaned `system:reflections` row (step 7).
//
// We pre-create the `conversation_groups` table and `group_id` column directly
// because the migration's own CREATE TABLE IF NOT EXISTS / ALTER TABLE steps
// would otherwise be the first to introduce them — there's no way to seed the
// "legacy" row until they exist.
describe("ensureGroupMigration — reflections cleanup", () => {
  beforeEach(() => {
    openLegacyDatabase();
    rawExec(`
      CREATE TABLE conversation_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_position REAL NOT NULL DEFAULT 0,
        is_system_group BOOLEAN NOT NULL DEFAULT FALSE,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
      )
    `);
    rawRun(
      "test:addGroupIdColumn",
      "ALTER TABLE conversations ADD COLUMN group_id TEXT REFERENCES conversation_groups(id) ON DELETE SET NULL",
    );

    rawRun(
      "test:seedReflectionsGroup",
      "INSERT OR IGNORE INTO conversation_groups (id, name, sort_position, is_system_group) VALUES ('system:reflections', 'Reflections', 100, TRUE)",
    );
    const now = Math.floor(Date.now() / 1000);
    rawRun(
      "test:seedLegacyConv",
      "INSERT INTO conversations (id, created_at, updated_at, group_id) VALUES (?, ?, ?, ?)",
      "legacy-refl-1",
      now,
      now,
      "system:reflections",
    );

    ensureGroupMigration();
  });

  test("moves legacy system:reflections conversations to system:background", () => {
    const legacy = rawGet<{ group_id: string | null }>(
      "test:getLegacyGroupId",
      "SELECT group_id FROM conversations WHERE id = 'legacy-refl-1'",
    );
    expect(legacy?.group_id).toBe("system:background");
  });

  test("deletes the orphaned system:reflections group row", () => {
    const refl = rawGet<{ id: string }>(
      "test:getReflectionsGroup",
      "SELECT id FROM conversation_groups WHERE id = 'system:reflections'",
    );
    expect(refl).toBeNull();
  });

  test("seeds the current system groups without system:reflections", () => {
    const systemIds = rawAll<{ id: string }>(
      "test:listSystemGroups",
      "SELECT id FROM conversation_groups WHERE id LIKE 'system:%' ORDER BY id",
    ).map((r) => r.id);
    expect(systemIds).toEqual([
      "system:all",
      "system:background",
      "system:pinned",
      "system:scheduled",
    ]);
  });

  test("records the cleanup sentinel so the step is idempotent", () => {
    const sentinel = rawGet<{ id: string }>(
      "test:getSentinel",
      "SELECT id FROM conversation_groups WHERE id = '_reflections_group_deleted_complete'",
    );
    expect(sentinel?.id).toBe("_reflections_group_deleted_complete");
  });

  test("re-running ensureGroupMigration does not recreate the stale group", () => {
    expect(() => ensureGroupMigration()).not.toThrow();
    const refl = rawGet<{ id: string }>(
      "test:getReflectionsGroup",
      "SELECT id FROM conversation_groups WHERE id = 'system:reflections'",
    );
    expect(refl).toBeNull();
  });
});
