import { beforeEach, describe, expect, test } from "bun:test";

import { sql } from "drizzle-orm";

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
import { getDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
await initializeDb();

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
