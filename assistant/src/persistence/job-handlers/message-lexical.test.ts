import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";
import { z } from "zod";

import { resetDbForTesting } from "../../__tests__/db-test-helpers.js";
import { DEFAULT_CONFIG } from "../../config/defaults.js";
import {
  getConfig,
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
} from "../../config/loader.js";
import { AssistantConfig } from "../../config/schema.js";
import { consolidateAssistantMessages } from "../../daemon/conversation-history.js";
import {
  registerPluginHooks,
  unregisterPluginHooks,
} from "../../hooks/registry.js";
import memoryConversationDeleted from "../../plugins/defaults/memory/hooks/conversation-deleted.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import { isObjectRecord } from "../../util/object.js";
import type { MessageRole } from "../conversation-crud.js";
import {
  addMessage,
  createConversation,
  deleteConversation,
  deleteConversationGently,
  deleteLastExchange,
  deleteMessageById,
  forkConversation,
  getMessages,
  updateMessageContent,
} from "../conversation-crud.js";
import { getDb, getMemoryDb } from "../db-connection.js";
import { initializeDb } from "../db-init.js";
import { generateSparseEmbedding } from "../embeddings/embedding-backend.js";
import type { SparseEmbedding } from "../embeddings/embedding-types.js";
import type { MemoryJob, MemoryJobType } from "../jobs-store.js";
import { enqueueMemoryJob } from "../jobs-store.js";
import { conversations, messages } from "../schema/conversations.js";
import { memoryJobs } from "../schema/memory-core.js";
import {
  enqueueDeleteMessageLexical,
  enqueueLexicalIndexForMessage,
  enqueuePurgeConversationLexical,
  indexMessageLexicalJob,
  purgeConversationLexicalJob,
} from "./message-lexical.js";

// Capture calls into the lexical index singleton.
const upsertCalls: Array<{
  messageId: string;
  sparse: SparseEmbedding;
  payload: { conversationId: string; createdAt: number };
}> = [];
const deleteByConversationCalls: string[] = [];

const deleteByMessageIdCalls: string[] = [];
const fakeIndex = {
  deleteByMessageId: async (messageId: string) => {
    deleteByMessageIdCalls.push(messageId);
  },
  upsertMessage: async (
    messageId: string,
    sparse: SparseEmbedding,
    payload: { conversationId: string; createdAt: number },
  ) => {
    upsertCalls.push({ messageId, sparse, payload });
  },
  deleteByConversation: async (conversationId: string) => {
    deleteByConversationCalls.push(conversationId);
  },
};

// Model the process-local singleton so the worker scenario (init never ran in
// this process) is exercisable: getMessagesLexicalIndex throws until
// initMessagesLexicalIndex sets it, mirroring the real module's behavior.
let singletonReady = true;
const initConfigCalls: Array<{
  url: string;
  collection?: string;
  onDisk?: boolean;
}> = [];

function resetLexicalSingleton(ready: boolean): void {
  singletonReady = ready;
  initConfigCalls.length = 0;
}

mock.module("../embeddings/messages-lexical-index.js", () => ({
  MESSAGES_LEXICAL_COLLECTION: "messages_lexical",
  getMessagesLexicalIndex: () => {
    if (!singletonReady) {
      throw new Error("Messages lexical index not initialized.");
    }
    return fakeIndex;
  },
  initMessagesLexicalIndex: (config: {
    url: string;
    collection?: string;
    onDisk?: boolean;
  }) => {
    initConfigCalls.push(config);
    singletonReady = true;
    return fakeIndex;
  },
}));

// `generateSparseEmbedding` is a pure local TF-IDF encoder (no provider call),
// so it runs unmocked — mocking `embedding-backend.js` wholesale would starve
// its other named exports that the db-init import graph pulls in.

const TEST_CONFIG: AssistantConfig = DEFAULT_CONFIG;

