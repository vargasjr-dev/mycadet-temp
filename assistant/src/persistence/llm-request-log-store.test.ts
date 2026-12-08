/**
 * Tests for `setAgentLoopExitReasonOnLatestLog` and the
 * `agentLoopExitReason` field on the LogRow type. The helper stamps the
 * reason onto the most-recent `llm_request_logs` row for a conversation,
 * which is how downstream tooling distinguishes "loop kept going" (null)
 * from "loop exited because X" (specific reason) on a per-row basis.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { createConversation } from "./conversation-crud.js";
import { getLogsDb } from "./db-connection.js";
import { getDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import {
  getRequestLogById,
  recordRequestLog,
  setAgentLoopExitReasonOnLatestLog,
} from "./llm-request-log-store.js";
import {
  getCompactionLogsBetween,
  getRequestLogMetaById,
} from "./llm-request-log-store.js";
import { llmRequestLogs } from "./schema/infrastructure.js";

await initializeDb();

// llm_request_logs lives in the dedicated logs connection.
function resetLogs(): void {
  getLogsDb()!.delete(llmRequestLogs).run();
}

describe("setAgentLoopExitReasonOnLatestLog", () => {
  beforeEach(resetLogs);

  test("recordRequestLog leaves agentLoopExitReason NULL", () => {
    const id = recordRequestLog("conv-1", '{"req":1}', '{"res":1}');
    const row = getRequestLogById(id!);
    expect(row).not.toBeNull();
    expect(row!.agentLoopExitReason).toBeNull();
  });

  test("stamps the reason onto the most-recent log for the conversation", () => {
    const first = recordRequestLog("conv-1", '{"req":1}', '{"res":1}');
    // Ensure createdAt strict ordering — `recordRequestLog` uses
    // `Date.now()` and bun-sqlite is fast enough that two consecutive
    // inserts can share a millisecond. Sleep a tick to disambiguate.
    Bun.sleepSync(2);
    const second = recordRequestLog("conv-1", '{"req":2}', '{"res":2}');

    setAgentLoopExitReasonOnLatestLog("conv-1", "no_tool_calls");

    expect(getRequestLogById(first!)?.agentLoopExitReason).toBeNull();
    expect(getRequestLogById(second!)?.agentLoopExitReason).toBe(
      "no_tool_calls",
    );
  });

  test("scopes the stamp to the given conversation only", () => {
    const a = recordRequestLog("conv-a", '{"req":1}', '{"res":1}');
    Bun.sleepSync(2);
    const b = recordRequestLog("conv-b", '{"req":1}', '{"res":1}');

    setAgentLoopExitReasonOnLatestLog("conv-a", "yield_to_user");

    expect(getRequestLogById(a!)?.agentLoopExitReason).toBe("yield_to_user");
    // conv-b is later overall but belongs to a different conversation —
    // must stay NULL.
    expect(getRequestLogById(b!)?.agentLoopExitReason).toBeNull();
  });

  test("no-op when conversation has no logs", () => {
    expect(() =>
      setAgentLoopExitReasonOnLatestLog("conv-missing", "error"),
    ).not.toThrow();
  });

  test("does not clobber a previous run's reason when the current run never landed a row", () => {
    // Previous run: completes, lands a log, gets stamped.
    const prev = recordRequestLog("conv-1", '{"prev_req":1}', '{"prev_res":1}');
    setAgentLoopExitReasonOnLatestLog("conv-1", "no_tool_calls");
    expect(getRequestLogById(prev!)?.agentLoopExitReason).toBe("no_tool_calls");

    // Current run aborts pre-call (or similar) before any LLM call lands.
    // The helper must NOT overwrite the previous run's row.
    setAgentLoopExitReasonOnLatestLog("conv-1", "aborted_pre_call");
    expect(getRequestLogById(prev!)?.agentLoopExitReason).toBe("no_tool_calls");
  });

  test("stamps the current run's newest row even when a prior row is already stamped", () => {
    // Prior run already stamped.
    const prev = recordRequestLog("conv-1", '{"prev_req":1}', '{"prev_res":1}');
    setAgentLoopExitReasonOnLatestLog("conv-1", "no_tool_calls");

    // Current run lands a new log, then exits.
    Bun.sleepSync(2);
    const current = recordRequestLog(
      "conv-1",
      '{"cur_req":1}',
      '{"cur_res":1}',
    );
    setAgentLoopExitReasonOnLatestLog("conv-1", "yield_to_user");

    expect(getRequestLogById(prev!)?.agentLoopExitReason).toBe("no_tool_calls");
    expect(getRequestLogById(current!)?.agentLoopExitReason).toBe(
      "yield_to_user",
    );
  });
});

/**
 * Tests for the compaction-trail store helper `getCompactionLogsBetween`.
 *
 * Exercises the SQL directly against a real in-memory DB — same pattern
 * as `llm-request-log-turn-query.test.ts`. Each test sets up a small
 * conversation, inserts a mix of `mainAgent` / `compactionAgent` /
 * NULL-call-site rows with controlled `createdAt` timestamps, and
 * asserts the right subset comes back.
 */

