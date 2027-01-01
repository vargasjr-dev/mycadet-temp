/**
 * Invariant: deleting a conversation tolerates a logs/telemetry DB whose target
 * table is not present yet, and never fabricates a table-less file.
 *
 * The memory worker's startup orphan sweep runs in a separate process that can
 * race ahead of the daemon's async migrations. Its per-orphan delete clears
 * `llm_request_logs` (logs DB) and pending `telemetry_events` (telemetry DB),
 * and reaches `@mycadet/plugin-api.deleteConversation`, which routes to
 * `deleteConversationGently`. So BOTH delete variants are exercised here: the
 * synchronous `deleteConversation` (used by the HTTP route) and the off-loop
 * `deleteConversationGently` (used by the sweep).
 *
 * Each dedicated file can be in three pre-migration states — absent, an empty
 * create-on-open shell, or present-with-other-tables (the files accrue tables
 * over several migrations). In all three the target table is missing, so the
 * sub-delete must be skipped (no table → no rows) without creating or querying
 * a table-less file. The conversation itself (main DB) still deletes.
 */

import { existsSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";

import { removeTestDbFiles } from "../__tests__/assert-not-live-db.js";
import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
import {
  createConversation,
  deleteConversation,
  deleteConversationGently,
  getConversation,
} from "../persistence/conversation-crud.js";
import {
  getLogsDb,
  getSqlite,
  getTelemetryDb,
} from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { getLogsDbPath } from "./logs-db-path.js";
import { getTelemetryDbPath } from "./telemetry-db-path.js";

await initializeDb();

/**
 * Simulate the pre-migration race: close every connection and remove the logs
 * and telemetry files so the next accessor sees them as not-yet-created.
 */
function dropDedicatedLogFiles(): void {
  resetDbForTesting();
  removeTestDbFiles(getLogsDbPath());
  removeTestDbFiles(getTelemetryDbPath());
}

/**
 * Simulate the mid-migration state where the dedicated files exist but their
 * target tables do not yet: drop the files, then re-open them via the default
 * open-or-create path, which runs no DDL — so both files exist as empty,
 * table-less shells.
 */
function createTableLessDedicatedShells(): void {
  dropDedicatedLogFiles();
  getLogsDb();
  getTelemetryDb();
}

beforeEach(() => {
  getSqlite().run("DELETE FROM messages");
  getSqlite().run("DELETE FROM conversations");
});

describe("synchronous deleteConversation with a missing logs/telemetry DB", () => {
  test("does not throw and deletes the conversation when the logs file is absent", () => {
    const conv = createConversation("orphan-retrospective");
    dropDedicatedLogFiles();

    expect(() => deleteConversation(conv.id)).not.toThrow();
    expect(getConversation(conv.id)).toBeNull();
  });

  test("does not fabricate an empty logs or telemetry file on delete", () => {
    const conv = createConversation("orphan-retrospective");
    dropDedicatedLogFiles();

    deleteConversation(conv.id);

    // The delete must not have re-created either dedicated file — recreating it
    // empty (no tables) is exactly what produced the `no such table` storm.
    expect(existsSync(getLogsDbPath())).toBe(false);
    expect(existsSync(getTelemetryDbPath())).toBe(false);
  });

  test("does not throw when the files exist without their tables", () => {
    const conv = createConversation("orphan-retrospective");
    createTableLessDedicatedShells();

    // The files exist (create-on-open shells), but the tables were never
    // migrated in — a file-existence guard alone would still run the DELETE and
    // throw `no such table`. The table-existence guard skips it.
    expect(existsSync(getLogsDbPath())).toBe(true);
    expect(existsSync(getTelemetryDbPath())).toBe(true);

    expect(() => deleteConversation(conv.id)).not.toThrow();
    expect(getConversation(conv.id)).toBeNull();
  });

  test("getLogsDb/getTelemetryDb return null for a missing file without creating it", () => {
    dropDedicatedLogFiles();

    expect(getLogsDb({ createIfMissing: false })).toBeNull();
    expect(getTelemetryDb({ createIfMissing: false })).toBeNull();
    expect(existsSync(getLogsDbPath())).toBe(false);
    expect(existsSync(getTelemetryDbPath())).toBe(false);

    // The default (open-or-create) path still creates the file — the migration
    // runner and write path depend on it.
    expect(getLogsDb()).not.toBeNull();
    expect(existsSync(getLogsDbPath())).toBe(true);
  });
});

describe("deleteConversationGently (sweep path) with a missing logs/telemetry DB", () => {
  test("does not throw and deletes the conversation when the logs file is absent", async () => {
    const conv = createConversation("orphan-retrospective");
    dropDedicatedLogFiles();

    await expect(deleteConversationGently(conv.id)).resolves.toBeDefined();
    expect(getConversation(conv.id)).toBeNull();
  });

  test("does not fabricate an empty logs or telemetry file on delete", async () => {
    const conv = createConversation("orphan-retrospective");
    dropDedicatedLogFiles();

    await deleteConversationGently(conv.id);

    // The batched logs drain (and the telemetry delete) must be skipped, not
    // run against a freshly-created empty file — the `no such table` storm was
    // the batch subprocess creating the file and then failing on it.
    expect(existsSync(getLogsDbPath())).toBe(false);
    expect(existsSync(getTelemetryDbPath())).toBe(false);
  });

  test("does not throw when the files exist without their tables", async () => {
    const conv = createConversation("orphan-retrospective");
    createTableLessDedicatedShells();

    // File-present-but-table-absent: the batched logs drain must be skipped on
    // the table-existence check, not run against the shell and fail.
    expect(existsSync(getLogsDbPath())).toBe(true);
    expect(existsSync(getTelemetryDbPath())).toBe(true);

    await expect(deleteConversationGently(conv.id)).resolves.toBeDefined();
    expect(getConversation(conv.id)).toBeNull();
  });
});