function makeJob(
  type: MemoryJob["type"],
  payload: Record<string, unknown>,
): MemoryJob {
  return {
    id: "job-1",
    type,
    payload,
    status: "running",
    attempts: 0,
    deferrals: 0,
    runAfter: 0,
    lastError: null,
    startedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function insertConversation(id: string): void {
  const now = Date.now();
  getDb()
    .insert(conversations)
    .values({ id, createdAt: now, updatedAt: now })
    .run();
}

function insertMessage(opts: {
  id: string;
  conversationId: string;
  content: string;
  createdAt: number;
  role?: MessageRole;
  metadata?: string;
}): void {
  getDb()
    .insert(messages)
    .values({
      id: opts.id,
      conversationId: opts.conversationId,
      role: opts.role ?? "user",
      content: opts.content,
      createdAt: opts.createdAt,
      ...(opts.metadata !== undefined ? { metadata: opts.metadata } : {}),
    })
    .run();
}

describe("indexMessageLexicalJob", () => {
  // initializeDb runs the full migration chain; under parallel CI load it can
  // exceed bun's default 5s hook timeout, so allow more.
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);

  beforeEach(async () => {
    upsertCalls.length = 0;
    deleteByConversationCalls.length = 0;
    resetLexicalSingleton(true);
    resetDbForTesting();
    await initializeDb();
  }, 30_000);

  test("loads the message and upserts it into the lexical index", async () => {
    const createdAt = 1_700_000_000_000;
    const content = "hello lexical world";
    insertConversation("conv-1");
    insertMessage({
      id: "msg-1",
      conversationId: "conv-1",
      content,
      createdAt,
    });

    await indexMessageLexicalJob(
      makeJob("index_message_lexical", { messageId: "msg-1" }),
      TEST_CONFIG,
    );

    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].messageId).toBe("msg-1");
    // The handler encodes the message content via the local sparse encoder.
    expect(upsertCalls[0].sparse).toEqual(generateSparseEmbedding(content));
    expect(upsertCalls[0].payload).toEqual({
      conversationId: "conv-1",
      createdAt,
    });
  });

  test("no-ops when messageId is missing from the payload", async () => {
    await indexMessageLexicalJob(
      makeJob("index_message_lexical", {}),
      TEST_CONFIG,
    );
    expect(upsertCalls).toHaveLength(0);
  });

  test("no-ops when the message no longer exists", async () => {
    await indexMessageLexicalJob(
      makeJob("index_message_lexical", { messageId: "nonexistent" }),
      TEST_CONFIG,
    );
    expect(upsertCalls).toHaveLength(0);
  });

  test("lazily initializes the index from config when not yet initialized (worker process)", async () => {
    // Simulate the out-of-process worker, which never runs runMemoryStartup —
    // the singleton is not initialized in this process.
    resetLexicalSingleton(false);

    const createdAt = 1_700_000_000_001;
    insertConversation("conv-w");
    insertMessage({
      id: "msg-w",
      conversationId: "conv-w",
      content: "indexed by the worker",
      createdAt,
    });

    await indexMessageLexicalJob(
      makeJob("index_message_lexical", { messageId: "msg-w" }),
      TEST_CONFIG,
    );

    // The handler initialized the index from config instead of throwing.
    expect(initConfigCalls).toHaveLength(1);
    expect(initConfigCalls[0]).toEqual({
      url: TEST_CONFIG.memory.qdrant.url,
      collection: "messages_lexical",
      onDisk: TEST_CONFIG.memory.qdrant.onDisk,
    });
    // ...and proceeded to index the message.
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].messageId).toBe("msg-w");
  });
});

describe("purgeConversationLexicalJob", () => {
  beforeAll(async () => {
    await initializeDb();
  }, 30_000);

  beforeEach(async () => {
    upsertCalls.length = 0;
    deleteByConversationCalls.length = 0;
    resetLexicalSingleton(true);
    resetDbForTesting();
    await initializeDb();
  }, 30_000);

  test("deletes the conversation's points from the lexical index", async () => {
    await purgeConversationLexicalJob(
      makeJob("purge_conversation_lexical", { conversationId: "conv-9" }),
      TEST_CONFIG,
    );
    expect(deleteByConversationCalls).toEqual(["conv-9"]);
  });

  test("no-ops when conversationId is missing from the payload", async () => {
    await purgeConversationLexicalJob(
      makeJob("purge_conversation_lexical", {}),
      TEST_CONFIG,
    );
    expect(deleteByConversationCalls).toHaveLength(0);
  });

  test("lazily initializes the index from config when not yet initialized (worker process)", async () => {
    resetLexicalSingleton(false);

    await purgeConversationLexicalJob(
      makeJob("purge_conversation_lexical", { conversationId: "conv-w" }),
      TEST_CONFIG,
    );

    expect(initConfigCalls).toHaveLength(1);
    expect(deleteByConversationCalls).toEqual(["conv-w"]);
  });
});

