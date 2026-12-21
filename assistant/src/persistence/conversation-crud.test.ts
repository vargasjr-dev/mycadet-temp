import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

import { assertNotLiveDb } from "../__tests__/assert-not-live-db.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import {
  markActivationTurnComplete,
  readActivationProgress,
  startActivationTask,
} from "../activation/progress-store.js";
import type { ActivationTaskProgress } from "../api/responses/activation.js";
import type {
  TurnChannelContext,
  TurnInterfaceContext,
} from "../channels/types.js";
import type { MessagingConversationContext } from "../daemon/conversation-messaging.js";
import { persistQueuedMessageBody } from "../daemon/conversation-messaging.js";
import { MessageQueue } from "../daemon/conversation-queue-manager.js";
import {
  MEMORY_RETROSPECTIVE_FORK_SOURCE,
  MEMORY_RETROSPECTIVE_INSTRUCTION_KIND,
} from "../plugins/defaults/memory/memory-retrospective-constants.js";
import { loadRetrospectiveRunMessages } from "../plugins/defaults/memory/memory-retrospective-fork-boundary.js";
import { handleEditIntercept } from "../runtime/routes/inbound-stages/edit-intercept.js";
import {
  getAttachmentById,
  getAttachmentsForMessage,
  linkAttachmentToMessage,
  uploadAttachment,
} from "./attachments-store.js";
import {
  addMessage,
  clearAll,
  countMessagesAfter,
  createConversation,
  deleteConversation,
  deleteConversationGently,
  deleteLastExchange,
  deleteMessageById,
  ensureConversationExists,
  forkConversation,
  forkConversationForRetrospective,
  getAssistantMessageIdsInTurn,
  getConversation,
  getConversationEnabledPlugins,
  getConversationMessageTail,
  getConversationOriginChannel,
  getMessageById,
  getMessages,
  getMessagesAfter,
  getMessagesPaginated,
  getRecentConversationMessages,
  hasMessages,
  isReferentialHistoryOrphaned,
  setConversationEnabledPlugins,
  setConversationOriginChannelIfUnset,
} from "./conversation-crud.js";
import { ensureGroupMigration } from "./conversation-group-migration.js";
import {
  isLastUserMessageToolResult,
  listConversations,
} from "./conversation-queries.js";
import {
  PROVIDER_ERROR_MESSAGE_KIND,
  SYSTEM_CARD_MESSAGE_KIND,
} from "./conversation-types.js";
import {
  getDb,
  getLogsDb,
  getMemoryDb,
  getMemorySqlite,
  getSqlite,
} from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { linkMessage, recordInbound } from "./delivery-crud.js";
import { createGroup } from "./group-crud.js";
import { stringifyMessageContent } from "./message-content.js";
import {
  conversations,
  messages,
  toolInvocations,
} from "./schema/conversations.js";
import { llmRequestLogs } from "./schema/infrastructure.js";
import {
  memoryJobs,
  memoryRetrospectiveState,
  memorySegments,
} from "./schema/memory-core.js";

await initializeDb();

mock.module("./embeddings/qdrant-client.js", () => ({
  getQdrantClient: () => ({
    searchWithFilter: async () => [],
    hybridSearch: async () => [],
    upsertPoints: async () => {},
    deletePoints: async () => {},
  }),
  initQdrantClient: () => {},
  resolveQdrantUrl: () => "http://127.0.0.1:6333",
}));

describe("getConversationEnabledPlugins / setConversationEnabledPlugins", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("defaults to null on a fresh conversation", () => {
    const conv = createConversation("enabled-plugins-default");
    expect(getConversationEnabledPlugins(conv.id)).toBeNull();
    expect(getConversation(conv.id)?.enabledPlugins).toBeNull();
  });

  test("round-trips a plugin list and clears it with null", () => {
    const conv = createConversation("enabled-plugins-roundtrip");

    setConversationEnabledPlugins(conv.id, ["a", "b"]);
    expect(getConversationEnabledPlugins(conv.id)).toEqual(["a", "b"]);
    expect(getConversation(conv.id)?.enabledPlugins).toEqual(["a", "b"]);

    setConversationEnabledPlugins(conv.id, null);
    expect(getConversationEnabledPlugins(conv.id)).toBeNull();
    expect(getConversation(conv.id)?.enabledPlugins).toBeNull();
  });

  test("stores an empty list distinctly from null", () => {
    const conv = createConversation("enabled-plugins-empty");
    setConversationEnabledPlugins(conv.id, []);
    expect(getConversationEnabledPlugins(conv.id)).toEqual([]);
  });
  test("a forked conversation carries the plugin selection", async () => {
    const conv = createConversation("enabled-plugins-fork-source");
    setConversationEnabledPlugins(conv.id, ["x", "y"]);
    await addMessage(conv.id, "user", "hi");

    const forked = forkConversation({ conversationId: conv.id });
    expect(getConversationEnabledPlugins(forked.id)).toEqual(["x", "y"]);
  });
});

// The keyset cursor is a row-value comparison `(created_at, id) < (c, i)`.
// These tests pin the tie-break semantics: rows sharing a millisecond order
// strictly by id, and a lineage through-bound includes the bound message
// itself.
describe("keyset cursor semantics", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  function seedRows(
    conversationId: string,
    rows: Array<{ id: string; createdAt: number; role?: "user" | "assistant" }>,
  ) {
    const db = getDb();
    for (const r of rows) {
      db.run(
        sql`INSERT INTO messages (id, conversation_id, role, content, created_at, finalized)
         VALUES (${r.id}, ${conversationId}, ${r.role ?? "user"}, ${JSON.stringify(r.id)}, ${r.createdAt}, 1)`,
      );
    }
  }

  test("same-millisecond rows read strictly by id, newest first", () => {
    const conv = createConversation("cursor-tie-break");
    const t = 1_700_000_000_000;
    seedRows(conv.id, [
      { id: "a1", createdAt: t },
      { id: "a2", createdAt: t },
      { id: "a3", createdAt: t },
      { id: "a4", createdAt: t },
      { id: "a5", createdAt: t },
      { id: "a6", createdAt: t },
    ]);

    const { messages: rows, hasMore } = getMessagesPaginated(
      conv.id,
      undefined,
    );
    expect(hasMore).toBe(false);
    // The no-limit read returns chronological order; the tie-break sorts
    // same-millisecond rows by id ascending.
    expect(rows.map((m) => m.id)).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
  });

  test("a lineage through-bound includes the bound message itself", async () => {
    const source = createConversation("cursor-lineage-source");
    const t = 1_700_000_000_100;
    seedRows(source.id, [
      { id: "s1", createdAt: t, role: "user" },
      { id: "s2", createdAt: t + 1, role: "assistant" },
      { id: "s3", createdAt: t + 2, role: "user" },
    ]);

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
      throughMessageId: "s2",
    });
    seedRows(fork.id, [{ id: "f1", createdAt: t + 10, role: "user" }]);

    const rows = getMessagesPaginated(fork.id, undefined).messages.map(
      (m) => m.id,
    );
    // The referential fork reads the ancestor's history through the bound —
    // up to and INCLUDING the bound message (s2) — then its own rows.
    expect(rows.filter((id) => id.startsWith("s") || id === "f1")).toEqual([
      "s1",
      "s2",
      "f1",
    ]);
  });
});

await initializeDb();

function ensureConversation(id: string): void {
  const db = getDb();
  const now = Date.now();
  db.insert(conversations)
    .values({
      id,
      title: "test",
      createdAt: now,
      updatedAt: now,
      lastMessageAt: now,
    })
    .onConflictDoNothing()
    .run();
}

