import { beforeEach, describe, expect, test } from "bun:test";

import { eq, sql } from "drizzle-orm";

import {
  addMessage,
  createConversation,
  forkConversation,
} from "./conversation-crud.js";
import { getDb, getLogsDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import {
  backfillMessageIdOnLogs,
  getCompactionLogsBetween,
  getRequestLogById,
  getRequestLogMetaById,
  getRequestLogsByMessageId,
  linkRequestLogsToMessage,
  recordRequestLog,
  relinkLlmRequestLogs,
  setAgentLoopExitReasonOnLatestLog,
} from "./llm-request-log-store.js";
import { toolInvocations } from "./schema/conversations.js";
import { llmRequestLogs } from "./schema/infrastructure.js";
/**
 * Tests for `setAgentLoopExitReasonOnLatestLog` and the
 * `agentLoopExitReason` field on the LogRow type. The helper stamps the
 * reason onto the most-recent `llm_request_logs` row for a conversation,
 * which is how downstream tooling distinguishes "loop kept going" (null)
 * from "loop exited because X" (specific reason) on a per-row basis.
 */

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

// llm_request_logs lives in the dedicated logs connection.
function logsDb() {
  return getLogsDb()!;
}

function resetTables(): void {
  const db = getDb();
  logsDb().delete(llmRequestLogs).run();
  db.delete(toolInvocations).run();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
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

function toolResultContent(toolUseIds: string[]): string {
  return JSON.stringify(
    toolUseIds.map((id) => ({
      type: "tool_result",
      tool_use_id: id,
      content: "ok",
      is_error: false,
    })),
  );
}

describe("getRequestLogsByMessageId — turn-aware query", () => {
  beforeEach(() => {
    resetTables();
  });

  test("single message, single log: backward compat — returns 1 log", async () => {
    const conv = createConversation("single-msg");
    await addMessage(conv.id, "user", "Hello", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Hi!", {
      skipIndexing: true,
    });

    // Record a log without messageId, then backfill
    recordRequestLog(conv.id, '{"prompt":"hi"}', '{"result":"hello"}');
    backfillMessageIdOnLogs(conv.id, a1.id);

    const logs = getRequestLogsByMessageId(a1.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.messageId).toBe(a1.id);
    expect(logs[0]?.conversationId).toBe(conv.id);
  });

  test("multi-step turn: returns logs from all assistant messages in the turn", async () => {
    const conv = createConversation("multi-step");

    // user → A1 (+ log1) → tool_result → A2 (+ log2)
    await addMessage(conv.id, "user", "Do the task", {
      skipIndexing: true,
    });

    // First LLM call → A1
    recordRequestLog(conv.id, '{"step":1}', '{"tool_use":"bash"}');
    const a1 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a1.id);

    // tool_result user message
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });

    // Second LLM call → A2
    recordRequestLog(conv.id, '{"step":2}', '{"result":"done"}');
    const a2 = await addMessage(conv.id, "assistant", "All done!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a2.id);

    // Query from A2 (the last message in the turn) → should return both logs
    const logs = getRequestLogsByMessageId(a2.id);
    expect(logs).toHaveLength(2);
    expect(logs[0]?.messageId).toBe(a1.id);
    expect(logs[1]?.messageId).toBe(a2.id);
    // Verify ordering is by createdAt ASC
    expect(logs[0]!.createdAt).toBeLessThanOrEqual(logs[1]!.createdAt);
  });

  test("fork fallback still works: forked message with no logs, source has turn logs", async () => {
    const source = createConversation("source-conv");

    // Build a multi-step turn in the source conversation
    await addMessage(source.id, "user", "Original task", {
      skipIndexing: true,
    });

    recordRequestLog(source.id, '{"step":1}', '{"tool":"bash"}');
    const a1 = await addMessage(source.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(source.id, a1.id);

    await addMessage(source.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });

    recordRequestLog(source.id, '{"step":2}', '{"result":"ok"}');
    const a2 = await addMessage(source.id, "assistant", "Done with source!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(source.id, a2.id);

    // Fork the conversation
    const fork = forkConversation({ conversationId: source.id });
    const forkMessages = (await import("./conversation-crud.js")).getMessages(
      fork.id,
    );
    const forkLastAssistant = forkMessages
      .filter((m) => m.role === "assistant")
      .at(-1);
    expect(forkLastAssistant).toBeDefined();

    // The fork has no LLM logs of its own — should fall back to source turn's logs
    const logs = getRequestLogsByMessageId(forkLastAssistant!.id);
    expect(logs).toHaveLength(2);
    expect(logs[0]?.conversationId).toBe(source.id);
    expect(logs[1]?.conversationId).toBe(source.id);
  });

  test("logs from different turns don't bleed", async () => {
    const conv = createConversation("two-turns");

    // First turn: user → A1 (+ log1)
    await addMessage(conv.id, "user", "First question", {
      skipIndexing: true,
    });
    recordRequestLog(conv.id, '{"turn":1}', '{"answer":"first"}');
    const a1 = await addMessage(conv.id, "assistant", "First answer", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a1.id);

    // Second turn: user → A2 (+ log2) → tool_result → A3 (+ log3)
    await addMessage(conv.id, "user", "Second question", {
      skipIndexing: true,
    });
    recordRequestLog(conv.id, '{"turn":2,"step":1}', '{"tool":"bash"}');
    const a2 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a2.id);

    await addMessage(conv.id, "user", toolResultContent(["tool-2"]), {
      skipIndexing: true,
    });

    recordRequestLog(conv.id, '{"turn":2,"step":2}', '{"result":"done"}');
    const a3 = await addMessage(conv.id, "assistant", "Second done!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a3.id);

    // Query second turn → should only return logs for A2 and A3, NOT A1
    const secondTurnLogs = getRequestLogsByMessageId(a3.id);
    expect(secondTurnLogs).toHaveLength(2);
    expect(secondTurnLogs[0]?.messageId).toBe(a2.id);
    expect(secondTurnLogs[1]?.messageId).toBe(a3.id);

    // Query first turn → should only return log for A1
    const firstTurnLogs = getRequestLogsByMessageId(a1.id);
    expect(firstTurnLogs).toHaveLength(1);
    expect(firstTurnLogs[0]?.messageId).toBe(a1.id);
  });

  test("recovers orphaned logs from deleted intermediate messages", () => {
    // Simulate a turn where intermediate messages were deleted but logs remain.
    // Use explicit timestamps via raw SQL to avoid timing-dependent flakes.
    const T = 1_700_000_000_000;
    const db = getDb();
    const conv = createConversation("orphan-test");

    // Insert messages with controlled timestamps via raw SQL.
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u1-o', ${conv.id}, 'user', '"Do the task"', ${T})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a3-o', ${conv.id}, 'assistant', '"Done!"', ${T + 30000})`,
    );

    // Orphaned log 1: message_id points to a deleted message
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-orphan-1",
        conversationId: conv.id,
        messageId: "deleted-msg-A1",
        provider: "anthropic",
        requestPayload: '{"step":1}',
        responsePayload: '{"tool":"bash"}',
        createdAt: T + 5000,
      })
      .run();

    // Orphaned log 2
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-orphan-2",
        conversationId: conv.id,
        messageId: "deleted-msg-A2",
        provider: "anthropic",
        requestPayload: '{"step":2}',
        responsePayload: '{"tool":"file_write"}',
        createdAt: T + 15_000,
      })
      .run();

    // Surviving log: backfilled to the surviving assistant message
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-surviving",
        conversationId: conv.id,
        messageId: "a3-o",
        provider: "anthropic",
        requestPayload: '{"step":3}',
        responsePayload: '{"text":"Done!"}',
        createdAt: T + 29_000,
      })
      .run();

    // Query from the surviving assistant message → should find all 3 logs
    const logs = getRequestLogsByMessageId("a3-o");
    expect(logs).toHaveLength(3);
    expect(logs[0]?.id).toBe("log-orphan-1");
    expect(logs[1]?.id).toBe("log-orphan-2");
    expect(logs[2]?.id).toBe("log-surviving");
  });

  test("recovers unlinked logs (messageId IS NULL) within the turn time range", () => {
    // Simulate the race: logs recorded with NULL messageId, backfill hasn't run yet.
    const T = 1_700_000_000_000;
    const db = getDb();
    const conv = createConversation("unlinked-test");

    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u1-ul', ${conv.id}, 'user', '"Do the task"', ${T})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a1-ul', ${conv.id}, 'assistant', '"Done!"', ${T + 30000})`,
    );

    // Unlinked log: messageId is NULL (backfill hasn't run yet)
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-unlinked-1",
        conversationId: conv.id,
        messageId: null,
        provider: "anthropic",
        requestPayload: '{"step":1}',
        responsePayload: '{"tool":"bash"}',
        createdAt: T + 5000,
      })
      .run();

    // Linked log: already backfilled to the assistant message
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-linked-1",
        conversationId: conv.id,
        messageId: "a1-ul",
        provider: "anthropic",
        requestPayload: '{"step":2}',
        responsePayload: '{"text":"Done!"}',
        createdAt: T + 29_000,
      })
      .run();

    const logs = getRequestLogsByMessageId("a1-ul");
    expect(logs).toHaveLength(2);
    expect(logs[0]?.id).toBe("log-unlinked-1");
    expect(logs[1]?.id).toBe("log-linked-1");

    // Verify opportunistic backfill ran: the unlinked log should now have a messageId
    const backfilledLog = logsDb()
      .select({ messageId: llmRequestLogs.messageId })
      .from(llmRequestLogs)
      .where(sql`${llmRequestLogs.id} = 'log-unlinked-1'`)
      .get();
    expect(backfilledLog?.messageId).toBe("a1-ul");
  });

  test("unlinked logs from different conversations don't bleed", () => {
    const T = 1_700_000_000_000;
    const db = getDb();
    const convA = createConversation("conv-a");
    const convB = createConversation("conv-b");

    // Conversation A: user + assistant + unlinked log
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u1-a', ${convA.id}, 'user', '"Hello A"', ${T})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a1-a', ${convA.id}, 'assistant', '"Hi A"', ${T + 10000})`,
    );
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-conv-a",
        conversationId: convA.id,
        messageId: null,
        provider: "anthropic",
        requestPayload: '{"conv":"A"}',
        responsePayload: '{"r":"A"}',
        createdAt: T + 5000,
      })
      .run();

    // Conversation B: user + assistant + unlinked log (overlapping timestamps)
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u1-b', ${convB.id}, 'user', '"Hello B"', ${T})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a1-b', ${convB.id}, 'assistant', '"Hi B"', ${T + 10000})`,
    );
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-conv-b",
        conversationId: convB.id,
        messageId: null,
        provider: "anthropic",
        requestPayload: '{"conv":"B"}',
        responsePayload: '{"r":"B"}',
        createdAt: T + 5000,
      })
      .run();

    // Query from conv A → should only find conv A's log
    const logsA = getRequestLogsByMessageId("a1-a");
    expect(logsA).toHaveLength(1);
    expect(logsA[0]?.id).toBe("log-conv-a");

    // Query from conv B → should only find conv B's log
    const logsB = getRequestLogsByMessageId("a1-b");
    expect(logsB).toHaveLength(1);
    expect(logsB[0]?.id).toBe("log-conv-b");
  });

  test("unlinked logs from different turns don't bleed", () => {
    const T = 1_700_000_000_000;
    const db = getDb();
    const conv = createConversation("two-turn-unlinked");

    // Turn 1: user → assistant (with linked log)
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u1-t', ${conv.id}, 'user', '"Turn 1"', ${T})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a1-t', ${conv.id}, 'assistant', '"Answer 1"', ${T + 10000})`,
    );
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-turn1-unlinked",
        conversationId: conv.id,
        messageId: null,
        provider: "anthropic",
        requestPayload: '{"turn":1}',
        responsePayload: '{"r":1}',
        createdAt: T + 5000,
      })
      .run();

    // Turn 2: user → assistant (with unlinked log)
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('u2-t', ${conv.id}, 'user', '"Turn 2"', ${T + 60000})`,
    );
    db.run(
      sql`INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('a2-t', ${conv.id}, 'assistant', '"Answer 2"', ${T + 70000})`,
    );
    logsDb()
      .insert(llmRequestLogs)
      .values({
        id: "log-turn2-unlinked",
        conversationId: conv.id,
        messageId: null,
        provider: "anthropic",
        requestPayload: '{"turn":2}',
        responsePayload: '{"r":2}',
        createdAt: T + 65000,
      })
      .run();

    // Query turn 2 → should only find turn 2's unlinked log
    const turn2Logs = getRequestLogsByMessageId("a2-t");
    expect(turn2Logs).toHaveLength(1);
    expect(turn2Logs[0]?.id).toBe("log-turn2-unlinked");

    // Query turn 1 → should only find turn 1's unlinked log
    const turn1Logs = getRequestLogsByMessageId("a1-t");
    expect(turn1Logs).toHaveLength(1);
    expect(turn1Logs[0]?.id).toBe("log-turn1-unlinked");
  });

  test("relinkLlmRequestLogs moves logs from deleted messages to consolidated message", async () => {
    const conv = createConversation("relink-test");

    // Simulate multi-step turn: user → A1 (+ log1) → tool_result → A2 (+ log2)
    await addMessage(conv.id, "user", "Do the task", {
      skipIndexing: true,
    });

    // First LLM call → A1 (tool_use response)
    recordRequestLog(conv.id, '{"step":1}', '{"tool_use":"bash"}');
    const a1 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a1.id);

    // tool_result user message
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });

    // Second LLM call → A2 (text response)
    recordRequestLog(conv.id, '{"step":2}', '{"result":"done"}');
    const a2 = await addMessage(conv.id, "assistant", "All done!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, a2.id);

    // Simulate consolidation: re-link logs from A2 to A1, then delete A2
    relinkLlmRequestLogs([a2.id], a1.id);

    // Both logs should now be findable via A1
    const logs = getRequestLogsByMessageId(a1.id);
    expect(logs).toHaveLength(2);
    expect(logs[0]?.messageId).toBe(a1.id);
    expect(logs[1]?.messageId).toBe(a1.id);
  });
});

