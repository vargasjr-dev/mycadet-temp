import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { mock } from "bun:test";
import { beforeAll } from "bun:test";

import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { z } from "zod";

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
  addMessage,
  createConversation,
  forkConversation,
  forkConversationForRetrospective,
  getConversation,
  getConversationEnabledPlugins,
  getMessagesPaginated,
  setConversationEnabledPlugins,
} from "./conversation-crud.js";
import { getMessages } from "./conversation-crud.js";
import { clearAll } from "./conversation-crud.js";
import { ensureConversationExists } from "./conversation-crud.js";
import {
  deleteConversation,
  deleteConversationGently,
} from "./conversation-crud.js";
import {
  getConversationOriginChannel,
  setConversationOriginChannelIfUnset,
} from "./conversation-crud.js";
import { getDb } from "./db-connection.js";
import { getMemoryDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { conversations } from "./schema/conversations.js";
import { messages } from "./schema/conversations.js";
import { memoryJobs, memorySegments } from "./schema/memory-core.js";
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
 * Mirrors the mock harness of `dm-persistence.test.ts` and exercises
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