describe("addMessage pre-assigned id", () => {
  beforeEach(() => {
    ensureConversation("conv-preassigned-id");
  });

  test("uses the provided id as the persisted row id", async () => {
    const customId = randomUUID();
    const result = await addMessage("conv-preassigned-id", "user", "hello", {
      id: customId,
    });

    expect(result.id).toBe(customId);
    expect(result.deduplicated).toBe(false);

    const msgs = getMessages("conv-preassigned-id");
    const found = msgs.find((m) => m.id === customId);
    expect(found).toBeDefined();
    expect(found?.content).toEqual([{ type: "text", text: "hello" }]);
  });

  test("generates a uuid when no id is provided", async () => {
    const result = await addMessage("conv-preassigned-id", "user", "world");

    expect(result.id).toBeTruthy();
    expect(result.deduplicated).toBe(false);
    // Should be a UUID-like string (36 chars with hyphens)
    expect(result.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});

// Deterministic extraction: keep the LLM out of the indexer path. Everything
// else (including `memory.enabled: true`) is the schema default.
setConfig("memory", { extraction: { useLLM: false } });

await initializeDb();

// Open the memory connection before any test mutates state so the jobs table
// is reachable through the same path the enqueue helpers use.
getMemoryDb();

const CONVERSATION_ID = "conv-skip-indexing";

const LONG_TEXT =
  "You are running memory consolidation. Read the buffer, route each entry " +
  "into the matching concept page, rewrite the recent file, and trim the " +
  "buffer down to entries that arrived after the cutoff. Alice prefers " +
  "VS Code over Vim for large projects and ships at the end of the day.";

function resetTables(): void {
  const db = getDb();
  // memory_segments and memory_jobs live on the memory connection.
  getMemoryDb()!.run("DELETE FROM memory_segments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
  getMemoryDb()!.run("DELETE FROM memory_jobs");

  const now = Date.now();
  db.insert(conversations)
    .values({
      id: CONVERSATION_ID,
      title: null,
      createdAt: now,
      updatedAt: now,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
      contextSummary: null,
      contextCompactedMessageCount: 0,
      contextCompactedAt: null,
    })
    .run();
}

function messageRow(messageId: string) {
  return getDb()
    .select()
    .from(messages)
    .where(eq(messages.id, messageId))
    .get();
}

function segmentCountFor(messageId: string): number {
  return getMemoryDb()!
    .select()
    .from(memorySegments)
    .where(eq(memorySegments.messageId, messageId))
    .all().length;
}

/** Memory-jobs of `type` whose payload references `messageId` (embed_segment
 *  payloads carry segment metadata, so those are matched by conversation-wide
 *  count instead — callers reset the table between saves). */
function jobCount(type: (typeof memoryJobs.$inferSelect)["type"]): number {
  return getMemoryDb()!
    .select()
    .from(memoryJobs)
    .where(eq(memoryJobs.type, type))
    .all().length;
}

function blocks(text: string): string {
  return JSON.stringify([{ type: "text", text }]);
}

beforeEach(() => {
  resetTables();
});

describe("addMessage skipIndexing contract", () => {
  test("skipIndexing: true persists the row but produces zero segments and zero tickets", async () => {
    const saved = await addMessage(CONVERSATION_ID, "user", blocks(LONG_TEXT), {
      skipIndexing: true,
    });

    // The row exists — the message is part of the transcript.
    expect(messageRow(saved.id)).toBeDefined();

    // No indexing artifacts of any kind.
    expect(segmentCountFor(saved.id)).toBe(0);
    expect(jobCount("embed_segment")).toBe(0);
    expect(jobCount("index_message_lexical")).toBe(0);
  });

  test("default save indexes: segments, embed tickets, and a lexical ticket", async () => {
    const saved = await addMessage(CONVERSATION_ID, "user", blocks(LONG_TEXT));

    expect(messageRow(saved.id)).toBeDefined();
    expect(segmentCountFor(saved.id)).toBeGreaterThan(0);
    expect(jobCount("embed_segment")).toBeGreaterThan(0);

    const lexicalPayloads = getMemoryDb()!
      .select({ payload: memoryJobs.payload })
      .from(memoryJobs)
      .where(eq(memoryJobs.type, "index_message_lexical"))
      .all()
      .map((row) =>
        z
          .looseObject({ messageId: z.string().optional() })
          .parse(JSON.parse(row.payload)),
      );
    expect(lexicalPayloads).toEqual([{ messageId: saved.id }]);
  });

  test("a default-path save after a skipped save still indexes (per-message flag)", async () => {
    const skipped = await addMessage(
      CONVERSATION_ID,
      "user",
      blocks(LONG_TEXT),
      { skipIndexing: true },
    );
    const reply = await addMessage(
      CONVERSATION_ID,
      "assistant",
      blocks(LONG_TEXT),
    );

    expect(segmentCountFor(skipped.id)).toBe(0);
    expect(segmentCountFor(reply.id)).toBeGreaterThan(0);
    expect(jobCount("index_message_lexical")).toBe(1);
  });
});

// clearAll() must drop the memory feature's bulk per-message index (the whole
// lexical Qdrant collection) — a "delete all" leaves no conversation ids to key
// per-conversation purges on, so the points would otherwise survive a
// "permanently delete everything" action. clearAll calls
// `clearMessagesLexicalIndex` directly and AWAITS it. This asserts both.

// Replace `clearMessagesLexicalIndex` while keeping the rest of the module
// REAL. `mock.module` is process-global and not undone by `mock.restore()`, so
// a partial mock that drops the other exports would leak into any later test
// file in the same process that imports them (e.g. the handler tests importing
// `indexMessageLexicalJob`). Spread the real module so only this one export is
// replaced. Importing the real module here is safe: its deps
// (`@qdrant/js-client-rest`, `uuid`, the local TF-IDF encoder) resolve in the
// worktree.
//
// The mock yields to the timer queue before completing so the await assertion
// below is meaningful: if clearAll fired the drop without awaiting it,
// `clearCalls` would still be 0 when clearAll resolves.
const actualLexical = await import("./job-handlers/message-lexical.js");
let clearCalls = 0;

await initializeDb();

describe("clearAll bulk lexical index cleanup", () => {
  beforeEach(() => {
    clearCalls = 0;
  });

  test("clearAll clears the lexical index and AWAITS the drop before returning", async () => {
    // The drop must complete before clearAll resolves — otherwise a write right
    // after clear-all could land in a collection that is about to be dropped.
    await clearAll();
    expect(clearCalls).toBe(1);
  });
});

mock.module("./job-handlers/message-lexical.js", () => ({
  ...actualLexical,
  clearMessagesLexicalIndex: async () => {
    await new Promise((r) => setTimeout(r, 10));
    clearCalls += 1;
  },
}));

/**
 * Verifies that `persistQueuedMessageBody` stamps the client-reported OS
 * surface into `metadata.client.os` on persisted user messages.
 *
 * Browser, mobile, and desktop apps all run the same web renderer and report
 * `userMessageInterface: "web"` (the transport surface, which host-proxy
 * capability gating keys off), so `client.os` is the only per-platform
 * attribution available to turn telemetry (`turn-events-store` forwards
 * `$.client` onto `TurnTelemetryEvent.client`). Without the stamp, desktop
 * and mobile usage are indistinguishable from browser usage downstream.
 *
 * Mirrors the mock harness of `../daemon/conversation-messaging.test.ts` and exercises
 * `persistQueuedMessageBody` directly with a captured `addMessage`.
 */

beforeAll(async () => {
  await initializeDb();
});

// Real rows persist across tests in a file — give every test its own
// conversation so "the last persisted row" is unambiguous.
let convSeq = 0;
let conversationId: string;

function createWebTurnContext(
  clientOs: string | undefined,
): MessagingConversationContext {
  const channel: TurnChannelContext = {
    userMessageChannel: "cadet",
    assistantMessageChannel: "cadet",
  };
  const iface: TurnInterfaceContext = {
    userMessageInterface: "web",
    assistantMessageInterface: "web",
  };
  const queueStub = new MessageQueue();
  queueStub.push = () => true;
  let processing = false;
  let owner = 0;
  return {
    conversationId,
    messages: [],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    acquireProcessingFenced: async () => {
      if (processing) {
        return null;
      }
      processing = true;
      owner += 1;
      return owner;
    },
    releaseProcessing: (claim: number) => {
      if (claim !== owner) {
        return false;
      }
      processing = false;
      return true;
    },
    abortController: null,
    queue: queueStub,
    clientOs,
    getTurnChannelContext: () => channel,
    getTurnInterfaceContext: () => iface,
  };
}

function lastUserMetadata(): Record<string, unknown> {
  const rows = getMessages(conversationId);
  expect(rows.length).toBeGreaterThan(0);
  const metadata = rows.at(-1)!.metadata;
  expect(metadata).not.toBeNull();
  return jsonObjectSchema.parse(JSON.parse(metadata!));
}

describe("client OS surface metadata persistence", () => {
  beforeEach(() => {
    conversationId = `conv-client-os-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test.each(["macos", "windows", "linux", "ios", "android", "web"])(
    "stamps client.os = %s from the conversation's clientOs",
    async (os) => {
      const ctx = createWebTurnContext(os);
      await persistQueuedMessageBody(ctx, {
        content: "hello",
        requestId: `req-${os}`,
      });

      expect(lastUserMetadata().client).toEqual({ os });
      // The transport surface is unchanged — client.os must not leak into it.
      expect(lastUserMetadata().userMessageInterface).toBe("web");
    },
  );

  test("omits the client bag when no clientOs is reported", async () => {
    const ctx = createWebTurnContext(undefined);
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-none",
    });

    expect(lastUserMetadata().client).toBeUndefined();
  });

  test("omits the client bag for values outside the ClientOs vocabulary", async () => {
    const ctx = createWebTurnContext("plan9");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-invalid",
    });

    expect(lastUserMetadata().client).toBeUndefined();
  });

  test("caller-supplied client metadata wins over the stamp", async () => {
    const ctx = createWebTurnContext("macos");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-caller",
      metadata: { client: { os: "ios", interface_version: "1.2.3" } },
    });

    expect(lastUserMetadata().client).toEqual({
      os: "ios",
      interface_version: "1.2.3",
    });
  });

  test("transport os fills in when the caller bag omits it", async () => {
    const ctx = createWebTurnContext("ios");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-merge",
      metadata: { client: { browser_family: "safari" } },
    });

    expect(lastUserMetadata().client).toEqual({
      os: "ios",
      browser_family: "safari",
    });
  });
});

/** Request OS evidence stays distinct from inherited conversation metadata. */
describe("client OS per-row evidence marker", () => {
  beforeEach(() => {
    conversationId = `conv-client-os-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test("marks an OS this row's own transport reported", async () => {
    const ctx = createWebTurnContext("macos");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-transport-os",
      requestClientOs: "macos",
    });

    expect(lastUserMetadata().client).toEqual({ os: "macos" });
    expect(lastUserMetadata().clientOsFromRequest).toBe(true);
  });

  test("persists a Windows app turn's reported OS", async () => {
    const ctx = createWebTurnContext("windows");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-transport-os-windows",
      requestClientOs: "windows",
    });

    expect(lastUserMetadata().client).toEqual({ os: "windows" });
    expect(lastUserMetadata().clientOsFromRequest).toBe(true);
  });

  test("persists a Linux app turn's reported OS", async () => {
    const ctx = createWebTurnContext("linux");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-transport-os-linux",
      requestClientOs: "linux",
    });

    expect(lastUserMetadata().client).toEqual({ os: "linux" });
    expect(lastUserMetadata().clientOsFromRequest).toBe(true);
  });

  // Mirrors the Mac-originated case above: a plain browser tab reports
  // `client.os: "web"`, while the Electron desktop renderer resolves its own
  // host OS first and persists `macos`/`windows`/`linux` instead.
  test("marks an OS this row's own transport reported (web)", async () => {
    const ctx = createWebTurnContext("web");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-transport-os-web",
      requestClientOs: "web",
    });

    expect(lastUserMetadata().client).toEqual({ os: "web" });
    expect(lastUserMetadata().clientOsFromRequest).toBe(true);
  });

  test("marks an OS this row's own request headers reported", async () => {
    const ctx = createWebTurnContext(undefined);
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-header-os",
      metadata: { client: { os: "macos", interface_version: "0.8.2" } },
    });

    expect(lastUserMetadata().clientOsFromRequest).toBe(true);
  });

  // The bug shape: a button tapped on the phone reaches a conversation whose
  // last desktop send left `clientOs: "macos"` behind. The row still carries
  // the inherited OS for telemetry, but nothing says this turn came from the
  // Mac, so the reply push must survive.
  test("leaves an inherited OS unmarked", async () => {
    const ctx = createWebTurnContext("macos");
    await persistQueuedMessageBody(ctx, {
      content: "[User action on card surface: submit]",
      requestId: "req-inherited-os",
    });

    expect(lastUserMetadata().client).toEqual({ os: "macos" });
    expect(lastUserMetadata().clientOsFromRequest).toBeUndefined();
  });

  // The marker vouches for the `client.os` that actually landed, not for
  // whatever the row reported: a reported OS the stamp disagrees with is no
  // evidence at all.
  test("leaves the marker off when the reported OS is not the stamped one", async () => {
    const ctx = createWebTurnContext("macos");
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-mismatched-os",
      requestClientOs: "ios",
    });

    expect(lastUserMetadata().client).toEqual({ os: "macos" });
    expect(lastUserMetadata().clientOsFromRequest).toBeUndefined();
  });

  // The marker is derived from what this persist can see, so a bag value
  // riding in from a caller must not survive the metadata spread and assert an
  // origin the row never reported.
  test("drops a caller-supplied marker from the metadata bag", async () => {
    const ctx = createWebTurnContext("macos");
    await persistQueuedMessageBody(ctx, {
      content: "[User action on card surface: submit]",
      requestId: "req-spoofed-marker",
      metadata: { clientOsFromRequest: true },
    });

    expect(lastUserMetadata().clientOsFromRequest).toBeUndefined();
  });

  test("leaves the marker off for a reported OS outside the vocabulary", async () => {
    const ctx = createWebTurnContext(undefined);
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-unknown-os",
      requestClientOs: "windows",
    });

    expect(lastUserMetadata().client).toBeUndefined();
    expect(lastUserMetadata().clientOsFromRequest).toBeUndefined();
  });
});