// Integration coverage for the messages lexical-index write wiring:
//   - a real persist (`addMessage`) enqueues one `index_message_lexical` job
//     for the message, regardless of whether memory is enabled or disabled
//     (message-content search is host infrastructure);
//   - forking a conversation copies message rows WITHOUT routing through
//     the persist path, so a fork enqueues ZERO `index_message_lexical`
//     jobs (the fork-exclusion regression);
//   - wiping a conversation enqueues one `purge_conversation_lexical` job.
//
// The heavy segment indexer (`indexMessageNow`) is stubbed to a no-op so these
// tests exercise only the lexical enqueue seam, not the embedding/extraction
// machinery. Memory config is real (default-enabled), flipped on disk for the
// disabled case.

// Stub the segment indexer so the persist path's memory indexing runs cheaply.
// The lexical enqueue is a separate call on the persist path and still fires.
// Other exports are provided so any transitive importer of this module
// resolves. `throwFromIndex` lets a test simulate a transient segment-indexing
// failure to prove the lexical enqueue survives it.
const metadataConversationSchema = z.looseObject({
  conversationId: z.string().optional(),
});
const metadataMessageSchema = z.looseObject({
  messageId: z.string().optional(),
});

let throwFromIndex = false;
mock.module("../../plugins/defaults/memory/indexer.js", () => ({
  MIN_SEGMENT_CHARS: 50,
  indexMessageNow: async () => {
    if (throwFromIndex) {
      throw new Error("simulated segment-indexing failure");
    }
    return { indexedSegments: 0, enqueuedJobs: 0 };
  },
  enqueueBackfillJob: () => "",
  enqueueRebuildIndexJob: () => "",
}));

await initializeDb();

// Register the memory plugin's `conversation-deleted` hook the way boot does,
// so the delete primitives' dispatch reaches the plugin's job sweep.
registerPluginHooks("default-memory", {
  "conversation-deleted": memoryConversationDeleted,
});

/** Poll until `read()` returns a defined value or the timeout elapses. */
async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 2000,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined || Date.now() > deadline) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function countJobs(type: MemoryJobType, conversationId?: string): number {
  const rows = getMemoryDb()!
    .select({ payload: memoryJobs.payload })
    .from(memoryJobs)
    .where(eq(memoryJobs.type, type))
    .all();
  if (conversationId == null) {
    return rows.length;
  }
  return rows.filter((r) => {
    try {
      return (
        metadataConversationSchema.parse(JSON.parse(r.payload))
          .conversationId === conversationId
      );
    } catch {
      return false;
    }
  }).length;
}

function lexicalJobMessageIds(): string[] {
  return getMemoryDb()!
    .select({ payload: memoryJobs.payload })
    .from(memoryJobs)
    .where(eq(memoryJobs.type, "index_message_lexical"))
    .all()
    .map((r) => {
      try {
        return (
          metadataMessageSchema.parse(JSON.parse(r.payload)).messageId ?? ""
        );
      } catch {
        return "";
      }
    });
}

function resetMemoryJobs(): void {
  getMemoryDb()!.delete(memoryJobs).run();
}

function setMemoryEnabled(enabled: boolean): void {
  const raw = loadRawConfig();
  const memory = isObjectRecord(raw.memory) ? raw.memory : {};
  saveRawConfig({ ...raw, memory: { ...memory, enabled } });
  invalidateConfigCache();
}

