import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { getSqliteFrom } from "../db-connection.js";
import { schema } from "../schema/index.js";
import { migrateScheduleDescription } from "./270-schedule-description.js";

function createTestDb() {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA journal_mode=WAL");
  sqlite.exec("PRAGMA foreign_keys = ON");
  return drizzle(sqlite, { schema });
}

test("schedule description migration backfills non-defer rows once", () => {
  const db = createTestDb();
  const raw = getSqliteFrom(db);

  raw.exec(/*sql*/ `
      CREATE TABLE IF NOT EXISTS cron_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        cron_expression TEXT,
        schedule_syntax TEXT NOT NULL DEFAULT 'cron',
        timezone TEXT,
        message TEXT NOT NULL,
        next_run_at INTEGER NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

  const now = Date.now();
  raw
    .query(
      `INSERT INTO cron_jobs (id, name, cron_expression, message, next_run_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "legacy-schedule",
      "Legacy report",
      "0 9 * * *",
      "compile report",
      now + 60_000,
      "agent",
      now,
      now,
    );
  raw
    .query(
      `INSERT INTO cron_jobs (id, name, cron_expression, message, next_run_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "legacy-defer",
      "Deferred wake",
      null,
      "resume later",
      now + 60_000,
      "defer",
      now,
      now,
    );

  migrateScheduleDescription(db);

  const rows = raw
    .query<
      { id: string; description: string },
      []
    >("SELECT id, description FROM cron_jobs ORDER BY id")
    .all();
  expect(rows).toEqual([
    { id: "legacy-defer", description: "" },
    { id: "legacy-schedule", description: "Legacy report" },
  ]);
});