await initializeDb();

/** The UUID version nibble is the first hex digit of the third dash group. */
function uuidVersion(id: string): string {
  return id.split("-")[2]?.[0] ?? "";
}

describe("conversation & message ids use UUIDv7", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  });

  test("server-generated conversation ids are v7 and monotonic", () => {
    const ids = Array.from(
      { length: 5 },
      (_, i) => createConversation({ title: `c${i}` }).id,
    );

    for (const id of ids) {
      expect(uuidVersion(id)).toBe("7");
    }
    // Time-ordered: ids sort in creation order (this is the append property).
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("server-generated message ids are v7", async () => {
    const conv = createConversation({ title: "messages" });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const m = await addMessage(conv.id, "assistant", `m${i}`, {
        skipIndexing: true,
      });
      ids.push(m.id);
    }

    for (const id of ids) {
      expect(uuidVersion(id)).toBe("7");
    }
    expect([...ids].sort()).toEqual(ids);
  });

  test("an explicitly supplied message id is still adopted verbatim", async () => {
    const conv = createConversation({ title: "adopt" });
    const requestId = "11111111-2222-4333-8444-555555555555"; // a v4-shaped id
    const m = await addMessage(conv.id, "user", "hi", {
      id: requestId,
      skipIndexing: true,
    });
    expect(m.id).toBe(requestId);
  });
});

/**
 * The activation checklist records which task was launched into which
 * conversation in a workspace file no database cascade reaches. A delete that
 * skipped it would leave the task's row stuck on Working, pointing at a
 * conversation the user can no longer open and offering no way to launch the
 * task again.
 *
 * The cleanup hangs off the shared delete primitives rather than the route, so
 * every caller (route, retrospective GC, cleanup jobs) cleans up, and it is
 * best-effort like the rest of the post-transaction cleanup: these tests wait
 * for it rather than awaiting it.
 */

// Keep the rest of the module real; only the Qdrant collection drop is
// replaced, so `clearAll` does not reach for a lexical index that is not
// running here.

await initializeDb();

function taskRecord(taskId: string): ActivationTaskProgress | undefined {
  return readActivationProgress().tasks[taskId];
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for the activation checklist to settle");
}

/** A conversation with a `started` checklist task pointing at it. */
async function seedStartedTask(taskId: string): Promise<string> {
  const conversation = createConversation(`activation-${taskId}`);
  await startActivationTask({ taskId, conversationId: conversation.id });
  expect(taskRecord(taskId)).toMatchObject({
    status: "started",
    conversationId: conversation.id,
  });
  return conversation.id;
}

/** A conversation whose checklist task already finished in it. */
async function seedDoneTask(taskId: string): Promise<string> {
  const conversationId = await seedStartedTask(taskId);
  await markActivationTurnComplete({
    conversationId,
    toolCallCount: 2,
    endedAwaitingUser: false,
    artifacts: [],
  });
  expect(taskRecord(taskId)).toMatchObject({ status: "done", stepCount: 2 });
  return conversationId;
}

describe("deleteConversation releases the checklist task", () => {
  test("a started task returns to Todo and can be launched again", async () => {
    const taskId = "delete-started";
    const conversationId = await seedStartedTask(taskId);
    const other = await seedStartedTask("delete-started-other");

    deleteConversation(conversationId);
    await waitFor(() => taskRecord(taskId) === undefined);

    // Scoped to the conversation being deleted.
    expect(taskRecord("delete-started-other")).toMatchObject({
      status: "started",
      conversationId: other,
    });

    // Todo again, so the row is launchable.
    const relaunched = createConversation("activation-relaunch");
    await startActivationTask({ taskId, conversationId: relaunched.id });
    expect(taskRecord(taskId)).toMatchObject({
      status: "started",
      conversationId: relaunched.id,
    });
  });

  test("a finished task keeps its history and loses only the dead link", async () => {
    const taskId = "delete-done";
    const conversationId = await seedDoneTask(taskId);

    deleteConversation(conversationId);
    await waitFor(() => taskRecord(taskId)?.conversationId === "");

    expect(taskRecord(taskId)).toMatchObject({
      status: "done",
      stepCount: 2,
      conversationId: "",
    });
  });
});

describe("deleteConversationGently releases the checklist task", () => {
  test("the off-loop path clears the same state as the synchronous one", async () => {
    const taskId = "delete-gently";
    const conversationId = await seedStartedTask(taskId);

    await deleteConversationGently(conversationId);
    await waitFor(() => taskRecord(taskId) === undefined);
  });
});

describe("clearAll releases every checklist task", () => {
  test("started tasks go, finished ones keep their history", async () => {
    await seedStartedTask("clear-all-started");
    await seedDoneTask("clear-all-done");

    await clearAll();
    await waitFor(
      () => readActivationProgress().tasks["clear-all-started"] === undefined,
    );

    expect(taskRecord("clear-all-done")).toMatchObject({
      status: "done",
      stepCount: 2,
      conversationId: "",
    });
  });
});

/**
 * Conversation provenance is stated at creation.
 *
 * `createConversation` accepts the origin so the row is attributed from the
 * moment it exists, rather than being patched afterward by
 * `setConversationOriginChannelIfUnset` on the first inbound message. See
 * JARVIS-1466 for why the post-hoc path leaves the column in a third
 * "not yet attributed" state that different readers resolve in opposite
 * directions.
 *
 * The omitted-origin case is pinned deliberately: while call sites are being
 * migrated, omitting the argument has to behave exactly as it did before the
 * parameter existed, or migrating them stops being safe to do piecemeal.
 */

await initializeDb();

describe("stating the origin at creation (folded scope)", () => {
  /** The raw column, not the parsed accessor, so NULL stays distinguishable. */
  function rawOriginChannel(id: string): string | null {
    const row = z
      .looseObject({ origin_channel: z.union([z.null(), z.string()]) })
      .optional()
      .parse(
        getDb()
          .all(`SELECT origin_channel FROM conversations WHERE id = '${id}'`)
          .at(0),
      );
    return row?.origin_channel ?? null;
  }

  beforeEach(() => {
    getDb().delete(conversations).run();
  });

  describe("stating the origin at creation", () => {
    test("stamps a native conversation", () => {
      const conv = createConversation({ title: "in-app", origin: "cadet" });

      expect(rawOriginChannel(conv.id)).toBe("cadet");
    });

    test("stamps an external channel", () => {
      const conv = createConversation({ title: "from-slack", origin: "slack" });

      expect(rawOriginChannel(conv.id)).toBe("slack");
    });

    test("a stamped row is attributed before any message arrives", () => {
      // The point of the change: the row is already correct, so nothing has to
      // run afterward to make it so.
      const conv = createConversation({ title: "from-slack", origin: "slack" });

      expect(getConversationOriginChannel(conv.id)).toBe("slack");
    });
  });

  describe("inheriting the origin from a parent", () => {
    test("a fork lands on its parent's channel", () => {
      const parent = createConversation({
        title: "parent",
        origin: "telegram",
      });

      const fork = createConversation({
        title: "fork",
        origin: { inheritFrom: parent.id },
      });

      expect(rawOriginChannel(fork.id)).toBe("telegram");
    });

    test("inheriting from a native parent stays native", () => {
      const parent = createConversation({ title: "parent", origin: "cadet" });

      const fork = createConversation({
        title: "fork",
        origin: { inheritFrom: parent.id },
      });

      expect(rawOriginChannel(fork.id)).toBe("cadet");
    });

    test("a parent whose own origin is unset yields an unset origin", () => {
      // Faithful inheritance, not an error. Most rows sit unattributed until a
      // message claims them or startup sweeps them, so treating this as a
      // failure would break the majority of forks and subagent spawns.
      const parent = createConversation({ title: "unattributed-parent" });

      const fork = createConversation({
        title: "fork",
        origin: { inheritFrom: parent.id },
      });

      expect(rawOriginChannel(fork.id)).toBeNull();
    });

    test("a parent that does not exist fails the insert rather than defaulting", () => {
      // Defaulting here would be a trust grant, not a cosmetic guess:
      // `recoverRestingTrustContext` recovers INTERNAL_GUARDIAN_TRUST_CONTEXT
      // for the native channel, so a fork of a remote conversation whose parent
      // we failed to read would come back as the guardian's own on every later
      // wake and boot-resume.
      expect(() =>
        createConversation({
          title: "orphan",
          origin: { inheritFrom: "no-such-conversation" },
        }),
      ).toThrow(/Cannot inherit conversation origin/);
    });

    test("a remote parent's fork does not become native", () => {
      // The property that matters for trust, stated directly.
      const parent = createConversation({ title: "parent", origin: "slack" });

      const fork = createConversation({
        title: "fork",
        origin: { inheritFrom: parent.id },
      });

      expect(rawOriginChannel(fork.id)).not.toBe("cadet");
      expect(rawOriginChannel(fork.id)).toBe("slack");
    });
  });

  describe("callers that have not been migrated yet", () => {
    test("omitting the origin leaves the column unset", () => {
      const conv = createConversation({ title: "unmigrated" });

      expect(rawOriginChannel(conv.id)).toBeNull();
    });

    test("attribution still claims an unstamped row", () => {
      const conv = createConversation({ title: "unmigrated" });

      setConversationOriginChannelIfUnset(conv.id, "slack");

      expect(rawOriginChannel(conv.id)).toBe("slack");
    });

    test("attribution does not overwrite an origin stated at creation", () => {
      // The `isNull` guard is what makes stamping and attribution able to
      // coexist during the migration: a row that already knows its origin is
      // never re-claimed by a later message.
      const conv = createConversation({ title: "from-slack", origin: "slack" });

      setConversationOriginChannelIfUnset(conv.id, "telegram");

      expect(rawOriginChannel(conv.id)).toBe("slack");
    });
  });
});