describe("messages lexical-index dual-write", () => {
  beforeEach(() => {
    resetMemoryJobs();
  });

  afterEach(() => {
    // Restore the default-enabled config so a disabled-case test cannot leak
    // into later tests sharing this process.
    setMemoryEnabled(true);
    throwFromIndex = false;
  });

  test("addMessage enqueues one index_message_lexical job for the persisted message", async () => {
    const conv = createConversation("Lexical persist thread");
    const message = await addMessage(conv.id, "user", "hello lexical world");

    const ids = lexicalJobMessageIds();
    expect(ids).toContain(message.id);
    expect(ids.filter((id) => id === message.id)).toHaveLength(1);
  });

  test("lexical job is still enqueued when segment indexing (indexMessageNow) throws", async () => {
    // The sparse lexical job is independent of the dense embedding path, so a
    // transient segment-indexing failure must not leave the message missing
    // from the lexical index. `addMessage` catches the indexing throw as
    // non-fatal.
    throwFromIndex = true;
    const conv = createConversation("Segment failure thread");
    const message = await addMessage(
      conv.id,
      "user",
      "index me despite failure",
    );

    expect(lexicalJobMessageIds()).toContain(message.id);
  });

  test("addMessage still enqueues an index_message_lexical job when memory is disabled", async () => {
    setMemoryEnabled(false);
    const conv = createConversation("Disabled memory thread");
    const message = await addMessage(
      conv.id,
      "user",
      "lexically indexed regardless of memory state",
    );

    expect(lexicalJobMessageIds()).toContain(message.id);
  });

  test("enqueueLexicalIndexForMessage no-ops on an empty message id", () => {
    enqueueLexicalIndexForMessage("");
    expect(countJobs("index_message_lexical")).toBe(0);
  });

  test("forking a conversation enqueues ZERO index_message_lexical jobs", async () => {
    const source = createConversation("Fork exclusion thread");
    // Persist source messages through the real path so each enqueues a lexical
    // job — this makes the "fork adds none" assertion meaningful.
    await addMessage(source.id, "user", "Draft a launch plan");
    await addMessage(source.id, "assistant", "Here is a first pass.");
    await addMessage(source.id, "user", "Fork from here");

    const beforeFork = countJobs("index_message_lexical");
    expect(beforeFork).toBe(3);

    // The fork copies every source row directly, bypassing the addMessage
    // persist path (and its lexical enqueue).
    const fork = forkConversation({ conversationId: source.id });
    expect(fork.id).not.toBe(source.id);

    // No new lexical index jobs were enqueued for the copied fork rows.
    expect(countJobs("index_message_lexical")).toBe(beforeFork);
    // ...and specifically none of the fork's own message ids were enqueued.
    const enqueuedMessageIds = new Set(lexicalJobMessageIds());
    for (const forkMessage of getMessages(fork.id)) {
      expect(enqueuedMessageIds.has(forkMessage.id)).toBe(false);
    }
  });

  test("deleteConversation (direct, no route) enqueues a purge for the conversation", async () => {
    // Retrospective startup cleanup calls deleteConversation directly, bypassing
    // the HTTP route — the purge must still fire from the shared primitive.
    const conv = createConversation("Direct delete thread");
    await addMessage(conv.id, "user", "index me then delete me");

    resetMemoryJobs();
    deleteConversation(conv.id);

    expect(countJobs("purge_conversation_lexical", conv.id)).toBe(1);
  });

  test("deleteConversation fails its pending memory jobs but leaves host jobs runnable", async () => {
    const conv = createConversation("Cancel pending jobs thread");
    await addMessage(conv.id, "user", "index me then delete me");

    resetMemoryJobs();
    // One memory-plugin job type, one host-owned job type — both keyed by the
    // conversation id.
    enqueueMemoryJob("graph_extract", { conversationId: conv.id });
    enqueueMemoryJob("build_conversation_summary", { conversationId: conv.id });

    deleteConversation(conv.id);

    const jobStatus = (type: MemoryJobType): string | undefined =>
      getMemoryDb()!
        .select({ status: memoryJobs.status, payload: memoryJobs.payload })
        .from(memoryJobs)
        .where(eq(memoryJobs.type, type))
        .all()
        .find((r) => {
          try {
            return (
              metadataConversationSchema.parse(JSON.parse(r.payload))
                .conversationId === conv.id
            );
          } catch {
            return false;
          }
        })?.status;

    // The hook dispatch is fire-and-forget, so wait for the plugin's sweep to
    // land before asserting.
    const graphExtractStatus = await waitFor(() =>
      jobStatus("graph_extract") === "failed" ? "failed" : undefined,
    );
    expect(graphExtractStatus).toBe("failed");
    // The sweep is scoped to the plugin's own job types: host-owned jobs —
    // including the purge the delete primitive itself enqueued — stay
    // runnable.
    expect(jobStatus("build_conversation_summary")).toBe("pending");
    expect(jobStatus("purge_conversation_lexical")).toBe("pending");
  });

  test("deleteConversationGently (retrospective GC) enqueues a purge for the conversation", async () => {
    const conv = createConversation("Gentle delete thread");
    await addMessage(conv.id, "user", "index me then gently delete me");

    resetMemoryJobs();
    await deleteConversationGently(conv.id);

    expect(countJobs("purge_conversation_lexical", conv.id)).toBe(1);
  });

  test("deleteMessageById enqueues a delete_message_lexical job for the removed message", async () => {
    const conv = createConversation("Single delete thread");
    const message = await addMessage(conv.id, "user", "delete just me");

    resetMemoryJobs();
    deleteMessageById(message.id);

    const ids = getMemoryDb()!
      .select({ payload: memoryJobs.payload })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "delete_message_lexical"))
      .all()
      .map((r) => metadataMessageSchema.parse(JSON.parse(r.payload)).messageId);
    expect(ids).toEqual([message.id]);
  });

  test("deleteMessageById for a nonexistent message enqueues nothing", () => {
    resetMemoryJobs();
    deleteMessageById("does-not-exist");
    expect(countJobs("delete_message_lexical")).toBe(0);
  });

  test("deleteLastExchange enqueues delete_message_lexical for every removed message", async () => {
    // Undo bulk-deletes the last user turn + everything after it via a single
    // `tx.delete(messages)`, bypassing `deleteMessageById`. It must still purge
    // each removed message's lexical point.
    const conv = createConversation("Undo thread");
    await addMessage(conv.id, "user", "first user turn");
    await addMessage(conv.id, "assistant", "first assistant reply");
    const lastUser = await addMessage(conv.id, "user", "undo this turn");
    const lastAssistant = await addMessage(
      conv.id,
      "assistant",
      "and this reply",
    );

    resetMemoryJobs();
    const removed = deleteLastExchange(conv.id);
    expect(removed).toBe(2);

    const deletedIds = getMemoryDb()!
      .select({ payload: memoryJobs.payload })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "delete_message_lexical"))
      .all()
      .map((r) => metadataMessageSchema.parse(JSON.parse(r.payload)).messageId);
    expect(new Set(deletedIds)).toEqual(
      new Set([lastUser.id, lastAssistant.id]),
    );
  });

  test("updateMessageContent (CRUD primitive) does not enqueue a reindex on its own", async () => {
    // The reindex is owned by the semantic seams (streaming finalize, edits,
    // consolidation), NOT the low-level primitive — this keeps mid-stream
    // partial flushes and tool-timing stamps from spamming reindex jobs.
    const conv = createConversation("Raw update thread");
    const message = await addMessage(conv.id, "user", "original text");

    resetMemoryJobs();
    updateMessageContent(
      message.id,
      JSON.stringify([{ type: "text", text: "edited text" }]),
    );

    expect(countJobs("index_message_lexical")).toBe(0);
  });

  test("consolidation reindexes the retained message and purges the merged-away rows", async () => {
    const conv = createConversation("Consolidation thread");
    const userMsg = await addMessage(conv.id, "user", "do a multi-step task");
    const retained = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "first assistant segment" }]),
    );
    const mergedAway = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "second assistant segment" }]),
    );

    resetMemoryJobs();
    const didConsolidate = consolidateAssistantMessages(conv.id, userMsg.id);
    expect(didConsolidate).toBe(true);

    // The retained (first) assistant row is reindexed with the merged content.
    expect(lexicalJobMessageIds()).toContain(retained.id);
    // The merged-away row's point is removed via delete_message_lexical.
    const deletedIds = getMemoryDb()!
      .select({ payload: memoryJobs.payload })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "delete_message_lexical"))
      .all()
      .map((r) => metadataMessageSchema.parse(JSON.parse(r.payload)).messageId);
    expect(deletedIds).toContain(mergedAway.id);
    // The retained row is not itself scheduled for deletion.
    expect(deletedIds).not.toContain(retained.id);
  });
});

