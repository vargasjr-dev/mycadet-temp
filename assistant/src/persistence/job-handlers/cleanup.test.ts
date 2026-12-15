import { beforeEach, describe, expect, test } from "bun:test";

import {
  type AssistantConfig,
  AssistantConfigSchema,
} from "../../config/schema.js";
import { getDb } from "../db-connection.js";
import { initializeDb } from "../db-init.js";
import type { MemoryJob } from "../jobs-store.js";
import { conversations, toolInvocations } from "../schema/conversations.js";
import {
  _parseDeletedCount as parseDeletedCount,
  pruneOldToolInvocationsJob,
} from "./cleanup.js";
/**
 * Unit coverage for the `parseDeletedCount` helper that reads the row
 * count out of the sqlite3 CLI's stdout after a prune DELETE.
 *
 * The shape of the stdout we expect:
 *
 *   "<n>\n"
 *
 * — where `<n>` is the `SELECT changes()` value the CLI prints in
 * default output mode after the DELETE statement runs. The helper has
 * to tolerate empty/missing stdout, blank trailing lines, and any
 * incidental log line emitted above the count.
 */

describe("parseDeletedCount", () => {
  test("bare integer on its own line", () => {
    expect(parseDeletedCount("100\n")).toBe(100);
  });

  test("integer with trailing whitespace/blank lines", () => {
    expect(parseDeletedCount("100\n\n")).toBe(100);
    expect(parseDeletedCount("  42  \n")).toBe(42);
  });

  test("zero is a valid count", () => {
    expect(parseDeletedCount("0\n")).toBe(0);
  });

  test("PRUNE_LOG_BATCH_LIMIT value", () => {
    expect(parseDeletedCount("1000\n")).toBe(1000);
  });

  test("undefined stdout (subprocess never wrote anything)", () => {
    expect(parseDeletedCount(undefined)).toBe(0);
  });

  test("empty stdout", () => {
    expect(parseDeletedCount("")).toBe(0);
  });

  test("only whitespace", () => {
    expect(parseDeletedCount("   \n\n  ")).toBe(0);
  });

  test("non-numeric lines are skipped, last numeric line wins", () => {
    // Sample shape if the CLI ever logged an incidental warning above the count
    expect(parseDeletedCount("warning: foo\n250\n")).toBe(250);
  });

  test("negative values are not accepted (sqlite changes() is unsigned)", () => {
    expect(parseDeletedCount("-1\n")).toBe(0);
  });

  test("CRLF line endings", () => {
    expect(parseDeletedCount("750\r\n")).toBe(750);
  });
});

await initializeDb();

const DAY_MS = 86_400_000;

function seedInvocation(id: string, createdAt: number): void {
  getDb()
    .insert(toolInvocations)
    .values({
      id,
      conversationId: "conv-1",
      toolName: "bash",
      input: "{}",
      result: "{}",
      decision: "allow",
      riskLevel: "low",
      durationMs: 5,
      createdAt,
    })
    .run();
}

function remainingIds(): string[] {
  return getDb()
    .select()
    .from(toolInvocations)
    .all()
    .map((r) => r.id)
    .sort();
}

function job(payload: Record<string, unknown> = {}): MemoryJob {
  return {
    id: "prune-old-tool-invocations-test",
    type: "prune_old_tool_invocations",
    payload,
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function config(retentionDays: number): AssistantConfig {
  return AssistantConfigSchema.parse({ auditLog: { retentionDays } });
}

describe("pruneOldToolInvocationsJob", () => {
  beforeEach(() => {
    const db = getDb();
    db.delete(toolInvocations).run();
    db.delete(conversations).run();
    // tool_invocations.conversation_id is an FK into conversations.
    db.insert(conversations)
      .values({
        id: "conv-1",
        title: "test",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
  });

  test("deletes audit rows older than auditLog.retentionDays, keeps recent ones", async () => {
    seedInvocation("old", Date.now() - 60 * DAY_MS);
    seedInvocation("fresh", Date.now());

    await pruneOldToolInvocationsJob(job(), config(30));

    expect(remainingIds()).toEqual(["fresh"]);
  });

  test("payload retentionDays overrides the config window", async () => {
    seedInvocation("ten-days", Date.now() - 10 * DAY_MS);

    // Config would keep it (30d), but the payload tightens to 7d.
    await pruneOldToolInvocationsJob(job({ retentionDays: 7 }), config(30));

    expect(remainingIds()).toEqual([]);
  });

  test("retentionDays of 0 is a no-op (keep forever)", async () => {
    seedInvocation("ancient", Date.now() - 999 * DAY_MS);

    await pruneOldToolInvocationsJob(job(), config(0));

    expect(remainingIds()).toEqual(["ancient"]);
  });
});