/**
 * End-to-end guards over referential forking. A retrospective fork copies no
 * rows and reads its inherited window back through `fork_parent_message_id`.
 *
 * The load-bearing claim is equivalence. A referential fork must present the
 * same message list the source presents (through the fork point), because the
 * retrospective agent reads the fork natively and every downstream consumer
 * (accounting, dedup, the fork-boundary scan) reads it through the same
 * helpers.
 */

await initializeDb();

function resetTablesConversationForkReferential(): void {
  const db = getDb();
  getMemoryDb()!.delete(memoryRetrospectiveState).run();
  getMemoryDb()!.delete(memoryJobs).run();
  getLogsDb()!.delete(llmRequestLogs).run();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM conversation_compaction_events");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

async function seedSource(title: string): Promise<{ id: string }> {
  const source = createConversation(title);
  await addMessage(source.id, "user", "draft a launch plan", {
    skipIndexing: true,
  });
  await addMessage(source.id, "assistant", "here is a first pass", {
    skipIndexing: true,
  });
  await addMessage(source.id, "user", "tweak the timeline", {
    skipIndexing: true,
  });
  await addMessage(source.id, "assistant", "updated", { skipIndexing: true });
  return source;
}

/** Ids of every conversation currently in the database. */
function conversationIds(): string[] {
  return getDb()
    .select({ id: conversations.id })
    .from(conversations)
    .all()
    .map((row) => row.id);
}

/** Rows physically stored on a conversation, ignoring anything inherited. */
function ownedRowCount(conversationId: string): number {
  return getDb()
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .all().length;
}

/** Flatten each row's content blocks down to their text, for readable asserts. */
function textOf(rows: Array<{ content: unknown }>): string[] {
  return rows.map((row) => {
    if (typeof row.content === "string") {
      return row.content;
    }
    const blocks = Array.isArray(row.content) ? row.content : [];
    return blocks
      .map((block: unknown) =>
        typeof block === "object" && block !== null && "text" in block
          ? String(z.looseObject({ text: z.unknown() }).parse(block).text)
          : "",
      )
      .join("");
  });
}

describe("referential forking", () => {
  beforeEach(() => {
    resetTablesConversationForkReferential();
  });

  test("copies no message rows and stamps the strategy", async () => {
    const source = await seedSource("Launch");

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    expect(ownedRowCount(fork.id)).toBe(0);
    expect(fork.forkStrategy).toBe("reference");
    expect(fork.forkParentConversationId).toBe(source.id);
    expect(fork.forkParentMessageId).not.toBeNull();
  });

  test("reads the source's history through the fork pointer", async () => {
    const source = await seedSource("Launch");

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    expect(textOf(getMessages(fork.id))).toEqual([
      "draft a launch plan",
      "here is a first pass",
      "tweak the timeline",
      "updated",
    ]);
    expect(hasMessages(fork.id)).toBe(true);
  });

  test("presents the same messages as the source through the fork point", async () => {
    const source = await seedSource("Launch");

    const referenced = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    expect(textOf(getMessages(referenced.id))).toEqual(
      textOf(getMessages(source.id)),
    );
    expect(countMessagesAfter(referenced.id, null)).toBe(
      countMessagesAfter(source.id, null),
    );
  });

  test("rows written on the fork interleave after the inherited ones", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    await addMessage(fork.id, "user", "review this conversation", {
      skipIndexing: true,
    });

    expect(textOf(getMessages(fork.id)).at(-1)).toBe(
      "review this conversation",
    );
    expect(ownedRowCount(fork.id)).toBe(1);
  });

  test("messages written on the source after the fork point are excluded", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    await addMessage(source.id, "user", "written after the fork", {
      skipIndexing: true,
    });

    const forkText = textOf(getMessages(fork.id));
    expect(forkText).not.toContain("written after the fork");
    expect(textOf(getMessages(source.id))).toContain("written after the fork");
  });

  test("a cutoff bounds the inherited window", async () => {
    const source = await seedSource("Launch");
    const sourceRows = getMessages(source.id);

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
      throughMessageId: sourceRows[1]!.id,
    });

    expect(textOf(getMessages(fork.id))).toEqual([
      "draft a launch plan",
      "here is a first pass",
    ]);
  });

  test("getMessagesAfter and countMessagesAfter cross the lineage boundary", async () => {
    const source = await seedSource("Launch");
    const sourceRows = getMessages(source.id);
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });
    await addMessage(fork.id, "user", "own row", { skipIndexing: true });

    // The cursor sits on an ancestor row while the rows it must return span
    // both the ancestor's tail and the fork's own writes.
    const after = getMessagesAfter(fork.id, sourceRows[1]!.id);

    expect(textOf(after)).toEqual(["tweak the timeline", "updated", "own row"]);
    expect(countMessagesAfter(fork.id, sourceRows[1]!.id)).toBe(3);
  });

  test("pagination returns the inherited rows in whole turns", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    const unlimited = getMessagesPaginated(fork.id, undefined);
    expect(textOf(unlimited.messages)).toHaveLength(4);

    // The limit counts display turns now: the inherited window is two
    // u→a turns, so a limit of 2 returns the whole window.
    const page = getMessagesPaginated(fork.id, 2);
    expect(page.messages).toHaveLength(4);
    expect(page.hasMore).toBe(false);
    expect(textOf(page.messages)).toContain("updated");

    // One turn is the inherited tail plus nothing more.
    const one = getMessagesPaginated(fork.id, 1);
    expect(textOf(one.messages)).toEqual(["tweak the timeline", "updated"]);
    expect(one.hasMore).toBe(true);
  });

  test("deleting the source orphans the fork instead of blocking or cascading", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });
    await addMessage(fork.id, "user", "own row", { skipIndexing: true });

    deleteConversation(source.id);

    // The delete touches only what it names: the fork survives, keeps the rows
    // it owns, and the lineage read truncates at the missing parent instead of
    // throwing.
    expect(conversationIds()).toContain(fork.id);
    expect(textOf(getMessages(fork.id))).toEqual(["own row"]);
    expect(hasMessages(fork.id)).toBe(true);
    expect(countMessagesAfter(fork.id, null)).toBe(1);
  });

  test("the gentle delete path orphans the same way", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    // `deleteConversationGently` is a separate implementation of the same
    // operation and is what the plugin facade exposes, so it must not diverge.
    await deleteConversationGently(source.id);

    expect(conversationIds()).toContain(fork.id);
    expect(getMessages(fork.id)).toHaveLength(0);
  });

  test("an orphaned fork reports the loss so clients can explain it", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    expect(isReferentialHistoryOrphaned(fork)).toBe(false);
    deleteConversation(source.id);

    const orphan = getDb()
      .select()
      .from(conversations)
      .where(eq(conversations.id, fork.id))
      .get()!;
    expect(isReferentialHistoryOrphaned(orphan)).toBe(true);
  });

  test("a copied user fork whose source is deleted is not reported as orphaned", async () => {
    const source = await seedSource("Launch");
    const cloned = forkConversation({
      conversationId: source.id,
    });

    deleteConversation(source.id);

    // It holds its own copy, so a missing parent costs it nothing and there is
    // nothing to tell the user about.
    expect(isReferentialHistoryOrphaned(cloned)).toBe(false);
    expect(textOf(getMessages(cloned.id))).toHaveLength(4);
  });

  test("deleting a fork leaves its source alone", async () => {
    const source = await seedSource("Launch");
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    deleteConversation(fork.id);

    expect(conversationIds()).toContain(source.id);
    expect(textOf(getMessages(source.id))).toHaveLength(4);
  });

  test("loadRetrospectiveRunMessages attributes only owned rows on a reference fork", async () => {
    const source = await seedSource("Launch");
    const tip = getMessages(source.id).at(-1)!;
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
      throughMessageId: tip.id,
      conversationType: "background",
      source: MEMORY_RETROSPECTIVE_FORK_SOURCE,
    });

    const instruction = await addMessage(
      fork.id,
      "user",
      "review this conversation",
      {
        metadata: {
          kind: MEMORY_RETROSPECTIVE_INSTRUCTION_KIND,
          hidden: true,
        },
        skipIndexing: true,
      },
    );
    const remember = await addMessage(
      fork.id,
      "assistant",
      "remembered a fact",
      {
        skipIndexing: true,
      },
    );

    const runRows = await loadRetrospectiveRunMessages(
      fork.id,
      MEMORY_RETROSPECTIVE_FORK_SOURCE,
    );
    expect(runRows?.map((m) => m.id)).toEqual([instruction.id, remember.id]);
    expect(runRows?.every((m) => m.conversationId === fork.id)).toBe(true);
  });

  test("loadRetrospectiveRunMessages returns an empty owned tail on a reference fork with no run rows", async () => {
    const source = await seedSource("Launch");
    const tip = getMessages(source.id).at(-1)!;
    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
      throughMessageId: tip.id,
      conversationType: "background",
      source: MEMORY_RETROSPECTIVE_FORK_SOURCE,
    });

    // Lineage still presents the source prefix (those rows keep the source
    // conversationId). Empty owned set is determined output, not
    // indeterminate, and does not need a conversation-row strategy lookup.
    expect(getMessages(fork.id).length).toBeGreaterThan(0);
    const runRows = await loadRetrospectiveRunMessages(
      fork.id,
      MEMORY_RETROSPECTIVE_FORK_SOURCE,
    );
    expect(runRows).toEqual([]);
  });
});

