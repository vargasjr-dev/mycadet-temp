import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { seedHistory } from "../../../__tests__/helpers/conversation-history.js";
import { queuedJobs } from "../../../__tests__/helpers/memory-job-queue.js";
import { setConfig } from "../../../__tests__/helpers/set-config.js";
import {
  getDb,
  getMemorySqlite,
  getSqlite,
} from "../../../persistence/db-connection.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { conversations } from "../../../persistence/schema/conversations.js";
import { upsertRetrospectiveState } from "./memory-retrospective-state.js";

await initializeDb();
function pendingJobs() {
  return queuedJobs().filter((job) => job.type === "memory_retrospective");
}
function source(
  source: string,
  conversationType: "standard" | "background" | "scheduled" = "standard",
) {
  getDb()
    .update(conversations)
    .set({ source, conversationType })
    .where(eq(conversations.id, "c1"))
    .run();
}
beforeEach(() => {
  setConfig("memory", {
    retrospective: { enabled: true, requireUserActivity: true },
  });
  getMemorySqlite()!.exec(
    "DELETE FROM memory_jobs; DELETE FROM memory_retrospective_state",
  );
  for (const id of ["c1", "conv-1"]) {
    seedHistory(id, [
      {
        id: "m-" + id,
        role: "user",
        content: [{ type: "text", text: "remember this" }],
      },
    ]);
  }
});
afterEach(() => {
  getSqlite().exec("DROP TABLE IF EXISTS temp.messages");
});
import {
  enqueueMemoryRetrospectiveIfEnabled,
  enqueueMemoryRetrospectiveOnCompaction,
  isMemoryRetrospectiveConversation,
} from "./memory-retrospective-enqueue.js";

describe("enqueueMemoryRetrospectiveIfEnabled", () => {
  test("does NOT enqueue when memory.enabled is false", () => {
    setConfig("memory", { enabled: false });
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "conv-1",
      trigger: "interval",
    });
    expect(pendingJobs().length).toBe(0);
  });

  test("enqueues when memory.enabled is true", () => {
    setConfig("memory", { enabled: true });
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "conv-1",
      trigger: "interval",
    });
    expect(pendingJobs().length).toBeGreaterThan(0);
  });

  test("enqueues when memory.enabled is the schema default (enabled)", () => {
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "conv-1",
      trigger: "interval",
    });
    expect(pendingJobs().length).toBeGreaterThan(0);
  });

  test("standard source — interval trigger enqueues with runAfter ≈ now", () => {
    const before = Date.now();
    const result = enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });
    const after = Date.now();

    expect(result).toBe(true);
    expect(pendingJobs()).toHaveLength(1);
    const call = pendingJobs()[0]!;
    expect(call.payload).toEqual({ conversationId: "c1" });
    expect(call.runAfter).toBeGreaterThanOrEqual(before);
    expect(call.runAfter).toBeLessThanOrEqual(after);
  });

  test("enabled=false declines every trigger before any other gate", () => {
    setConfig("memory", { retrospective: { enabled: false } });

    for (const trigger of [
      "interval",
      "message_count",
      "compaction",
      "sweep",
    ] as const) {
      expect(
        enqueueMemoryRetrospectiveIfEnabled({ conversationId: "c1", trigger }),
      ).toBe(false);
    }

    expect(pendingJobs()).toHaveLength(0);
  });

  test("unreadable config: the kill switch fails closed", () => {
    const old = process.env.CADET_WORKSPACE_DIR!;
    try {
      process.env.CADET_WORKSPACE_DIR = import.meta.path;
      expect(
        enqueueMemoryRetrospectiveIfEnabled({
          conversationId: "c1",
          trigger: "interval",
        }),
      ).toBe(false);
    } finally {
      process.env.CADET_WORKSPACE_DIR = old;
    }
    expect(pendingJobs()).toHaveLength(0);
  });

  test("assistant-only tail — user-activity gate skips the enqueue", () => {
    seedHistory("c1", [{ id: "a1", role: "assistant", content: "done" }]);
    const result = enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });

    expect(result).toBe(false);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("requireUserActivity=false — assistant-only tail still enqueues", () => {
    setConfig("memory", { retrospective: { requireUserActivity: false } });
    seedHistory("c1", [{ id: "a1", role: "assistant", content: "done" }]);
    const result = enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });

    expect(result).toBe(true);
    expect(pendingJobs()).toHaveLength(1);
  });

  test("a vanished cursor uses its timestamp to exclude earlier user activity", async () => {
    await upsertRetrospectiveState({
      conversationId: "c1",
      lastProcessedMessageId: "gone",
      lastProcessedCreatedAt: Date.now() + 100,
      lastRunAt: 1,
    });
    expect(
      enqueueMemoryRetrospectiveIfEnabled({
        conversationId: "c1",
        trigger: "sweep",
      }),
    ).toBe(false);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("an unevaluable gate fails open — the enqueue proceeds", () => {
    getSqlite().exec("CREATE TEMP TABLE messages(unavailable TEXT)");
    const result = enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });

    expect(result).toBe(true);
    expect(pendingJobs()).toHaveLength(1);
  });

  test("compaction trigger applies the small debounce", () => {
    const before = Date.now();
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "compaction",
    });

    expect(pendingJobs()).toHaveLength(1);
    const call = pendingJobs()[0]!;
    expect(call.runAfter).toBeGreaterThan(before + 100);
  });

  test("recursion guard — source = 'memory-retrospective' skips enqueue", () => {
    source("memory-retrospective");
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });
    expect(pendingJobs()).toHaveLength(0);
  });

  test("scheduled conversation — skips enqueue", () => {
    source("user", "scheduled");
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });
    expect(pendingJobs()).toHaveLength(0);
  });

  test("memory_v2_consolidation source — skips enqueue", () => {
    source("memory_v2_consolidation", "background");
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });
    expect(pendingJobs()).toHaveLength(0);
  });

  test("heartbeat (background) source — still enqueues", () => {
    source("heartbeat", "background");
    enqueueMemoryRetrospectiveIfEnabled({
      conversationId: "c1",
      trigger: "interval",
    });
    expect(pendingJobs()).toHaveLength(1);
  });
});

describe("isMemoryRetrospectiveConversation", () => {
  test("returns true only for the matching source tag", () => {
    source("memory-retrospective");
    expect(isMemoryRetrospectiveConversation("c1")).toBe(true);
  });

  test("returns false for other source tags", () => {
    source("auto-analysis");
    expect(isMemoryRetrospectiveConversation("c1")).toBe(false);
  });

  test("returns false when source is null", () => {
    getDb().delete(conversations).where(eq(conversations.id, "c1")).run();
    expect(isMemoryRetrospectiveConversation("c1")).toBe(false);
  });
});

describe("enqueueMemoryRetrospectiveOnCompaction", () => {
  test("untrusted trust class — no enqueue", () => {
    enqueueMemoryRetrospectiveOnCompaction("c1", "unknown");
    enqueueMemoryRetrospectiveOnCompaction("c1", "trusted_contact");
    enqueueMemoryRetrospectiveOnCompaction("c1", undefined);
    expect(pendingJobs()).toHaveLength(0);
  });

  test("guardian trust — enqueues with compaction debounce", () => {
    const before = Date.now();
    enqueueMemoryRetrospectiveOnCompaction("c1", "guardian");
    expect(pendingJobs()).toHaveLength(1);
    expect(pendingJobs()[0]!.runAfter).toBeGreaterThan(before + 100);
  });
});
