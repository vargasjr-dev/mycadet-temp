import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { mock } from "bun:test";

import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";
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