// Whole-conversation deletes must dispatch the `conversation-deleted` hook
// from the shared `deleteConversation`/`deleteConversationGently` primitive
// (covering every caller, not just the HTTP route). Captured through a
// registered test hook — the same chain a user plugin would subscribe on.
describe("delete paths dispatch the conversation-deleted hook", () => {
  const deletedConversations: string[] = [];

  beforeAll(() => {
    registerPluginHooks("test-conversation-deleted-capture", {
      "conversation-deleted": async (ctx: { conversationId: string }) => {
        deletedConversations.push(ctx.conversationId);
      },
    });
  });

  afterAll(() => {
    unregisterPluginHooks("test-conversation-deleted-capture");
  });

  beforeEach(() => {
    resetMemoryJobs();
    deletedConversations.length = 0;
  });

  test("deleteConversation dispatches conversation-deleted (covers all callers, not just the route)", async () => {
    const conv = createConversation("Hook conversation delete");
    await addMessage(conv.id, "user", "hello");

    deleteConversation(conv.id);

    // The dispatch is fire-and-forget; wait for the chain to land.
    const seen = await waitFor(() =>
      deletedConversations.includes(conv.id) ? true : undefined,
    );
    expect(seen).toBe(true);
  });

  test("deleteConversationGently dispatches conversation-deleted (the retrospective-GC path)", async () => {
    const conv = createConversation("Hook gentle delete");
    await addMessage(conv.id, "user", "hello");

    await deleteConversationGently(conv.id);

    const seen = await waitFor(() =>
      deletedConversations.includes(conv.id) ? true : undefined,
    );
    expect(seen).toBe(true);
  });
});