describe("referential forking with unfinalized rows", () => {
  beforeEach(() => {
    resetTablesConversationForkReferential();
  });

  test("ancestor rows are hidden while unfinalized and appear once finalized", async () => {
    const source = await seedSource("Launch");
    const midRow = getMessages(source.id)[1]!;
    getDb()
      .update(messages)
      .set({ finalized: 0 })
      .where(eq(messages.id, midRow.id))
      .run();

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    // The fork's lineage read excludes the ancestor's in-flight row; the
    // source's own read keeps it.
    expect(textOf(getMessages(fork.id))).toEqual([
      "draft a launch plan",
      "tweak the timeline",
      "updated",
    ]);
    expect(getMessages(source.id)).toHaveLength(4);

    getDb()
      .update(messages)
      .set({ finalized: 1 })
      .where(eq(messages.id, midRow.id))
      .run();

    // Once the row finalizes it enters the inherited window on its own.
    expect(textOf(getMessages(fork.id))).toEqual([
      "draft a launch plan",
      "here is a first pass",
      "tweak the timeline",
      "updated",
    ]);
  });

  test("an unfinalized tail is not the fork anchor", async () => {
    const source = await seedSource("Launch");
    const tail = getMessages(source.id).at(-1)!;
    getDb()
      .update(messages)
      .set({ finalized: 0 })
      .where(eq(messages.id, tail.id))
      .run();

    const fork = await forkConversationForRetrospective({
      conversationId: source.id,
    });

    expect(fork.forkParentMessageId).not.toBe(tail.id);
    expect(textOf(getMessages(fork.id))).toEqual([
      "draft a launch plan",
      "here is a first pass",
      "tweak the timeline",
    ]);
  });
});

await initializeDb();

describe("ensureConversationExists", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  });

  test("adopts the given id so a first message persists without an FK error", async () => {
    // Regression (JARVIS-1259): the live-voice first turn of a new chat adopts
    // an unpersisted client conversation id. Persisting the user message before
    // the row exists tripped `FOREIGN KEY constraint failed`.
    const conversationId = "brand-new-live-voice-conversation";

    // Reports that it inserted the row so callers can emit a one-time
    // conversations-list invalidation.
    expect(ensureConversationExists(conversationId, "cadet")).toBe(true);

    const row = getConversation(conversationId);
    expect(row?.id).toBe(conversationId);

    // The FK target now exists, so the user-message insert succeeds.
    const message = await addMessage(
      conversationId,
      "user",
      "hello from voice",
      {
        skipIndexing: true,
      },
    );
    expect(message.conversationId).toBe(conversationId);
  });

  test("is idempotent and never clobbers an existing conversation", () => {
    const created = createConversation({ title: "already here" });

    // Two extra ensures must be no-ops — return false (did not create), no
    // throw, no title/row change.
    expect(ensureConversationExists(created.id, "cadet")).toBe(false);
    expect(ensureConversationExists(created.id, "cadet")).toBe(false);

    const row = getConversation(created.id);
    expect(row?.id).toBe(created.id);
    expect(row?.title).toBe("already here");
  });

  test("rejects an unsafe adopted id instead of writing outside the conversations dir", () => {
    // The id becomes a path component of the on-disk conversation dir, so a
    // traversal value from an untrusted live-voice start frame must be refused
    // before createConversation() touches disk.
    for (const unsafe of ["../../tmp/x", "a/b", "..", "with space", ""]) {
      expect(() => ensureConversationExists(unsafe, "cadet")).toThrow(
        /unsafe conversation id/,
      );
      expect(getConversation(unsafe)).toBeNull();
    }

    // A plain uuid-shaped id is still accepted.
    expect(
      ensureConversationExists("0f9c1e2a-3b4d-5e6f-7a8b-9c0d1e2f3a4b", "cadet"),
    ).toBe(true);
  });
});

await initializeDb();
ensureGroupMigration();

/**
 * Custom-group arm of standard-listing visibility: a row filed into a
 * user-created group renders in the standard (Recents) listing regardless of
 * conversation type, so custom groups survive a cold sidebar load. System
 * groups keep the type-based exclusions, and private/subagent rows stay
 * hidden unconditionally.
 */
describe("custom-group standard-listing visibility", () => {
  let groupId: string;

  beforeEach(() => {
    const raw = getSqlite();
    raw.run("DELETE FROM conversations");
    raw.run("DELETE FROM conversation_groups WHERE is_system_group = 0");
    groupId = createGroup("Briefs").id;
  });

  function listedIds(): string[] {
    return listConversations({ conversationType: "standard" }).map((c) => c.id);
  }

  test("scheduled conversation in a custom group is listed", () => {
    createConversation({
      id: "conv-sched-custom",
      conversationType: "scheduled",
      source: "schedule",
      groupId,
    });

    expect(listedIds()).toContain("conv-sched-custom");
  });

  test("background conversation in a custom group is listed", () => {
    createConversation({
      id: "conv-bg-custom",
      conversationType: "background",
      source: "task",
      groupId,
    });

    expect(listedIds()).toContain("conv-bg-custom");
  });

  test("scheduled conversation in system:scheduled stays excluded", () => {
    createConversation({
      id: "conv-sched-system",
      conversationType: "scheduled",
      source: "schedule",
      groupId: "system:scheduled",
    });

    expect(listedIds()).not.toContain("conv-sched-system");
  });

  test("subagent conversation stays hidden even in a custom group", () => {
    createConversation({
      id: "conv-subagent-custom",
      conversationType: "background",
      source: "subagent",
      groupId,
    });

    expect(listedIds()).not.toContain("conv-subagent-custom");
  });

  test("private conversation stays hidden even in a custom group", () => {
    // "private" is not a creatable type (legacy rows only, see the
    // conversationTypeClause docstring), so simulate a legacy row directly.
    createConversation({ id: "conv-private-custom", groupId });
    getSqlite().run(
      "UPDATE conversations SET conversation_type = 'private' WHERE id = 'conv-private-custom'",
    );

    expect(listedIds()).not.toContain("conv-private-custom");
  });
});

/**
 * Message-scoped segment/embedding purge. Deleting a single message (its
 * conversation lives on) must remove that message's memory_segments and their
 * embeddings on the memory connection, while a sibling message's rows survive.
 * The conversation-keyed purge does not apply here, so this explicit delete is
 * the sole cleanup for message-scoped rows. There is no orphan-sweep backstop.
 */

await initializeDb();

function seedSegment(
  segmentId: string,
  messageId: string,
  conversationId: string,
): void {
  const mem = getMemorySqlite()!;
  mem.run(
    `INSERT INTO memory_segments
       (id, message_id, conversation_id, role, segment_index, text,
        token_estimate, created_at, updated_at)
     VALUES ('${segmentId}', '${messageId}', '${conversationId}', 'user', 0,
             'text', 1, 0, 0)`,
  );
  mem.run(
    `INSERT INTO memory_embeddings
       (id, target_type, target_id, provider, model, dimensions,
        created_at, updated_at)
     VALUES ('emb-${segmentId}', 'segment', '${segmentId}', 'p', 'm', 3, 0, 0)`,
  );
}

function memoryRows(table: string): string[] {
  return getMemorySqlite()!
    .query<{ id: string }, []>(`SELECT id FROM ${table} ORDER BY id`)
    .all()
    .map((r) => r.id);
}

describe("deleteMessageById segment purge", () => {
  beforeEach(() => {
    // Disable memory so addMessage does not index into the real pipeline; the
    // message-delete cleanup under test is not gated on the plugin being
    // enabled. Scoped here: file-level it would disable indexing for the
    // addMessage skipIndexing contract describes above.
    setConfig("memory", { enabled: false, v2: { enabled: false } });
    const sqlite = getSqlite();
    getMemorySqlite()!.run("DELETE FROM memory_embeddings");
    getMemorySqlite()!.run("DELETE FROM memory_segments");
    sqlite.run("DELETE FROM messages");
    sqlite.run("DELETE FROM conversations");
  });

  afterEach(() => {
    setConfig("memory", { enabled: true, v2: { enabled: true } });
  });

  test("purges the deleted message's segments and embeddings, leaving a sibling's intact", async () => {
    const conv = createConversation("conv");
    const msgA = await addMessage(conv.id, "user", "a", { skipIndexing: true });
    const msgB = await addMessage(conv.id, "user", "b", { skipIndexing: true });
    seedSegment("seg-a", msgA.id, conv.id);
    seedSegment("seg-b", msgB.id, conv.id);

    const result = deleteMessageById(msgA.id);

    // The deleted message's ids are returned for the caller's Qdrant purge.
    expect(result.segmentIds).toEqual(["seg-a"]);
    // Its segment and embedding are gone; the sibling message's survive.
    expect(memoryRows("memory_segments")).toEqual(["seg-b"]);
    expect(memoryRows("memory_embeddings")).toEqual(["emb-seg-b"]);
    // The conversation and the sibling message live on.
    expect(
      getSqlite().query("SELECT COUNT(*) AS c FROM conversations").get(),
    ).toEqual({ c: 1 });
    expect(getSqlite().query("SELECT id FROM messages").all()).toEqual([
      { id: msgB.id },
    ]);
  });

  test("returns no ids and no-ops when the message has no segments", async () => {
    const conv = createConversation("conv");
    const msg = await addMessage(conv.id, "user", "no segments", {
      skipIndexing: true,
    });

    const result = deleteMessageById(msg.id);

    expect(result.segmentIds).toEqual([]);
    expect(memoryRows("memory_segments")).toEqual([]);
  });
});