describe("compaction-call attribution", () => {
  beforeEach(() => {
    resetTables();
  });

  test("fork: an unlinked compactionAgent row does not eclipse the source turn's calls", async () => {
    const source = createConversation("eclipse-source");
    await addMessage(source.id, "user", "Original question", {
      skipIndexing: true,
    });
    recordRequestLog(source.id, '{"turn":"src"}', '{"answer":"hi"}');
    const reply = await addMessage(source.id, "assistant", "Answer", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(source.id, reply.id);

    const fork = forkConversation({ conversationId: source.id });
    const forkMessages = (await import("./conversation-crud.js")).getMessages(
      fork.id,
    );
    const forkReply = forkMessages.filter((m) => m.role === "assistant").at(-1);
    expect(forkReply).toBeDefined();

    // A summarize-up-to compaction call lands in the fork, unlinked, inside
    // the pre-fork turn's open-ended time window.
    recordRequestLog(
      fork.id,
      '{"compaction":true}',
      '{"summary":"..."}',
      undefined,
      "openrouter",
      "compactionAgent",
    );

    const logs = getRequestLogsByMessageId(forkReply!.id);
    const callSites = logs.map((l) => l.callSite);
    // The recovery may claim the companion row into the window, but the
    // fork-source fallback must still surface the turn's real call.
    expect(callSites).toContain(null);
    expect(logs.some((l) => l.conversationId === source.id)).toBe(true);
  });

  test("a linked compaction row belongs to the card's own group, not the prior turn", async () => {
    const conv = createConversation("card-group");
    await addMessage(conv.id, "user", "Chat away", { skipIndexing: true });
    recordRequestLog(conv.id, '{"turn":"main"}', '{"answer":"sure"}');
    const reply = await addMessage(conv.id, "assistant", "Sure!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, reply.id);

    // Summarize-up-to persists a card and links the compaction row to it.
    const compactionLogId = recordRequestLog(
      conv.id,
      '{"compaction":true}',
      '{"summary":"..."}',
      undefined,
      "openrouter",
      "compactionAgent",
    );
    const card = await addMessage(
      conv.id,
      "assistant",
      "**Conversation summarized**",
      {
        metadata: { messageKind: "system_card" },
        skipIndexing: true,
      },
    );
    linkRequestLogsToMessage([compactionLogId!], card.id);

    // The prior turn keeps only its own call…
    const turnLogs = getRequestLogsByMessageId(reply.id);
    expect(turnLogs).toHaveLength(1);
    expect(turnLogs[0]?.messageId).toBe(reply.id);

    // …and the card's group holds exactly the compaction call.
    const cardLogs = getRequestLogsByMessageId(card.id);
    expect(cardLogs).toHaveLength(1);
    expect(cardLogs[0]?.id).toBe(compactionLogId!);
    expect(cardLogs[0]?.messageId).toBe(card.id);
  });

  test("a card that is a user message's only reply is that turn's group (/compact shape)", async () => {
    const conv = createConversation("compact-turn");
    const userMsg = await addMessage(conv.id, "user", "/compact", {
      skipIndexing: true,
    });
    const compactionLogId = recordRequestLog(
      conv.id,
      '{"compaction":true}',
      '{"summary":"..."}',
      undefined,
      "openrouter",
      "compactionAgent",
    );
    const card = await addMessage(conv.id, "assistant", "**Compacted**", {
      metadata: { messageKind: "system_card" },
      skipIndexing: true,
    });
    linkRequestLogsToMessage([compactionLogId!], card.id);

    const logs = getRequestLogsByMessageId(userMsg.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.id).toBe(compactionLogId!);
  });

  test("recovery on the prior turn cannot defeat the deliberate card link", async () => {
    const conv = createConversation("link-race");
    await addMessage(conv.id, "user", "Chat away", { skipIndexing: true });
    recordRequestLog(conv.id, '{"turn":"main"}', '{"answer":"sure"}');
    const reply = await addMessage(conv.id, "assistant", "Sure!", {
      skipIndexing: true,
    });
    backfillMessageIdOnLogs(conv.id, reply.id);

    // The compaction call is recorded unlinked, before its result card
    // persists — its createdAt falls inside the prior turn's open time window.
    const compactionLogId = recordRequestLog(
      conv.id,
      '{"compaction":true}',
      '{"summary":"..."}',
      undefined,
      "openrouter",
      "compactionAgent",
    );

    // Race: the inspector queries the prior turn in the window between the
    // compaction call and the card link. Recovery may sweep the unlinked
    // compaction row into the view, but it must NOT durably stamp it onto this
    // turn — otherwise the IS-NULL-guarded link below would no-op.
    getRequestLogsByMessageId(reply.id);
    const afterRecovery = logsDb()
      .select({ messageId: llmRequestLogs.messageId })
      .from(llmRequestLogs)
      .where(sql`${llmRequestLogs.id} = ${compactionLogId!}`)
      .get();
    expect(afterRecovery?.messageId).toBeNull();

    // The card persists and the route deliberately links the compaction row.
    const card = await addMessage(conv.id, "assistant", "**Compacted**", {
      metadata: { messageKind: "system_card" },
      skipIndexing: true,
    });
    linkRequestLogsToMessage([compactionLogId!], card.id);

    // The deliberate link wins: the compaction call belongs to the card…
    const cardLogs = getRequestLogsByMessageId(card.id);
    expect(cardLogs).toHaveLength(1);
    expect(cardLogs[0]?.id).toBe(compactionLogId!);
    expect(cardLogs[0]?.messageId).toBe(card.id);

    // …and the prior turn keeps only its own mainAgent call.
    const turnLogs = getRequestLogsByMessageId(reply.id);
    expect(turnLogs).toHaveLength(1);
    expect(turnLogs[0]?.messageId).toBe(reply.id);
  });
});