describe("lexical job enqueueing", () => {
  const MEMORY_PLUGIN_NAME = "default-memory";
  function memoryPluginDir(): string {
    return join(getWorkspacePluginsDir(), MEMORY_PLUGIN_NAME);
  }

  function setMemoryPluginDisabled(disabled: boolean): void {
    const dir = memoryPluginDir();
    if (disabled) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, ".disabled"), "");
    } else {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function setMemoryEnabled(enabled: boolean): void {
    const raw = loadRawConfig();
    const memory = isObjectRecord(raw.memory) ? raw.memory : {};
    saveRawConfig({ ...raw, memory: { ...memory, enabled } });
    invalidateConfigCache();
  }

  function jobCount(type: (typeof memoryJobs.$inferSelect)["type"]): number {
    return getMemoryDb()!
      .select({ id: memoryJobs.id })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, type))
      .all().length;
  }

  // Let any stray fire-and-forget promise settle before asserting.
  const flush = () => new Promise((r) => setTimeout(r, 5));

  beforeEach(() => {
    resetLexicalSingleton(true);
    getMemoryDb()!.delete(memoryJobs).run();
    deleteByConversationCalls.length = 0;
    deleteByMessageIdCalls.length = 0;
    setMemoryEnabled(true);
    setMemoryPluginDisabled(false);
  });

  describe("lexical enqueues with memory enabled", () => {
    test("index, purge, and delete each enqueue a job and never touch Qdrant inline", async () => {
      enqueueLexicalIndexForMessage("msg-1");
      enqueuePurgeConversationLexical("conv-1");
      enqueueDeleteMessageLexical("msg-2");
      await flush();
      expect(jobCount("index_message_lexical")).toBe(1);
      expect(jobCount("purge_conversation_lexical")).toBe(1);
      expect(jobCount("delete_message_lexical")).toBe(1);
      expect(deleteByConversationCalls).toEqual([]);
      expect(deleteByMessageIdCalls).toEqual([]);
    });
  });

  describe("lexical enqueues with memory DISABLED — unchanged", () => {
    test("index, purge, and delete still enqueue jobs (the worker drains lexical types while memory is off)", async () => {
      setMemoryEnabled(false);
      enqueueLexicalIndexForMessage("msg-9");
      enqueuePurgeConversationLexical("conv-9");
      enqueueDeleteMessageLexical("msg-10");
      await flush();
      expect(jobCount("index_message_lexical")).toBe(1);
      expect(jobCount("purge_conversation_lexical")).toBe(1);
      expect(jobCount("delete_message_lexical")).toBe(1);
      expect(deleteByConversationCalls).toEqual([]);
      expect(deleteByMessageIdCalls).toEqual([]);
      // Sanity: config really is disabled for this test.
      expect(getConfig().memory.enabled).toBe(false);
    });

    test("empty ids no-op", async () => {
      setMemoryEnabled(false);
      enqueueLexicalIndexForMessage("");
      enqueuePurgeConversationLexical("");
      enqueueDeleteMessageLexical("");
      await flush();
      expect(jobCount("index_message_lexical")).toBe(0);
      expect(jobCount("purge_conversation_lexical")).toBe(0);
      expect(jobCount("delete_message_lexical")).toBe(0);
    });
  });

  describe("plugin disabled via the .disabled sentinel — unchanged", () => {
    test("index write still enqueues (search indexing is not a plugin feature)", async () => {
      setMemoryPluginDisabled(true);
      enqueueLexicalIndexForMessage("msg-idx");
      await flush();
      expect(jobCount("index_message_lexical")).toBe(1);
    });

    test("cleanup still enqueues purge + delete jobs", async () => {
      setMemoryPluginDisabled(true);
      enqueuePurgeConversationLexical("conv-x");
      enqueueDeleteMessageLexical("msg-x");
      await flush();
      expect(jobCount("purge_conversation_lexical")).toBe(1);
      expect(jobCount("delete_message_lexical")).toBe(1);
      expect(deleteByConversationCalls).toEqual([]);
      expect(deleteByMessageIdCalls).toEqual([]);
    });
  });
});