/**
 * Characterization: Slack edits are applied in ARRIVAL order with no
 * comparison against the edit's Slack `edited.ts`. Two distinct edits
 * delivered out of order therefore leave the OLDER text persisted. This is
 * a pre-existing gap; it becomes load-bearing for LUM-3023 because mention
 * source data must be replaced atomically with content, so a stale edit
 * that wins would also resurrect stale mention data.
 *
 * The first test pins today's behavior so the future guard's PR flips it
 * consciously; the `test.todo` entries specify the intended semantics.
 */

await initializeDb();

function resetTablesSlackEditOrderingCharacterization() {
  const db = getDb();
  db.run("DELETE FROM messages");
  db.run("DELETE FROM channel_inbound_events");
  db.run("DELETE FROM conversation_keys");
  db.run("DELETE FROM conversations");
}

const CHANNEL = "C0123CHANNEL";
const ORIGINAL_TS = "1700000000.000100";

async function seedMessage(): Promise<string> {
  const inbound = recordInbound("slack", CHANNEL, ORIGINAL_TS, {
    sourceMessageId: ORIGINAL_TS,
  });
  const inserted = await addMessage(
    inbound.conversationId,
    "user",
    JSON.stringify([{ type: "text", text: "original text" }]),
    { metadata: { userMessageChannel: "slack" }, skipIndexing: true },
  );
  linkMessage(inbound.eventId, inserted.id);
  return inserted.id;
}

async function applyEdit(
  eventId: string,
  content: string,
  slackEditedTs?: string,
): Promise<void> {
  await handleEditIntercept({
    sourceChannel: "slack",
    conversationExternalId: CHANNEL,
    externalMessageId: eventId,
    sourceMessageId: ORIGINAL_TS,
    assistantId: "self",
    content,
    slackEditedTs,
  });
}

describe("Slack edit ordering (characterization)", () => {
  beforeEach(() => {
    // Scoped: file-level it disables indexing for the addMessage skipIndexing
    // contract describes above.
    setConfig("memory", { enabled: false });
    resetTablesSlackEditOrderingCharacterization();
  });

  afterEach(() => {
    setConfig("memory", { enabled: true });
  });

  test("CURRENT BEHAVIOR: a later-arriving older edit overwrites the newer text", async () => {
    const messageId = await seedMessage();

    // The user's second (newer) edit arrives first…
    await applyEdit("edit-event-newer", "second revision");
    // …then the first (older) edit arrives late and wins by arrival order.
    await applyEdit("edit-event-older", "first revision");

    const row = getMessageById(messageId);
    expect(stringifyMessageContent(row!.content)).toBe("first revision");
  });

  test("duplicate delivery of the same edit event is a no-op", async () => {
    const messageId = await seedMessage();

    await applyEdit("edit-event-dup", "revised text");
    // Same eventId again: recordInbound dedups it before any content write.
    await applyEdit("edit-event-dup", "should never apply");

    const row = getMessageById(messageId);
    expect(stringifyMessageContent(row!.content)).toBe("revised text");
  });

  test("GUARD: an edit whose Slack edited.ts is older than the stored one is ignored", async () => {
    const messageId = await seedMessage();

    // The newer edit (ts = .000300) arrives first and is applied.
    await applyEdit("edit-event-newer", "second revision", "1700000000.000300");
    // The older edit (ts = .000200) arrives late; the guard must reject it.
    await applyEdit("edit-event-older", "first revision", "1700000000.000200");

    const row = getMessageById(messageId);
    expect(stringifyMessageContent(row!.content)).toBe("second revision");
  });

  test.todo(
    "GUARD (future PR): content and mention source data are replaced in the same transaction on every applied edit",
    () => {},
  );
});

describe("deleteLastExchange", () => {
  beforeEach(() => {
    // Reset database between tests by dropping and recreating tables
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("deletes last user message and subsequent assistant messages", () => {
    const conv = createConversation("test");
    addMessage(conv.id, "user", "first question");
    addMessage(conv.id, "assistant", "first answer");
    addMessage(conv.id, "user", "second question");
    addMessage(conv.id, "assistant", "second answer");

    const deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(2);

    const remaining = getMessages(conv.id);
    expect(remaining).toHaveLength(2);
    expect(remaining[0].content).toEqual([
      { type: "text", text: "first question" },
    ]);
    expect(remaining[1].content).toEqual([
      { type: "text", text: "first answer" },
    ]);
  });

  test("returns 0 when no user messages exist", () => {
    const conv = createConversation("test");
    addMessage(conv.id, "assistant", "hello");

    const deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(0);
  });

  test("returns 0 for empty conversation", () => {
    const conv = createConversation("test");
    const deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(0);
  });

  test("uses rowid ordering so same-timestamp messages are handled correctly", () => {
    const conv = createConversation("test");
    const db = getDb();
    const now = Date.now();

    // Insert three user messages with the exact same timestamp.
    // rowid order determines which is "last", not timestamp.
    db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m1', '${conv.id}', 'user', 'first', ${now})`,
    );
    db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m2', '${conv.id}', 'assistant', 'reply1', ${now})`,
    );
    db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m3', '${conv.id}', 'user', 'second', ${now})`,
    );
    db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m4', '${conv.id}', 'assistant', 'reply2', ${now})`,
    );

    // deleteLastExchange should find m3 (the last user message by rowid),
    // then delete m3 and m4 (everything at rowid >= m3's rowid).
    const deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(2);

    const remaining = getMessages(conv.id);
    expect(remaining).toHaveLength(2);
    expect(remaining[0].content).toEqual([{ type: "text", text: "first" }]);
    expect(remaining[1].content).toEqual([{ type: "text", text: "reply1" }]);
  });
});

describe("isLastUserMessageToolResult", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("returns true when last user message is tool_result only", () => {
    const conv = createConversation("test");
    addMessage(conv.id, "user", "hello");
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "tool_use", id: "tu1", name: "bash", input: {} },
      ]),
    );
    addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu1", content: "ok" },
      ]),
    );

    expect(isLastUserMessageToolResult(conv.id)).toBe(true);
  });

  test("returns false when last user message is plain text", () => {
    const conv = createConversation("test");
    addMessage(conv.id, "user", "hello");

    expect(isLastUserMessageToolResult(conv.id)).toBe(false);
  });

  test("returns false when no user messages exist", () => {
    const conv = createConversation("test");
    expect(isLastUserMessageToolResult(conv.id)).toBe(false);
  });

  test("returns false when last user message has mixed content types", () => {
    const conv = createConversation("test");
    addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "text", text: "hello" },
        { type: "tool_result", tool_use_id: "tu1", content: "ok" },
      ]),
    );

    expect(isLastUserMessageToolResult(conv.id)).toBe(false);
  });
});

describe("deleteLastExchange with tool_result messages", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("looping deleteLastExchange cleans up tool_result user messages", () => {
    const conv = createConversation("test");
    // Simulate: user asks question -> assistant uses tool -> tool_result -> assistant responds
    addMessage(conv.id, "user", "What files are in /tmp?");
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        {
          type: "tool_use",
          id: "tu1",
          name: "bash",
          input: { command: "ls /tmp" },
        },
      ]),
    );
    addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu1", content: "file1.txt" },
      ]),
    );
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "There is file1.txt in /tmp" }]),
    );

    // First deleteLastExchange removes the tool_result user msg + final assistant msg
    let deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(2);

    // After deleting the tool_result user + assistant, the remaining are:
    // user: "What files are in /tmp?" and assistant: tool_use
    let remaining = getMessages(conv.id);
    expect(remaining).toHaveLength(2);

    // The last user message is the real one, so isLastUserMessageToolResult should be false
    expect(isLastUserMessageToolResult(conv.id)).toBe(false);

    // Now delete again to remove the real user message + tool_use assistant
    deleted = deleteLastExchange(conv.id);
    expect(deleted).toBe(2);

    remaining = getMessages(conv.id);
    expect(remaining).toHaveLength(0);
  });

  test("looping pattern handles multiple tool uses in sequence", () => {
    const conv = createConversation("test");
    // user -> assistant(tool_use) -> user(tool_result) -> assistant(tool_use) -> user(tool_result) -> assistant(text)
    addMessage(conv.id, "user", "Do two things");
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "tool_use", id: "tu1", name: "bash", input: {} },
      ]),
    );
    addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu1", content: "result1" },
      ]),
    );
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "tool_use", id: "tu2", name: "bash", input: {} },
      ]),
    );
    addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu2", content: "result2" },
      ]),
    );
    addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Done both" }]),
    );

    // First delete: removes last tool_result user (row 5) + final assistant (row 6)
    deleteLastExchange(conv.id);
    // Last user is now row 3 (tool_result tu1)
    expect(isLastUserMessageToolResult(conv.id)).toBe(true);

    // Second delete: removes tool_result user (row 3) + assistant tool_use (row 4)
    deleteLastExchange(conv.id);
    // Last user is now row 1 (real user message)
    expect(isLastUserMessageToolResult(conv.id)).toBe(false);

    // Final delete removes the real user message + assistant tool_use
    deleteLastExchange(conv.id);

    const remaining = getMessages(conv.id);
    expect(remaining).toHaveLength(0);
  });
});

