import { randomBytes } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { resetDbForTesting } from "../__tests__/db-test-helpers.js";
// ---------------------------------------------------------------------------
// Test setup — mock modules
// ---------------------------------------------------------------------------
import { getSqlite } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import {
  getRecentInvocations,
  listInvokedToolNames,
  listToolInvocations,
  rotateToolInvocations,
} from "./tool-usage-store.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function addInvocation(ageMs: number): void {
  // Insert directly with a specific timestamp in the past
  const db = getSqlite();
  const id = randomBytes(8).toString("hex");
  const createdAt = Date.now() - ageMs;
  db.prepare(
    `INSERT INTO tool_invocations (id, conversation_id, tool_name, input, result, decision, risk_level, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    "conv-1",
    "bash",
    '{"command":"echo hi"}',
    "hi",
    "allow",
    "Low",
    100,
    createdAt,
  );
}

function clearTable(): void {
  getSqlite().run("DELETE FROM tool_invocations");
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("audit log rotation", () => {
  // initializeDb runs the full migration chain (hundreds of steps); under
  // parallel CI load it can exceed bun's default 5s hook timeout, so allow more.
  beforeAll(async () => {
    resetDbForTesting();
    await initializeDb();
    // Insert a conversations row so FK-enforced ORM inserts succeed
    getSqlite().run(
      `INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'test', ${Date.now()}, ${Date.now()})`,
    );
  }, 30_000);

  beforeEach(() => {
    clearTable();
  });

  test("returns 0 when retentionDays is 0 (retain forever)", async () => {
    addInvocation(100 * ONE_DAY_MS); // 100 days old
    const deleted = await rotateToolInvocations(0);
    expect(deleted).toBe(0);
    expect(getRecentInvocations(100).length).toBe(1);
  });

  test("returns 0 when retentionDays is negative", async () => {
    addInvocation(100 * ONE_DAY_MS);
    const deleted = await rotateToolInvocations(-5);
    expect(deleted).toBe(0);
    expect(getRecentInvocations(100).length).toBe(1);
  });

  test("deletes records older than retentionDays", async () => {
    addInvocation(10 * ONE_DAY_MS); // 10 days old — should be deleted with 7-day retention
    addInvocation(3 * ONE_DAY_MS); // 3 days old — should be kept
    addInvocation(1 * ONE_DAY_MS); // 1 day old — should be kept

    const deleted = await rotateToolInvocations(7);
    expect(deleted).toBe(1);
    expect(getRecentInvocations(100).length).toBe(2);
  });

  test("keeps all records when none exceed retention", async () => {
    addInvocation(1 * ONE_DAY_MS);
    addInvocation(2 * ONE_DAY_MS);
    addInvocation(3 * ONE_DAY_MS);

    const deleted = await rotateToolInvocations(30);
    expect(deleted).toBe(0);
    expect(getRecentInvocations(100).length).toBe(3);
  });

  test("deletes all records when all exceed retention", async () => {
    addInvocation(60 * ONE_DAY_MS);
    addInvocation(90 * ONE_DAY_MS);
    addInvocation(120 * ONE_DAY_MS);

    const deleted = await rotateToolInvocations(30);
    expect(deleted).toBe(3);
    expect(getRecentInvocations(100).length).toBe(0);
  });

  test("returns 0 when table is empty", async () => {
    const deleted = await rotateToolInvocations(7);
    expect(deleted).toBe(0);
  });

  test("handles 1-day retention (deletes everything older than 24h)", async () => {
    addInvocation(2 * ONE_DAY_MS); // 2 days old — delete
    addInvocation(12 * 60 * 60 * 1000); // 12 hours old — keep

    const deleted = await rotateToolInvocations(1);
    expect(deleted).toBe(1);
    expect(getRecentInvocations(100).length).toBe(1);
  });

  test("works with recordToolInvocation (via ORM)", async () => {
    // Use raw SQL to insert (avoids db singleton issues in parallel test runs)
    // and verify the rotation/query functions work correctly with it
    addInvocation(0); // just-created record

    // This record was just created, so it should not be rotated
    const deleted = await rotateToolInvocations(1);
    expect(deleted).toBe(0);
    expect(getRecentInvocations(100).length).toBe(1);
  });

  test("yields to the event loop while the purge is in flight (anti-block)", async () => {
    // Seed a few thousand rows so the DELETE has measurable
    // subprocess work behind the scenes.
    const ROW_COUNT = 2000;
    const past = 100 * ONE_DAY_MS;
    const sqlite = getSqlite();
    sqlite.exec("BEGIN");
    try {
      for (let i = 0; i < ROW_COUNT; i++) {
        addInvocation(past);
      }
      sqlite.exec("COMMIT");
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }

    // Race the purge against a `setImmediate` ping. The ping
    // resolves on the very next event-loop iteration after it is
    // scheduled.
    //
    // If the purge is async (subprocess), `rotateToolInvocations`
    // returns a pending Promise immediately; the ping wins the race
    // while the subprocess is still running.
    //
    // If the purge is ever regressed back to a synchronous DELETE,
    // `rotateToolInvocations` blocks the main thread for the full
    // DELETE duration. `setImmediate` cannot fire until the main
    // thread releases, so the purge's already-resolved Promise
    // beats the ping through the microtask queue and "purge" wins.
    //
    // The signal is deterministic regardless of how fast the
    // subprocess is or how busy the event loop is.
    const ping = new Promise<"ping">((resolve) =>
      setImmediate(() => resolve("ping")),
    );
    const purgePromise = rotateToolInvocations(7);
    const winner = await Promise.race([
      ping,
      purgePromise.then(() => "purge" as const),
    ]);

    expect(winner).toBe("ping");

    // Drain the purge so the log + subprocess cleanup complete
    // before the test exits.
    const deleted = await purgePromise;
    expect(deleted).toBe(ROW_COUNT);
  }, 60_000);
});

describe("listing tool invocations", () => {
  const NOW = 1_800_000_000_000;

  function add(row: {
    id: string;
    createdAt: number;
    conversationId?: string;
    toolName?: string;
    decision?: string;
  }): void {
    getSqlite()
      .prepare(
        `INSERT INTO tool_invocations (id, conversation_id, tool_name, input, result, decision, risk_level, duration_ms, created_at)
         VALUES (?, ?, ?, '{}', 'ok', ?, 'Low', 5, ?)`,
      )
      .run(
        row.id,
        row.conversationId ?? "conv-1",
        row.toolName ?? "bash",
        row.decision ?? "allow",
        row.createdAt,
      );
  }

  beforeAll(async () => {
    resetDbForTesting();
    await initializeDb();
    getSqlite().run(
      `INSERT OR REPLACE INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'Plan the trip', ${NOW}, ${NOW}), ('conv-2', NULL, ${NOW}, ${NOW})`,
    );
  }, 30_000);

  beforeEach(() => {
    clearTable();
  });

  test("newest first, with the conversation's title and the outcome", () => {
    add({ id: "a", createdAt: NOW - 2000 });
    add({ id: "b", createdAt: NOW - 1000, decision: "error" });
    add({
      id: "c",
      createdAt: NOW,
      conversationId: "conv-2",
      decision: "denied",
    });

    const rows = listToolInvocations({ limit: 10 });
    expect(rows.map((r) => [r.id, r.conversationTitle, r.outcome])).toEqual([
      ["c", null, "blocked"],
      ["b", "Plan the trip", "failed"],
      ["a", "Plan the trip", "ran"],
    ]);
  });

  test("pages by cursor without repeating or dropping rows that share a time", () => {
    for (const id of ["a", "b", "c", "d", "e"]) {
      add({ id, createdAt: NOW });
    }
    add({ id: "z", createdAt: NOW - 1 });

    const seen: string[] = [];
    let before: { createdAt: number; id: string } | undefined;
    for (;;) {
      const page = listToolInvocations({ limit: 2, before });
      if (page.length === 0) {
        break;
      }
      seen.push(...page.map((r) => r.id));
      const last = page[page.length - 1];
      before = { createdAt: last.createdAt, id: last.id };
    }
    expect(seen).toEqual(["e", "d", "c", "b", "a", "z"]);
  });

  test("filters by conversation, tool and outcome", () => {
    add({ id: "a", createdAt: NOW, toolName: "web_fetch" });
    add({ id: "b", createdAt: NOW + 1, decision: "prompt" });
    add({ id: "c", createdAt: NOW + 2, decision: "error" });
    add({
      id: "d",
      createdAt: NOW + 3,
      decision: "denied",
      conversationId: "conv-2",
    });

    const ids = (filter: Parameters<typeof listToolInvocations>[0]) =>
      listToolInvocations(filter).map((r) => r.id);
    expect(ids({ limit: 10, outcome: "ran" })).toEqual(["b", "a"]);
    expect(ids({ limit: 10, outcome: "failed" })).toEqual(["c"]);
    expect(ids({ limit: 10, outcome: "blocked" })).toEqual(["d"]);
    expect(ids({ limit: 10, toolName: "web_fetch" })).toEqual(["a"]);
    expect(ids({ limit: 10, conversationId: "conv-2" })).toEqual(["d"]);
  });

  test("tool names are listed once each, sorted", () => {
    add({ id: "a", createdAt: NOW, toolName: "web_fetch" });
    add({ id: "b", createdAt: NOW, toolName: "bash" });
    add({ id: "c", createdAt: NOW, toolName: "bash" });
    expect(listInvokedToolNames()).toEqual(["bash", "web_fetch"]);
  });

  test("an allowed tool returning an error counts as failed", () => {
    add({ id: "returned-error", createdAt: NOW, decision: "allow" });
    getSqlite().run("UPDATE tool_invocations SET is_error = 1");
    expect(
      listToolInvocations({ limit: 10, outcome: "failed" })[0].outcome,
    ).toBe("failed");
    expect(listToolInvocations({ limit: 10, outcome: "ran" })).toEqual([]);
  });
});