await initializeDb();

function resetTables(): void {
  const db = getDb();
  // llm_request_logs lives in the dedicated logs connection.
  getLogsDb()!.delete(llmRequestLogs).run();
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

/**
 * Insert a log row and overwrite its `createdAt` so tests can assert
 * order/cutoff without relying on `Date.now()` timing.
 */
function insertLogAt(
  conversationId: string,
  createdAt: number,
  callSite: "mainAgent" | "compactionAgent" | null,
  requestPayload = "{}",
): string {
  // Logging is enabled in these tests, so the write always returns an id.
  const id = recordRequestLog(
    conversationId,
    requestPayload,
    "{}",
    undefined,
    "anthropic",
    callSite ?? undefined,
  )!;
  // Use the Drizzle update builder rather than `db.run("UPDATE … ?")` —
  // the drizzle wrapper doesn't accept positional parameters the same
  // way `bun:sqlite` does, and a silent no-op there manifests as zero
  // rows in the query under test (the inserted `created_at` keeps its
  // `Date.now()` value and ends up far in the future of the cutoff).
  getLogsDb()!
    .update(llmRequestLogs)
    .set({ createdAt })
    .where(eq(llmRequestLogs.id, id))
    .run();
  return id;
}

describe("getCompactionLogsBetween", () => {
  beforeEach(() => {
    resetTables();
  });

  test("returns only compactionAgent rows in the conversation, in the (after, before) window", () => {
    const conv = createConversation("test-conv");

    // Timeline (createdAt in ms):
    //   100 → compactionAgent  ← excluded (before the floor — would belong to an earlier turn)
    //   150 ← floor (the prior real call's createdAt)
    //   200 → mainAgent        ← excluded (wrong call site)
    //   300 → compactionAgent  ← included
    //   400 → null call site   ← excluded (pre-migration row, not a compaction)
    //   500 ← ceiling (the selected call's createdAt)
    //   600 → compactionAgent  ← excluded (after ceiling)
    insertLogAt(conv.id, 100, "compactionAgent");
    insertLogAt(conv.id, 200, "mainAgent");
    insertLogAt(conv.id, 300, "compactionAgent");
    insertLogAt(conv.id, 400, null);
    insertLogAt(conv.id, 600, "compactionAgent");

    const result = getCompactionLogsBetween(conv.id, 150, 500);
    expect(result).toHaveLength(1);
    expect(result[0]!.createdAt).toBe(300);
    expect(result[0]!.callSite).toBe("compactionAgent");
    expect(result[0]!.conversationId).toBe(conv.id);
  });

  test("null floor matches all compactions before the ceiling (first-real-call case)", () => {
    const conv = createConversation("null-floor");

    insertLogAt(conv.id, 100, "compactionAgent");
    insertLogAt(conv.id, 200, "compactionAgent");
    insertLogAt(conv.id, 300, "compactionAgent");
    insertLogAt(conv.id, 600, "compactionAgent");

    const result = getCompactionLogsBetween(conv.id, null, 500);
    expect(result.map((r) => r.createdAt)).toEqual([100, 200, 300]);
  });

  test("uses strict < at the ceiling (a row exactly at the cutoff is excluded)", () => {
    const conv = createConversation("strict-ceiling");

    insertLogAt(conv.id, 100, "compactionAgent");
    insertLogAt(conv.id, 500, "compactionAgent"); // exactly at the ceiling

    const result = getCompactionLogsBetween(conv.id, null, 500);
    expect(result).toHaveLength(1);
    expect(result[0]!.createdAt).toBe(100);
  });

  test("uses strict > at the floor (a row exactly at the floor is excluded)", () => {
    const conv = createConversation("strict-floor");

    insertLogAt(conv.id, 150, "compactionAgent"); // exactly at the floor
    insertLogAt(conv.id, 200, "compactionAgent");

    const result = getCompactionLogsBetween(conv.id, 150, 500);
    expect(result).toHaveLength(1);
    expect(result[0]!.createdAt).toBe(200);
  });

  test("scopes by conversation_id (other conversations are invisible)", () => {
    const a = createConversation("conv-a");
    const b = createConversation("conv-b");

    insertLogAt(a.id, 100, "compactionAgent");
    insertLogAt(b.id, 150, "compactionAgent");
    insertLogAt(a.id, 200, "compactionAgent");

    const result = getCompactionLogsBetween(a.id, null, 500);
    expect(result).toHaveLength(2);
    for (const row of result) {
      expect(row.conversationId).toBe(a.id);
    }
  });

  test("returns rows in chronological order by createdAt then id", () => {
    const conv = createConversation("ordered");

    // Insert out of order to verify the ORDER BY clause does the work.
    insertLogAt(conv.id, 300, "compactionAgent");
    insertLogAt(conv.id, 100, "compactionAgent");
    insertLogAt(conv.id, 200, "compactionAgent");

    const result = getCompactionLogsBetween(conv.id, null, 500);
    expect(result.map((r) => r.createdAt)).toEqual([100, 200, 300]);
  });

  test("returns an empty array when no compaction rows fall in the window", () => {
    const conv = createConversation("empty");

    // mainAgent (wrong site) + compactionAgent after the ceiling.
    insertLogAt(conv.id, 100, "mainAgent");
    insertLogAt(conv.id, 600, "compactionAgent");

    const result = getCompactionLogsBetween(conv.id, null, 500);
    expect(result).toEqual([]);
  });

  test("returns an empty array for an unknown conversation_id", () => {
    const result = getCompactionLogsBetween("nonexistent-conv", null, 500);
    expect(result).toEqual([]);
  });

  test("computes requestMessageCount in SQL without returning the request payload", () => {
    // GIVEN compaction rows whose request payloads use each provider
    // shape (Anthropic/OpenAI `messages`, Gemini `contents`, OpenAI
    // Responses `input`), plus rows where the count can't be derived
    const conv = createConversation("msg-count");
    insertLogAt(
      conv.id,
      100,
      "compactionAgent",
      JSON.stringify({ messages: [{}, {}, {}] }),
    );
    insertLogAt(
      conv.id,
      200,
      "compactionAgent",
      JSON.stringify({ contents: [{}, {}] }),
    );
    insertLogAt(
      conv.id,
      300,
      "compactionAgent",
      JSON.stringify({ input: [{}] }),
    );
    insertLogAt(conv.id, 400, "compactionAgent", "not-json{{{");
    insertLogAt(conv.id, 500, "compactionAgent", JSON.stringify({}));

    // WHEN querying the trail window
    const result = getCompactionLogsBetween(conv.id, null, 600);

    // THEN each row carries the SQL-computed message count (null when
    // the payload is malformed or has no known message array)
    expect(result.map((r) => r.requestMessageCount)).toEqual([
      3,
      2,
      1,
      null,
      null,
    ]);
    // AND the rows never include the request payload column
    for (const row of result) {
      expect("requestPayload" in row).toBe(false);
    }
  });
});

describe("getRequestLogMetaById", () => {
  beforeEach(() => {
    resetTables();
  });

  test("returns the row's metadata without either payload column", () => {
    // GIVEN a stored log row
    const conv = createConversation("meta-lookup");
    const id = insertLogAt(conv.id, 100, "compactionAgent", '{"big":true}');

    // WHEN looking it up by id
    const row = getRequestLogMetaById(id);

    // THEN the metadata comes back payload-free
    expect(row).not.toBeNull();
    expect(row!.id).toBe(id);
    expect(row!.conversationId).toBe(conv.id);
    expect(row!.createdAt).toBe(100);
    expect("requestPayload" in row!).toBe(false);
    expect("responsePayload" in row!).toBe(false);
  });

  test("returns null for an unknown id", () => {
    expect(getRequestLogMetaById("nonexistent")).toBeNull();
  });
});