describe("attachment orphan cleanup", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM message_attachments");
    db.run("DELETE FROM attachments");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  });

  test("deleteLastExchange cleans up orphaned attachments", async () => {
    const conv = createConversation("test");
    await addMessage(conv.id, "user", "hello");
    const assistantMsg = await addMessage(
      conv.id,
      "assistant",
      "Here is a file",
    );

    const stored = await uploadAttachment("chart.png", "image/png", "iVBOR");
    linkAttachmentToMessage(assistantMsg.id, stored.id, 0);

    // Verify attachment is linked
    expect(getAttachmentsForMessage(assistantMsg.id)).toHaveLength(1);

    // Delete the exchange — should also clean up orphaned attachments
    deleteLastExchange(conv.id);

    // Attachment row should be gone
    const raw = getSqlite();
    const remaining = raw
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM attachments")
      .get()!;
    expect(remaining.c).toBe(0);
  });

  test("deleteLastExchange preserves attachments still linked to other messages", async () => {
    const conv = createConversation("test");
    const msg1 = await addMessage(conv.id, "assistant", "first");
    await addMessage(conv.id, "user", "question");
    const msg2 = await addMessage(conv.id, "assistant", "second");

    const shared = await uploadAttachment("shared.png", "image/png", "AAAA");
    linkAttachmentToMessage(msg1.id, shared.id, 0);
    linkAttachmentToMessage(msg2.id, shared.id, 0);

    // Delete last exchange (removes msg2 + user question)
    deleteLastExchange(conv.id);

    // Attachment should survive because msg1 still links to it
    const raw = getSqlite();
    const remaining = raw
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM attachments")
      .get()!;
    expect(remaining.c).toBe(1);
  });

  test("clearAll removes all attachments", async () => {
    const conv = createConversation("test");
    const msg = await addMessage(conv.id, "assistant", "file");
    const stored = await uploadAttachment(
      "doc.pdf",
      "application/pdf",
      "JVBER",
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    await clearAll();

    const raw = getSqlite();
    const attachmentCount = raw
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM attachments")
      .get()!;
    const linkCount = raw
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM message_attachments")
      .get()!;
    expect(attachmentCount.c).toBe(0);
    expect(linkCount.c).toBe(0);
  });

  test("deleteLastExchange does not delete unlinked user uploads", async () => {
    const conv = createConversation("test");
    await addMessage(conv.id, "user", "hello");
    const assistantMsg = await addMessage(
      conv.id,
      "assistant",
      "Here is a file",
    );

    // An attachment linked to the assistant message (should be cleaned up)
    const linked = await uploadAttachment("chart.png", "image/png", "iVBOR");
    linkAttachmentToMessage(assistantMsg.id, linked.id, 0);

    // A freshly uploaded attachment not linked to any message (should survive)
    await uploadAttachment("pending.png", "image/png", "AAAA");

    deleteLastExchange(conv.id);

    const raw = getSqlite();
    const remaining = raw
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM attachments")
      .get()!;
    expect(remaining.c).toBe(1); // only the unlinked upload survives
  });
});

// clearAll fires the `conversations-cleared` hook; the memory plugin's hook is
// what wipes the relocated per-conversation tables. That cascade is covered
// directly in the memory plugin's `conversation-memory-purge.test.ts`.

describe("conversation metadata defaults", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("new conversation has conversationType defaulting to standard", () => {
    const conv = createConversation("test");
    expect(conv.conversationType).toBe("standard");
  });

  test("defaults are persisted and retrievable from DB", () => {
    const conv = createConversation("test");
    const loaded = getConversation(conv.id);
    expect(loaded).not.toBeNull();
    expect(loaded!.conversationType).toBe("standard");
  });

  test("existing conversations without explicit values get defaults via migration", () => {
    // Insert a conversation row directly without the new columns
    // (simulates a pre-migration row — the ALTER TABLE DEFAULT handles it)
    const db = getDb();
    const now = Date.now();
    const id = "legacy-conv-" + now;
    db.run(
      `INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('${id}', 'legacy', ${now}, ${now})`,
    );

    const loaded = getConversation(id);
    expect(loaded).not.toBeNull();
    expect(loaded!.conversationType).toBe("standard");
  });
});

describe("createConversation with conversation type option", () => {
  beforeEach(() => {
    const db = getDb();
    db.run(`DELETE FROM messages`);
    db.run(`DELETE FROM conversations`);
  });

  test("standard create with string title uses defaults", () => {
    const conv = createConversation("hello");
    expect(conv.title).toBe("hello");
    expect(conv.conversationType).toBe("standard");
  });

  test("standard create with options object uses defaults", () => {
    const conv = createConversation({
      title: "hello",
      conversationType: "standard",
    });
    expect(conv.conversationType).toBe("standard");
  });

  test("no-arg create uses defaults", () => {
    const conv = createConversation();
    expect(conv.conversationType).toBe("standard");
  });
});

// ---------------------------------------------------------------------------
// Baseline: attachment reuse across conversations
// ---------------------------------------------------------------------------

describe("attachment reuse across conversation lifecycles", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM message_attachments");
    db.run("DELETE FROM attachments");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  });

  test("attachment uploaded in conversation A is retrievable by ID without any conversation reference", async () => {
    const convA = createConversation("Conversation A");
    const msgA = await addMessage(convA.id, "assistant", "Here is a file");
    const stored = await uploadAttachment(
      "report.pdf",
      "application/pdf",
      "JVBERA==",
    );
    linkAttachmentToMessage(msgA.id, stored.id, 0);

    // Create a completely separate conversation
    const convB = createConversation("Conversation B");
    await addMessage(convB.id, "user", "hello");

    // The attachment is retrievable by ID regardless of which conversation is active.
    const fetched = getAttachmentById(stored.id, { hydrateFileData: true });
    expect(fetched).not.toBeNull();
    expect(fetched!.id).toBe(stored.id);
    expect(fetched!.originalFilename).toBe("report.pdf");
    expect(fetched!.dataBase64).toBe("JVBERA==");
  });

  test("re-linking an attachment across conversations creates a conversation-local row", async () => {
    const convA = createConversation("Conversation A");
    const convB = createConversation("Conversation B");

    const msgA = await addMessage(convA.id, "assistant", "Original file");
    const msgB = await addMessage(convB.id, "assistant", "Reused file");

    // Upload once, link to both conversations
    const stored = await uploadAttachment(
      "shared.png",
      "image/png",
      "iVBORw0K",
    );
    linkAttachmentToMessage(msgA.id, stored.id, 0);
    linkAttachmentToMessage(msgB.id, stored.id, 0);

    // Both messages see the attachment, but each conversation keeps its own row.
    const linkedA = getAttachmentsForMessage(msgA.id);
    expect(linkedA).toHaveLength(1);
    expect(linkedA[0].id).toBe(stored.id);

    const linkedB = getAttachmentsForMessage(msgB.id);
    expect(linkedB).toHaveLength(1);
    expect(linkedB[0].id).not.toBe(stored.id);
  });

  test("deleting conversation A does not remove the copied attachment in conversation B", async () => {
    const convA = createConversation("Conversation A");
    const convB = createConversation("Conversation B");

    // deleteLastExchange deletes from the last user message onward,
    // so we need a user message before the assistant message that carries the attachment.
    await addMessage(convA.id, "user", "Please generate a chart");
    const msgA = await addMessage(convA.id, "assistant", "Original");
    await addMessage(convB.id, "user", "Show me the chart");
    const msgB = await addMessage(convB.id, "assistant", "Reused");

    const stored = await uploadAttachment("chart.png", "image/png", "AAAA");
    linkAttachmentToMessage(msgA.id, stored.id, 0);
    linkAttachmentToMessage(msgB.id, stored.id, 0);
    const linkedB = getAttachmentsForMessage(msgB.id);
    expect(linkedB).toHaveLength(1);

    // Delete conversation A's exchange
    deleteLastExchange(convA.id);

    // Conversation B keeps its own attachment row and file.
    const fetched = getAttachmentById(linkedB[0].id);
    expect(fetched).not.toBeNull();

    // convB's message still has the attachment linked
    const linkedBAfterDelete = getAttachmentsForMessage(msgB.id);
    expect(linkedBAfterDelete).toHaveLength(1);
    expect(linkedBAfterDelete[0].id).toBe(linkedB[0].id);
  });

  test("identical uploads remain distinct across conversations", async () => {
    const convA = createConversation("Conversation A");
    const convB = createConversation("Conversation B");

    await addMessage(convA.id, "user", "upload in A");
    await addMessage(convB.id, "user", "upload in B");

    const first = await uploadAttachment(
      "photo.png",
      "image/png",
      "DEDUPCROSS",
    );
    const second = await uploadAttachment(
      "photo.png",
      "image/png",
      "DEDUPCROSS",
    );

    expect(second.id).not.toBe(first.id);
  });
});

function resetTurnTables(): void {
  const db = getDb();
  getLogsDb()!.delete(llmRequestLogs).run();
  db.delete(toolInvocations).run();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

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

describe("getAssistantMessageIdsInTurn", () => {
  beforeEach(() => {
    resetTurnTables();
  });

  test("single-step turn: returns only the one assistant message", async () => {
    const conv = createConversation("single-step");
    await addMessage(conv.id, "user", "Hello", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Hi there!", {
      skipIndexing: true,
    });

    const result = getAssistantMessageIdsInTurn(a1.id);
    expect(result).toEqual([a1.id]);
  });

  test("multi-step turn: user → A1 → tool_result → A2 → query A2 → returns [A1, A2]", async () => {
    const conv = createConversation("multi-step");
    await addMessage(conv.id, "user", "Do the thing", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });
    const a2 = await addMessage(conv.id, "assistant", "Done!", {
      skipIndexing: true,
    });

    const result = getAssistantMessageIdsInTurn(a2.id);
    expect(result).toEqual([a1.id, a2.id]);
  });

  test("3-step turn: user → A1 → tool_result → A2 → tool_result → A3 → query A3 → returns [A1, A2, A3]", async () => {
    const conv = createConversation("three-step");
    await addMessage(conv.id, "user", "Complex task", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Step 1...", {
      skipIndexing: true,
    });
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });
    const a2 = await addMessage(conv.id, "assistant", "Step 2...", {
      skipIndexing: true,
    });
    await addMessage(conv.id, "user", toolResultContent(["tool-2"]), {
      skipIndexing: true,
    });
    const a3 = await addMessage(conv.id, "assistant", "All done!", {
      skipIndexing: true,
    });

    const result = getAssistantMessageIdsInTurn(a3.id);
    expect(result).toEqual([a1.id, a2.id, a3.id]);
  });

  test("query intermediate message: query A1 in a 2-step turn → returns [A1, A2]", async () => {
    const conv = createConversation("intermediate");
    await addMessage(conv.id, "user", "Start task", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });
    const a2 = await addMessage(conv.id, "assistant", "Done!", {
      skipIndexing: true,
    });

    const result = getAssistantMessageIdsInTurn(a1.id);
    expect(result).toEqual([a1.id, a2.id]);
  });

  test("message not found: returns [messageId]", () => {
    const result = getAssistantMessageIdsInTurn("nonexistent-id");
    expect(result).toEqual(["nonexistent-id"]);
  });

  test("consecutive turns: query message in second turn → returns only that turn's messages", async () => {
    const conv = createConversation("consecutive");

    // First turn
    await addMessage(conv.id, "user", "First question", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "First answer", {
      skipIndexing: true,
    });

    // Second turn
    await addMessage(conv.id, "user", "Second question", {
      skipIndexing: true,
    });
    const a2 = await addMessage(conv.id, "assistant", "Using tool...", {
      skipIndexing: true,
    });
    await addMessage(conv.id, "user", toolResultContent(["tool-1"]), {
      skipIndexing: true,
    });
    const a3 = await addMessage(conv.id, "assistant", "Done with second", {
      skipIndexing: true,
    });

    // Query second turn → should NOT include a1
    const result = getAssistantMessageIdsInTurn(a3.id);
    expect(result).toEqual([a2.id, a3.id]);

    // Query first turn → should only include a1
    const firstTurnResult = getAssistantMessageIdsInTurn(a1.id);
    expect(firstTurnResult).toEqual([a1.id]);
  });

  test("lookup spans long runs and treats a mixed user input as a new turn", async () => {
    const { id } = createConversation();
    await addMessage(id, "user", "Start", { skipIndexing: true });
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) {
      ids.push(
        (await addMessage(id, "assistant", "part", { skipIndexing: true })).id,
      );
    }
    await addMessage(
      id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "id", content: "ok" },
        { type: "text", text: "New input" },
      ]),
      { skipIndexing: true },
    );
    await addMessage(id, "assistant", "Other", { skipIndexing: true });
    expect(getAssistantMessageIdsInTurn(ids[0]!)).toEqual(ids);
    expect(getAssistantMessageIdsInTurn(ids.at(-1)!)).toEqual(ids);
  });

  test("provider-error row after an assistant row: grouped into the turn", async () => {
    const conv = createConversation("provider-error-after");
    await addMessage(conv.id, "user", "Do the thing", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Partial progress...", {
      skipIndexing: true,
    });
    const pe = await addMessage(conv.id, "assistant", "Provider failed.", {
      skipIndexing: true,
      metadata: { messageKind: PROVIDER_ERROR_MESSAGE_KIND },
    });

    expect(getAssistantMessageIdsInTurn(a1.id)).toEqual([a1.id, pe.id]);
    expect(getAssistantMessageIdsInTurn(pe.id)).toEqual([a1.id, pe.id]);
  });

  test("assistant row after a provider-error row: earlier error included", async () => {
    const conv = createConversation("provider-error-before");
    await addMessage(conv.id, "user", "Do the thing", {
      skipIndexing: true,
    });
    const pe = await addMessage(conv.id, "assistant", "Provider failed.", {
      skipIndexing: true,
      metadata: { messageKind: PROVIDER_ERROR_MESSAGE_KIND },
    });
    const a1 = await addMessage(conv.id, "assistant", "Recovered reply", {
      skipIndexing: true,
    });

    expect(getAssistantMessageIdsInTurn(a1.id)).toEqual([pe.id, a1.id]);
    expect(getAssistantMessageIdsInTurn(pe.id)).toEqual([pe.id, a1.id]);
  });

  test("system card adjacent to an assistant row: grouped into the turn", async () => {
    const conv = createConversation("system-card-adjacent");
    await addMessage(conv.id, "user", "Summarize please", {
      skipIndexing: true,
    });
    const a1 = await addMessage(conv.id, "assistant", "Working on it...", {
      skipIndexing: true,
    });
    const card = await addMessage(conv.id, "assistant", "Compacted.", {
      skipIndexing: true,
      metadata: { messageKind: SYSTEM_CARD_MESSAGE_KIND },
    });

    expect(getAssistantMessageIdsInTurn(a1.id)).toEqual([a1.id, card.id]);
    expect(getAssistantMessageIdsInTurn(card.id)).toEqual([a1.id, card.id]);
  });
});

// Guard for the driver contract `forkConversationForRetrospective`'s phase-3
// transaction relies on: drizzle's bun-sqlite driver must map
// `db.transaction(cb, { behavior: "immediate" })` onto BEGIN IMMEDIATE, i.e.
// acquire the write lock at BEGIN rather than at the first write. If a
// drizzle upgrade silently dropped the behavior config, the phase-3
// SQLITE_BUSY_SNAPSHOT fix would regress to a deferred read→write upgrade.
test("bun-sqlite drizzle transaction honors behavior: 'immediate'", () => {
  const dbPath = join(tmpdir(), `immediate-txn-guard-${Date.now()}.db`);
  const writer = new Database(dbPath);
  const probe = new Database(dbPath);
  try {
    writer.exec("PRAGMA journal_mode=WAL");
    writer.exec("CREATE TABLE t (x INTEGER)");
    // Fail immediately instead of waiting when the write lock is taken.
    probe.exec("PRAGMA busy_timeout=0");
    const probeDb = drizzle(probe);

    writer.exec("BEGIN IMMEDIATE");
    try {
      // A DEFERRED empty transaction acquires no locks, so it succeeds even
      // while the writer holds the write lock — the baseline that proves the
      // failure below comes from the behavior config, not the environment.
      const ran: string[] = [];
      probeDb.transaction(() => {
        ran.push("deferred");
      });
      expect(ran).toEqual(["deferred"]);

      // An IMMEDIATE transaction must take the write lock at BEGIN and fail
      // fast (busy_timeout=0) while the writer holds it.
      expect(() =>
        probeDb.transaction(
          () => {
            /* never reached: BEGIN IMMEDIATE itself must throw */
          },
          { behavior: "immediate" },
        ),
      ).toThrow(/SQLITE_BUSY|database is locked/i);
    } finally {
      writer.exec("COMMIT");
    }

    // With the write lock free, the immediate transaction runs normally.
    const value = probeDb.transaction(
      () => {
        probe.exec("INSERT INTO t (x) VALUES (1)");
        return "committed";
      },
      { behavior: "immediate" },
    );
    expect(value).toBe("committed");
  } finally {
    writer.close();
    probe.close();
    assertNotLiveDb(dbPath);
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
});

test("recent conversation rows preserve insertion order at timestamp ties and stay bounded", async () => {
  const conversation = createConversation({ title: "Example task" });
  const other = createConversation({ title: "Other task" });
  const first = await addMessage(conversation.id, "user", "Start work");
  const success = await addMessage(
    conversation.id,
    "assistant",
    "The result is ready",
  );
  const failure = await addMessage(conversation.id, "user", "A sibling failed");
  await addMessage(other.id, "assistant", "Unrelated result");
  getDb().run(
    sql`UPDATE messages SET created_at = 100 WHERE conversation_id = ${conversation.id}`,
  );

  expect(
    getRecentConversationMessages(conversation.id, 2).map((row) => row.id),
  ).toEqual([success.id, failure.id]);
  expect(
    getRecentConversationMessages(conversation.id, 3).map((row) => row.id),
  ).toEqual([first.id, success.id, failure.id]);
  expect(
    getRecentConversationMessages(conversation.id, 2, failure.id).map(
      (row) => row.id,
    ),
  ).toEqual([first.id, success.id]);
});

test("tail read matches getMessages ordering at timestamp ties and stays bounded", async () => {
  const conversation = createConversation({ title: "Tail parity" });
  const other = createConversation({ title: "Tail parity sibling" });
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const inserted = await addMessage(
      conversation.id,
      i % 2 === 0 ? "user" : "assistant",
      `message ${i}`,
    );
    ids.push(inserted.id);
  }
  await addMessage(other.id, "assistant", "unrelated row");
  // Collapse every row onto one millisecond: ordering must fall back to
  // insertion (rowid) order, exactly as getMessages documents.
  getDb().run(
    sql`UPDATE messages SET created_at = 300 WHERE conversation_id = ${conversation.id}`,
  );

  const all = getMessages(conversation.id).map((row) => row.id);
  expect(all).toEqual(ids);
  expect(
    getConversationMessageTail(conversation.id, 10).map((row) => row.id),
  ).toEqual(ids);
  expect(
    getConversationMessageTail(conversation.id, 3).map((row) => row.id),
  ).toEqual(ids.slice(-3));
  expect(
    getConversationMessageTail(conversation.id, 1).map((row) => row.id),
  ).toEqual(ids.slice(-1));
  // A window wider than the conversation is the whole conversation; the
  // sibling's rows never leak in.
  expect(
    getConversationMessageTail(conversation.id, 100).map((row) => row.id),
  ).toEqual(ids);
});
