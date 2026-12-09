/**
 * Read-path tests for {@link searchConversations}.
 *
 * Message-content candidates come exclusively from the Qdrant lexical index
 * (mocked here), filtered by the visibility/archived SQL and merged with the
 * title `LIKE` arm. Content matching is index-only (no `messages.content`
 * scan fallback): a Qdrant lookup failure and a non-tokenizable query both
 * leave title matches as the only arm, and while content search is
 * unavailable (memory disabled / backfill not yet drained) the lexical index
 * is never consulted and only titles can match.
 *
 * The lexical index is mocked at the `conversation-search-lexical` seam so no
 * real Qdrant is required; a real SQLite DB backs the visibility/archived SQL.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

import type { MessageLexicalSearchResult } from "./embeddings/messages-lexical-index.js";

// The lexical candidate source is the single seam this cutover swaps in. Mock
// it directly (returning caller-controlled candidate ids/scores) and, per test,
// override it to throw to exercise the Qdrant-error degrade path. Spreading the
// real module keeps its other exports intact for any test sharing the process.
const searchMessageIdsLexicalMock = mock(
  async (
    _query: string,
    _limit: number,
    _opts?: { conversationId?: string },
  ): Promise<MessageLexicalSearchResult[]> => [],
);
const actualLexical = await import("./conversation-search-lexical.js");
mock.module("./conversation-search-lexical.js", () => ({
  ...actualLexical,
  searchMessageIdsLexical: searchMessageIdsLexicalMock,
}));

// Message-content search is host infrastructure, independent of the memory
// feature. Control `isMemoryEnabled` so one test can flip it `false` and
// prove reads ignore it. Spread the real module to preserve its other exports
// (many modules import from `jobs-store`).
let memoryEnabled = true;
const actualJobsStore = await import("./jobs-store.js");
mock.module("./jobs-store.js", () => ({
  ...actualJobsStore,
  isMemoryEnabled: () => memoryEnabled,
}));

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  deleteMemoryCheckpoint,
  LEXICAL_BACKFILL_COMPLETE_KEY,
  setMemoryCheckpoint,
} from "./checkpoints.js";
import { createConversation } from "./conversation-crud.js";
import { batchSetConversationPlacement } from "./conversation-crud.js";
import { ensureGroupMigration } from "./conversation-group-migration.js";
import { searchConversations } from "./conversation-queries.js";
import {
  buildExcerpt,
  buildRecallEvidenceExcerpt,
  countConversations,
  getMessageRoleStatsByConversation,
  listConversations,
  listConversationsBySource,
  listPinnedConversations,
} from "./conversation-queries.js";
import { getDb } from "./db-connection.js";
import { getSqlite } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { createGroup } from "./group-crud.js";
import {
  appendContentDeltas,
  resolveContentRefPath,
} from "./message-content-file.js";
import { rawRun } from "./raw-query.js";
import { conversations } from "./schema/conversations.js";

await initializeDb();

/**
 * Mark the messages lexical-index backfill complete. Content search is gated
 * on this: an upgraded instance whose backfill has not finished never reads
 * from a partially-populated `messages_lexical` (title matches only). The
 * tests below index candidates as if the backfill has drained, so they set
 * this marker; the gate itself is covered by its own test.
 */
function markBackfillComplete(): void {
  setMemoryCheckpoint(LEXICAL_BACKFILL_COMPLETE_KEY, "1");
}

function resetTables(): void {
  const db = getDb();
  db.run(`DELETE FROM messages`);
  db.run(`DELETE FROM conversations`);
}

/**
 * Insert a message row directly. `id` is caller-supplied so tests can wire the
 * exact ids the mocked lexical index returns as candidates.
 */
function insertMessage(
  id: string,
  conversationId: string,
  content: string,
  createdAt = 1000,
): void {
  rawRun(
    "test:insertMessage",
    "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
    id,
    conversationId,
    "user",
    content,
    createdAt,
  );
}

function setConversationType(conversationId: string, type: string): void {
  rawRun(
    "test:setConversationType",
    "UPDATE conversations SET conversation_type = ? WHERE id = ?",
    type,
    conversationId,
  );
}

function archive(conversationId: string): void {
  rawRun(
    "test:archiveConversation",
    "UPDATE conversations SET archived_at = ? WHERE id = ?",
    Date.now(),
    conversationId,
  );
}

/** Make the mocked lexical index return exactly these ids as candidates. */
function lexicalReturns(ids: string[]): void {
  searchMessageIdsLexicalMock.mockImplementation(async () =>
    ids.map((messageId, i) => ({ messageId, score: 1 - i * 0.01 })),
  );
}

afterAll(() => {
  mock.restore();
});

describe("searchConversations · qdrant lexical index", () => {
  beforeEach(() => {
    resetTables();
    memoryEnabled = true;
    // Content search is available once the index is populated: memory enabled
    // + backfill complete. These tests exercise that post-backfill path.
    markBackfillComplete();
    searchMessageIdsLexicalMock.mockClear();
    searchMessageIdsLexicalMock.mockImplementation(async () => []);
  });

  test("sources content candidates exclusively from the lexical index", async () => {
    const conv = createConversation("Notes");
    insertMessage("m-1", conv.id, "the flux capacitor needs recalibration");
    // A message matching the query text that the lexical index does NOT
    // return: if the query still surfaces it, candidates are coming from
    // somewhere other than the index.
    insertMessage("m-2", conv.id, "flux capacitor decoy", 2000);

    lexicalReturns(["m-1"]);

    const results = await searchConversations("flux capacitor");

    expect(searchMessageIdsLexicalMock).toHaveBeenCalledTimes(1);
    // The query text is passed through; the limit is the wide candidate
    // over-fetch (asserted precisely in its own test below).
    expect(searchMessageIdsLexicalMock.mock.calls[0]![0]).toBe(
      "flux capacitor",
    );

    expect(results.map((r) => r.conversationId)).toEqual([conv.id]);
    // Only the candidate the lexical index returned is surfaced as a match.
    expect(results[0]!.matchingMessages.map((m) => m.messageId)).toEqual([
      "m-1",
    ]);
  });

  test("does not issue a second lexical round-trip for per-conversation messages", async () => {
    const convA = createConversation("A");
    const convB = createConversation("B");
    insertMessage("a-1", convA.id, "shared token alpha", 1000);
    insertMessage("b-1", convB.id, "shared token beta", 1000);

    lexicalReturns(["a-1", "b-1"]);

    const results = await searchConversations("shared token");

    // Exactly one lexical call total — the per-conversation message rows are
    // selected from the already-fetched candidate set, not a fresh query.
    expect(searchMessageIdsLexicalMock).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.conversationId).sort()).toEqual(
      [convA.id, convB.id].sort(),
    );
    for (const r of results) {
      expect(r.matchingMessages).toHaveLength(1);
    }
  });

  test("over-fetches a wide message-candidate pool (cap on distinct conversations, not messages)", async () => {
    const conv = createConversation("Notes");
    insertMessage("m-1", conv.id, "flux capacitor");
    lexicalReturns(["m-1"]);

    await searchConversations("flux capacitor");

    // The candidate limit must be far larger than the caller's result `limit`
    // (default 20) so the effective cap lands on distinct visible
    // conversations after dedup, not raw messages. A single chatty
    // conversation must not be able to consume the whole candidate budget.
    const requestedLimit = searchMessageIdsLexicalMock.mock.calls[0]![1];
    expect(requestedLimit).toBeGreaterThanOrEqual(5000);
  });

  test("a chatty conversation does not starve other distinct visible conversations", async () => {
    // `chatty` has many matching messages; `other` has a single one. If the
    // cap were on messages (and chatty's messages ranked first), `other` could
    // be crowded out. The distinct-conversation cap must surface both.
    const chatty = createConversation("Chatty");
    const other = createConversation("Other");

    const chattyIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = `chatty-${i}`;
      insertMessage(id, chatty.id, `flux capacitor mention ${i}`, 1000 + i);
      chattyIds.push(id);
    }
    insertMessage("other-1", other.id, "flux capacitor once", 999);

    // Rank ALL of chatty's messages ahead of other's single message — the
    // worst case for a message-level cap.
    lexicalReturns([...chattyIds, "other-1"]);

    const results = await searchConversations("flux capacitor");

    expect(searchMessageIdsLexicalMock).toHaveBeenCalledTimes(1);
    // Both distinct visible conversations surface despite chatty dominating
    // the candidate ranking.
    expect(results.map((r) => r.conversationId).sort()).toEqual(
      [chatty.id, other.id].sort(),
    );
    // Per-conversation message rows are still capped (default 3) and sourced
    // from the single round-trip.
    const chattyResult = results.find((r) => r.conversationId === chatty.id)!;
    expect(chattyResult.matchingMessages.length).toBeLessThanOrEqual(3);
    const otherResult = results.find((r) => r.conversationId === other.id)!;
    expect(otherResult.matchingMessages.map((m) => m.messageId)).toEqual([
      "other-1",
    ]);
  });

  test("applies the same visibility filtering (excludes non-surfaced background)", async () => {
    const background = createConversation({
      title: "bg-run",
      conversationType: "background",
    });
    insertMessage("bg-1", background.id, "flux capacitor in the background");

    lexicalReturns(["bg-1"]);

    // Candidate exists in the index, but the conversation is a non-surfaced
    // background row — the visibility SQL must filter it out.
    expect(await searchConversations("flux capacitor")).toEqual([]);
  });

  test("applies the same archived filtering (excludes archived conversations)", async () => {
    const conv = createConversation("Archived notes");
    insertMessage("arch-1", conv.id, "flux capacitor archived");
    archive(conv.id);

    lexicalReturns(["arch-1"]);

    expect(await searchConversations("flux capacitor")).toEqual([]);
  });

  test("includeArchived: true surfaces archived conversations matching on content", async () => {
    // Counterpart to the previous test: an archived conversation's content
    // matches fold back into the result set when the caller opts in. The
    // archived_at IS NULL filter is what this toggles, so verifying the
    // result flips on/off across the same data proves the flag is plumbed
    // through both the SQL fragment AND the lexical-candidate join path.
    const arch = createConversation("Archived notes");
    insertMessage("arch-1", arch.id, "flux capacitor archived");
    archive(arch.id);
    const active = createConversation("Active notes");
    insertMessage("act-1", active.id, "flux capacitor still here");

    lexicalReturns(["arch-1", "act-1"]);

    const results = await searchConversations("flux capacitor", {
      includeArchived: true,
    });

    expect(results.map((r) => r.conversationId).sort()).toEqual(
      [arch.id, active.id].sort(),
    );
  });

  test("includeArchived: true surfaces archived conversations matching on title only", async () => {
    // The title LIKE arm uses the Drizzle column alias (no table prefix)
    // and a separate `sql` predicate. The previous test exercises the raw
    // SQL fragment; this one exercises the Drizzle arm — different code
    // path, same opt-in semantics.
    const archTitle = createConversation("Flux capacitor retrospective");
    archive(archTitle.id);

    lexicalReturns([]);

    const results = await searchConversations("flux capacitor", {
      includeArchived: true,
    });

    expect(results.map((r) => r.conversationId)).toEqual([archTitle.id]);
  });

  test("excludes private conversations even when the index returns their messages", async () => {
    const priv = createConversation("Private notes");
    setConversationType(priv.id, "private");
    insertMessage("p-1", priv.id, "flux capacitor secret");

    lexicalReturns(["p-1"]);

    expect(await searchConversations("flux capacitor")).toEqual([]);
  });

  test("title-only matches still work without any lexical candidates", async () => {
    const conv = createConversation("Quarterly metrics rollup");

    // Index returns nothing for the content query; the title LIKE arm still
    // finds the conversation.
    lexicalReturns([]);

    const results = await searchConversations("Quarterly metrics");

    expect(results.map((r) => r.conversationId)).toEqual([conv.id]);
    // No content candidates → no matching messages, just the title hit.
    expect(results[0]!.matchingMessages).toEqual([]);
  });

  test("returns title matches only when the lexical lookup throws", async () => {
    // Content matching is index-only: a lexical failure is logged and the
    // content arm contributes nothing — no messages.content scan recovers it.
    const contentOnly = createConversation("Degrade notes");
    insertMessage("c-1", contentOnly.id, "flux capacitor mentioned in content");
    const titleMatch = createConversation("Flux capacitor planning");

    searchMessageIdsLexicalMock.mockImplementation(async () => {
      throw new Error("qdrant unreachable");
    });

    const results = await searchConversations("flux capacitor");

    expect(searchMessageIdsLexicalMock).toHaveBeenCalledTimes(1);
    // The content-only conversation is dropped; the title-matched conversation
    // still surfaces, without content excerpts.
    expect(results.map((r) => r.conversationId)).toEqual([titleMatch.id]);
    expect(results[0]!.matchingMessages).toEqual([]);
  });

  test("serves lexical content matches even when memory is disabled", async () => {
    // Message-content search is host infrastructure: indexing runs and reads
    // serve regardless of the memory feature's state, so disabling memory
    // must not degrade search to title-only.
    memoryEnabled = false;
    const conv = createConversation("Notes");
    insertMessage("m-1", conv.id, "flux capacitor in content only");
    lexicalReturns(["m-1"]);

    const results = await searchConversations("flux capacitor");

    expect(searchMessageIdsLexicalMock).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.conversationId)).toEqual([conv.id]);
    expect(results[0]!.matchingMessages.map((m) => m.messageId)).toEqual([
      "m-1",
    ]);
  });

  test("returns title matches only until the backfill completion checkpoint is set", async () => {
    // On an upgraded instance the historical messages are indexed by a
    // background backfill. Until it drains, the lexical collection is only
    // partially populated and a read would silently miss older content. With
    // the completion checkpoint UNSET, the index must not be consulted at
    // all; only titles can match.
    deleteMemoryCheckpoint(LEXICAL_BACKFILL_COMPLETE_KEY);
    const contentOnly = createConversation("Notes");
    insertMessage("m-1", contentOnly.id, "flux capacitor in content only");
    const titleMatch = createConversation("Flux capacitor planning");
    lexicalReturns(["m-1"]);

    const results = await searchConversations("flux capacitor");

    expect(searchMessageIdsLexicalMock).not.toHaveBeenCalled();
    expect(results.map((r) => r.conversationId)).toEqual([titleMatch.id]);
    expect(results[0]!.matchingMessages).toEqual([]);
  });

  test("includes a surfaced background conversation via lexical candidates", async () => {
    // Surfacing flips a background conversation into the visible listing set,
    // so its content matches must surface like any standard conversation's.
    const surfaced = createConversation({
      title: "bg-run",
      conversationType: "background",
    });
    rawRun(
      "test:setSurfaced",
      "UPDATE conversations SET surfaced_at = ? WHERE id = ?",
      Date.now(),
      surfaced.id,
    );
    insertMessage("sb-1", surfaced.id, "flux capacitor surfaced background");

    lexicalReturns(["sb-1"]);

    const results = await searchConversations("flux capacitor");

    expect(results.map((r) => r.conversationId)).toEqual([surfaced.id]);
    expect(results[0]!.matchingMessages.map((m) => m.messageId)).toEqual([
      "sb-1",
    ]);
  });

  test("non-tokenizable queries return title matches only, without hitting the index", async () => {
    // Single-char / non-ASCII queries produce no tokens, so neither FTS nor the
    // sparse encoder yields terms. Content matching is index-only, so only the
    // title LIKE arm can match such queries.
    const contentOnly = createConversation("Symbols");
    insertMessage("s-1", contentOnly.id, "review the C§ draft");
    const titleMatch = createConversation("C§ symbol reference");

    const results = await searchConversations("C§");

    expect(searchMessageIdsLexicalMock).not.toHaveBeenCalled();
    expect(results.map((r) => r.conversationId)).toEqual([titleMatch.id]);
    expect(results[0]!.matchingMessages).toEqual([]);
  });

  test("returns [] when the index yields no candidates and nothing matches by title", async () => {
    const conv = createConversation("Unrelated");
    insertMessage("u-1", conv.id, "totally different content");

    lexicalReturns([]);

    expect(await searchConversations("flux capacitor")).toEqual([]);
  });
});

await initializeDb();

function setConversationTypeDirect(conversationId: string, type: string): void {
  const db = getDb();
  db.update(conversations)
    .set({ conversationType: type })
    .where(eq(conversations.id, conversationId))
    .run();
}

describe("buildExcerpt", () => {
  test("does not expose external_content tags for legacy plain-string rows", () => {
    const excerpt = buildExcerpt(
      '<external_content source="slack">\nSearchable Slack text\n</external_content>',
      "external_content",
    );

    expect(excerpt).toBe("Searchable Slack text");
    expect(excerpt).not.toContain("<external_content");
    expect(excerpt).not.toContain("</external_content>");
  });

  test("does not expose external_content tags for legacy text block rows", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "text",
          text: '<external_content source="slack">\nSearchable block text\n</external_content>',
        },
      ]),
      "external_content",
    );

    expect(excerpt).toBe("Searchable block text");
    expect(excerpt).not.toContain("<external_content");
    expect(excerpt).not.toContain("</external_content>");
  });

  test("extracts thinking text instead of returning raw JSON", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "thinking",
          thinking: "A casual greeting, likely a reply to my earlier message",
          signature: "sig",
        },
      ]),
      "greeting",
    );

    expect(excerpt).toContain("casual greeting");
    expect(excerpt).not.toContain('[{"type"');
  });

  test("falls back to legible text when the query only matches JSON structure", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        { type: "thinking", thinking: "Plain reasoning text", signature: "s" },
      ]),
      "thinking",
    );

    expect(excerpt).toBe("Plain reasoning text");
  });

  test("extracts string-form tool_result content", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content: "Command output line",
        },
      ]),
      "output",
    );

    expect(excerpt).toBe("Command output line");
  });

  test("does not expose external_content tags for string-form tool_result content", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content:
            '<external_content source="slack">\nSearchable Slack text\n</external_content>',
        },
      ]),
      "Slack",
    );

    expect(excerpt).toContain("Searchable Slack text");
    expect(excerpt).not.toContain("<external_content");
  });

  test("extracts file block extracted_text", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "file",
          source: { type: "url", url: "https://example.com/report.pdf" },
          extracted_text: "Quarterly revenue grew nine percent",
        },
      ]),
      "revenue",
    );

    expect(excerpt).toBe("Quarterly revenue grew nine percent");
  });

  test("still extracts array-form tool_result inner text", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content: [{ type: "text", text: "Inner tool text" }],
        },
      ]),
      "Inner",
    );

    expect(excerpt).toBe("Inner tool text");
  });

  test("centers the excerpt on a token match when the query is not contiguous", () => {
    const filler = "start padding ".repeat(25);
    const excerpt = buildExcerpt(
      JSON.stringify([
        { type: "text", text: `${filler}alpha and shortly after beta appear` },
      ]),
      "alpha beta",
    );

    expect(excerpt).toContain("alpha");
    expect(excerpt).toContain("beta");
    expect(excerpt.startsWith("…")).toBe(true);
  });

  test("keeps the match near the front of the display excerpt", () => {
    const prefix = "p".repeat(200);
    const excerpt = buildExcerpt(
      JSON.stringify([{ type: "text", text: `${prefix} alpha trailing text` }]),
      "alpha",
    );

    const alphaIndex = excerpt.indexOf("alpha");
    expect(alphaIndex).toBeGreaterThan(0);
    expect(alphaIndex).toBeLessThanOrEqual(32);
  });

  test("whole-query matches also respect tokenizer boundaries", () => {
    const filler = "party planning notes ".repeat(10);
    const excerpt = buildExcerpt(
      JSON.stringify([{ type: "text", text: `${filler}art supplies list` }]),
      "art",
    );

    expect(excerpt).toContain("art supplies");
  });

  test("ignores token substrings inside larger words when centering", () => {
    const filler = "party planning notes ".repeat(10);
    const excerpt = buildExcerpt(
      JSON.stringify([{ type: "text", text: `${filler}alpha appears here` }]),
      "alpha art",
    );

    expect(excerpt).toContain("alpha");
  });

  test("keeps the excerpt window aligned when lowercasing changes string length", () => {
    const prefix = "İ".repeat(120);
    const excerpt = buildExcerpt(
      JSON.stringify([
        { type: "text", text: `${prefix} alpha and beta follow` },
      ]),
      "alpha beta",
    );

    expect(excerpt).toContain("alpha");
    expect(excerpt).toContain("beta");
  });

  test("returns an empty excerpt for messages with no legible text", () => {
    const excerpt = buildExcerpt(
      JSON.stringify([
        { type: "tool_use", id: "toolu_01", name: "bash", input: {} },
      ]),
      "bash",
    );

    expect(excerpt).toBe("");
  });

  test("returns an empty excerpt for non-block JSON objects", () => {
    expect(buildExcerpt('{"foo":"bar"}', "foo")).toBe("");
  });

  test("returns an empty excerpt for unresolved content refs", () => {
    const excerpt = buildExcerpt(
      JSON.stringify({ ref: "conversations/missing-conv/msg-1.jsonl" }),
      "anything",
    );

    expect(excerpt).toBe("");
  });

  test("folds and extracts text for resolvable content refs", () => {
    const ref = "conversations/excerpt-test/msg-1.jsonl";
    const absPath = resolveContentRefPath(ref);
    expect(absPath).not.toBeNull();
    appendContentDeltas(absPath!, [
      {
        i: 0,
        seq: 1,
        block: { type: "text", text: "Folded delta text about pandas" },
      },
    ]);

    const excerpt = buildExcerpt(JSON.stringify({ ref }), "pandas");

    expect(excerpt).toBe("Folded delta text about pandas");
  });
});

describe("buildRecallEvidenceExcerpt", () => {
  test("preserves external_content boundaries for legacy plain-string rows", () => {
    const excerpt = buildRecallEvidenceExcerpt(
      '<external_content source="slack" origin="@alice">\nSearchable Slack text\n</external_content>',
      "Slack",
    );

    expect(excerpt).toBe(
      '<external_content source="slack" origin="@alice">\nSearchable Slack text\n</external_content>',
    );
  });

  test("preserves external_content boundaries for legacy text block rows", () => {
    const excerpt = buildRecallEvidenceExcerpt(
      JSON.stringify([
        {
          type: "text",
          text: '<external_content source="slack">\nSearchable block text\n</external_content>',
        },
      ]),
      "block",
    );

    expect(excerpt).toBe(
      '<external_content source="slack">\nSearchable block text\n</external_content>',
    );
  });

  test("preserves external_content boundaries when joined with other text blocks", () => {
    const excerpt = buildRecallEvidenceExcerpt(
      JSON.stringify([
        {
          type: "text",
          text: '<external_content source="slack">\nSearchable block text\n</external_content>',
        },
        {
          type: "text",
          text: "Local follow-up text.",
        },
      ]),
      "block",
    );

    expect(excerpt).toBe(
      '<external_content source="slack">\nSearchable block text\n</external_content> Local follow-up text.',
    );
  });

  test("does not unwrap malformed or mixed external_content text", () => {
    const malformed =
      '<external_content source="slack">Malformed Slack text</external_content>';
    const mixed =
      'prefix <external_content source="slack">\nMixed Slack text\n</external_content>';

    expect(buildRecallEvidenceExcerpt(malformed, "Slack")).toBe(malformed);
    expect(buildRecallEvidenceExcerpt(mixed, "Slack")).toBe(
      'prefix <external_content source="slack"> Mixed Slack text </external_content>',
    );
  });

  test("extracts thinking text for recall evidence", () => {
    const excerpt = buildRecallEvidenceExcerpt(
      JSON.stringify([
        {
          type: "thinking",
          thinking: "Recall reasoning detail",
          signature: "s",
        },
      ]),
      "reasoning",
    );

    expect(excerpt).toBe("Recall reasoning detail");
  });

  test("preserves external_content boundaries for string-form tool_result content", () => {
    const excerpt = buildRecallEvidenceExcerpt(
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content:
            '<external_content source="slack">\nSearchable Slack text\n</external_content>',
        },
      ]),
      "Slack",
    );

    expect(excerpt).toBe(
      '<external_content source="slack">\nSearchable Slack text\n</external_content>',
    );
  });

  test("keeps the wide leading window for recall evidence", () => {
    const prefix = "p".repeat(200);
    const excerpt = buildRecallEvidenceExcerpt(
      JSON.stringify([{ type: "text", text: `${prefix} alpha trailing text` }]),
      "alpha",
    );

    expect(excerpt.indexOf("alpha")).toBeGreaterThan(50);
  });

  test("keeps the raw fallback for messages with no legible text", () => {
    const raw = JSON.stringify([
      { type: "tool_use", id: "toolu_01", name: "bash", input: {} },
    ]);

    const excerpt = buildRecallEvidenceExcerpt(raw, "bash");

    expect(excerpt).toContain("tool_use");
  });
});

describe("countConversations", () => {
  beforeEach(() => {
    resetTables();
  });

  test("excludes 'private', 'background', and 'scheduled' rows from the foreground count", () => {
    createConversation("foreground-1");
    createConversation("foreground-2");

    const priv = createConversation("private-1");
    setConversationTypeDirect(priv.id, "private");

    createConversation({ title: "bg-1", conversationType: "background" });
    createConversation({ title: "sched-1", conversationType: "scheduled" });

    expect(countConversations()).toBe(2);
  });

  test("background-only count excludes private rows", () => {
    createConversation("foreground-1");
    createConversation({ title: "bg-1", conversationType: "background" });
    createConversation({ title: "sched-1", conversationType: "scheduled" });

    const priv = createConversation("private-1");
    setConversationTypeDirect(priv.id, "private");

    expect(countConversations({ conversationType: "background" })).toBe(2);
  });

  test("includes standard conversations with group_id system:background in background count", () => {
    // GIVEN a standard conversation routed to system:background (e.g. heartbeat)
    createConversation({
      title: "heartbeat-1",
      source: "heartbeat",
      groupId: "system:background",
    });

    // AND a regular foreground conversation
    createConversation("foreground-1");

    // WHEN counting background conversations
    const bgCount = countConversations({ conversationType: "background" });

    // THEN the heartbeat conversation is included
    expect(bgCount).toBe(1);

    // AND excluded from the foreground count
    expect(countConversations({ conversationType: "standard" })).toBe(1);
  });

  test("excludes standard conversations with group_id system:background from foreground count", () => {
    // GIVEN two foreground conversations and one heartbeat
    createConversation("foreground-1");
    createConversation("foreground-2");
    createConversation({
      title: "heartbeat-1",
      source: "heartbeat",
      groupId: "system:background",
    });

    // WHEN counting foreground conversations
    // THEN the heartbeat is excluded
    expect(countConversations({ conversationType: "standard" })).toBe(2);
  });

  test('"scheduled" count returns only scheduled rows', () => {
    // GIVEN one scheduled, one background, and one foreground conversation
    createConversation({ title: "sched-1", conversationType: "scheduled" });
    createConversation({ title: "bg-1", conversationType: "background" });
    createConversation("foreground-1");

    // WHEN counting scheduled conversations
    // THEN only the scheduled row is counted (background is excluded)
    expect(countConversations({ conversationType: "scheduled" })).toBe(1);
  });

  describe("archiveStatus", () => {
    test("defaults to active — archived rows are excluded from the count", () => {
      // GIVEN one live and one archived foreground conversation
      createConversation("live-1");
      const archived = createConversation("archived-1");
      rawRun(
        "test:archiveConversation",
        "UPDATE conversations SET archived_at = ? WHERE id = ?",
        Date.now(),
        archived.id,
      );

      expect(countConversations()).toBe(1);
    });

    test('archiveStatus "archived" returns the archived count only', () => {
      createConversation("live-1");
      const a1 = createConversation("archived-1");
      const a2 = createConversation("archived-2");
      rawRun(
        "test:archiveConversations",
        "UPDATE conversations SET archived_at = ? WHERE id IN (?, ?)",
        Date.now(),
        a1.id,
        a2.id,
      );

      expect(
        countConversations({
          conversationType: "standard",
          archiveStatus: "archived",
        }),
      ).toBe(2);
    });

    test('archiveStatus "all" returns both', () => {
      createConversation("live-1");
      const archived = createConversation("archived-1");
      rawRun(
        "test:archiveConversation",
        "UPDATE conversations SET archived_at = ? WHERE id = ?",
        Date.now(),
        archived.id,
      );

      expect(
        countConversations({
          conversationType: "standard",
          archiveStatus: "all",
        }),
      ).toBe(2);
    });
  });
});

describe("listConversations", () => {
  beforeEach(() => {
    resetTables();
  });

  test("background fetch includes conversations with group_id system:background regardless of conversationType", () => {
    // GIVEN a heartbeat conversation (conversationType standard, group_id system:background)
    createConversation({
      title: "heartbeat-1",
      source: "heartbeat",
      groupId: "system:background",
    });

    // AND a real background conversation
    createConversation({ title: "bg-1", conversationType: "background" });

    // AND a foreground conversation
    createConversation("foreground-1");

    // WHEN listing background conversations
    const bgList = listConversations({
      limit: 100,
      conversationType: "background",
    });

    // THEN both background and heartbeat conversations are returned
    expect(bgList).toHaveLength(2);
    const titles = bgList.map((c) => c.title);
    expect(titles).toContain("heartbeat-1");
    expect(titles).toContain("bg-1");
  });

  test("foreground fetch excludes conversations with group_id system:background", () => {
    // GIVEN a heartbeat conversation (conversationType standard, group_id system:background)
    createConversation({
      title: "heartbeat-1",
      source: "heartbeat",
      groupId: "system:background",
    });

    // AND a foreground conversation
    createConversation("foreground-1");

    // WHEN listing foreground conversations
    const fgList = listConversations({
      limit: 100,
      conversationType: "standard",
    });

    // THEN only the foreground conversation is returned
    expect(fgList).toHaveLength(1);
    expect(fgList[0]!.title).toBe("foreground-1");
  });

  test("conversations with group_id system:scheduled are included in background fetch", () => {
    // GIVEN a conversation with group_id system:scheduled but conversationType standard
    const conv = createConversation("schedule-routed");
    rawRun(
      "test:setGroupScheduled",
      "UPDATE conversations SET group_id = 'system:scheduled' WHERE id = ?",
      conv.id,
    );

    // WHEN listing background conversations
    const bgList = listConversations({
      limit: 100,
      conversationType: "background",
    });

    // THEN it appears in the background list
    expect(bgList).toHaveLength(1);
    expect(bgList[0]!.title).toBe("schedule-routed");

    // AND not in the foreground list
    const fgList = listConversations({
      limit: 100,
      conversationType: "standard",
    });
    expect(fgList).toHaveLength(0);
  });

  test('"scheduled" fetch returns only scheduled rows and excludes plain background', () => {
    // GIVEN a scheduled conversation, a background conversation, and a foreground one
    createConversation({ title: "sched-1", conversationType: "scheduled" });
    createConversation({ title: "bg-1", conversationType: "background" });
    createConversation("foreground-1");

    // WHEN listing scheduled conversations
    const scheduledList = listConversations({
      limit: 100,
      conversationType: "scheduled",
    });

    // THEN only the scheduled conversation is returned
    expect(scheduledList).toHaveLength(1);
    expect(scheduledList[0]!.title).toBe("sched-1");
  });

  test('"scheduled" fetch includes standard rows routed to group_id system:scheduled but not system:background', () => {
    // GIVEN a standard conversation routed to system:scheduled
    const scheduledRouted = createConversation("schedule-routed");
    rawRun(
      "test:setGroupScheduled",
      "UPDATE conversations SET group_id = 'system:scheduled' WHERE id = ?",
      scheduledRouted.id,
    );

    // AND a standard conversation routed to system:background
    const backgroundRouted = createConversation("background-routed");
    rawRun(
      "test:setGroupBackground",
      "UPDATE conversations SET group_id = 'system:background' WHERE id = ?",
      backgroundRouted.id,
    );

    // WHEN listing scheduled conversations
    const scheduledList = listConversations({
      limit: 100,
      conversationType: "scheduled",
    });

    // THEN only the system:scheduled row appears
    expect(scheduledList).toHaveLength(1);
    expect(scheduledList[0]!.title).toBe("schedule-routed");
  });

  test('"scheduled" fetch excludes subagent runs', () => {
    // GIVEN a scheduled conversation produced by a subagent
    createConversation({
      title: "subagent-sched",
      conversationType: "scheduled",
      source: "subagent",
    });

    // WHEN listing scheduled conversations
    const scheduledList = listConversations({
      limit: 100,
      conversationType: "scheduled",
    });

    // THEN the subagent run is excluded
    expect(scheduledList).toHaveLength(0);
  });

  describe("archiveStatus", () => {
    test("defaults to active — archived rows are excluded", () => {
      // GIVEN a live conversation and an archived one
      createConversation("live-1");
      const archived = createConversation("archived-1");
      rawRun(
        "test:archiveConversation",
        "UPDATE conversations SET archived_at = ? WHERE id = ?",
        Date.now(),
        archived.id,
      );

      // WHEN listing without an explicit archiveStatus
      const rows = listConversations({
        limit: 100,
        conversationType: "standard",
      });

      // THEN only the live conversation appears
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe("live-1");
    });

    test('archiveStatus "archived" returns only archived rows', () => {
      // GIVEN a live conversation and an archived one
      createConversation("live-1");
      const archived = createConversation("archived-1");
      rawRun(
        "test:archiveConversation",
        "UPDATE conversations SET archived_at = ? WHERE id = ?",
        Date.now(),
        archived.id,
      );

      // WHEN listing with archiveStatus "archived"
      const rows = listConversations({
        limit: 100,
        conversationType: "standard",
        archiveStatus: "archived",
      });

      // THEN only the archived conversation appears
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe("archived-1");
    });

    test('archiveStatus "all" returns both active and archived rows', () => {
      // GIVEN a live conversation and an archived one
      createConversation("live-1");
      const archived = createConversation("archived-1");
      rawRun(
        "test:archiveConversation",
        "UPDATE conversations SET archived_at = ? WHERE id = ?",
        Date.now(),
        archived.id,
      );

      // WHEN listing with archiveStatus "all"
      const rows = listConversations({
        limit: 100,
        conversationType: "standard",
        archiveStatus: "all",
      });

      // THEN both conversations appear
      expect(rows).toHaveLength(2);
      const titles = rows.map((c) => c.title);
      expect(titles).toContain("live-1");
      expect(titles).toContain("archived-1");
    });

    test('archiveStatus "archived" composes with background-only', () => {
      // GIVEN an archived background conversation and an archived foreground one
      const archivedBg = createConversation({
        title: "archived-bg",
        conversationType: "background",
      });
      const archivedFg = createConversation("archived-fg");
      rawRun(
        "test:archiveConversations",
        "UPDATE conversations SET archived_at = ? WHERE id IN (?, ?)",
        Date.now(),
        archivedBg.id,
        archivedFg.id,
      );

      // WHEN listing archived background conversations
      const rows = listConversations({
        limit: 100,
        conversationType: "background",
        archiveStatus: "archived",
      });

      // THEN only the archived background row appears
      expect(rows).toHaveLength(1);
      expect(rows[0]!.title).toBe("archived-bg");
    });
  });
});

describe("listConversationsBySource", () => {
  beforeEach(() => {
    resetTables();
  });

  test("returns only conversations whose source matches exactly", () => {
    createConversation({
      title: "consol-1",
      source: "memory_v2_consolidation",
    });
    createConversation({
      title: "consol-2",
      source: "memory_v2_consolidation",
    });
    createConversation({ title: "heartbeat-1", source: "heartbeat" });
    createConversation({ title: "user-1", source: "user" });

    const results = listConversationsBySource("memory_v2_consolidation");

    expect(results).toHaveLength(2);
    expect(results.map((r) => r.title).sort()).toEqual([
      "consol-1",
      "consol-2",
    ]);
  });

  test("orders by createdAt descending", () => {
    const a = createConversation({
      title: "a",
      source: "memory_v2_consolidation",
    });
    const b = createConversation({
      title: "b",
      source: "memory_v2_consolidation",
    });
    const c = createConversation({
      title: "c",
      source: "memory_v2_consolidation",
    });
    // Force distinct createdAt regardless of ms-clock granularity.
    rawRun(
      "test:setCreatedAt",
      "UPDATE conversations SET created_at = ? WHERE id = ?",
      1000,
      a.id,
    );
    rawRun(
      "test:setCreatedAt",
      "UPDATE conversations SET created_at = ? WHERE id = ?",
      3000,
      b.id,
    );
    rawRun(
      "test:setCreatedAt",
      "UPDATE conversations SET created_at = ? WHERE id = ?",
      2000,
      c.id,
    );

    const results = listConversationsBySource("memory_v2_consolidation");

    expect(results.map((r) => r.id)).toEqual([b.id, c.id, a.id]);
  });

  test("honors the limit parameter", () => {
    for (let i = 0; i < 5; i++) {
      createConversation({
        title: `consol-${i}`,
        source: "memory_v2_consolidation",
      });
    }

    const results = listConversationsBySource("memory_v2_consolidation", 3);

    expect(results).toHaveLength(3);
  });

  test("includes archived rows by default", () => {
    const conv = createConversation({
      title: "archived",
      source: "memory_v2_consolidation",
    });
    rawRun(
      "test:archiveConversation",
      "UPDATE conversations SET archived_at = ? WHERE id = ?",
      Date.now(),
      conv.id,
    );

    const results = listConversationsBySource("memory_v2_consolidation");

    expect(results).toHaveLength(1);
    expect(results[0]!.archivedAt).not.toBeNull();
  });

  test("excludes archived rows when includeArchived is false", () => {
    const archived = createConversation({
      title: "archived",
      source: "memory_v2_consolidation",
    });
    createConversation({ title: "live", source: "memory_v2_consolidation" });
    rawRun(
      "test:archiveConversation",
      "UPDATE conversations SET archived_at = ? WHERE id = ?",
      Date.now(),
      archived.id,
    );

    const results = listConversationsBySource("memory_v2_consolidation", 20, {
      includeArchived: false,
    });

    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe("live");
  });

  test("does not apply the subagent-exclusion that listConversations does", () => {
    // The defensive `source != 'subagent'` carve-out in listConversations is
    // a foreground/background bucketing concern. A caller asking for the
    // exact `subagent` source via this query gets exactly that.
    createConversation({ title: "sub-1", source: "subagent" });

    const results = listConversationsBySource("subagent");

    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe("sub-1");
  });
});

// Content-arm (lexical candidate) surfacing behavior is covered in
// `persistence/__tests__/conversation-queries-search.test.ts`, which mocks the
// lexical index; this suite covers the title arm's surfacing rules.
describe("searchConversations · surfaced conversations", () => {
  beforeEach(() => {
    resetTables();
  });

  function setSurfaced(conversationId: string): void {
    rawRun(
      "test:setSurfaced",
      "UPDATE conversations SET surfaced_at = ? WHERE id = ?",
      Date.now(),
      conversationId,
    );
  }

  test("a surfaced background conversation is found by title search", async () => {
    const surfaced = createConversation({
      title: "Quarterly metrics rollup",
      conversationType: "background",
    });
    setSurfaced(surfaced.id);

    const results = await searchConversations("Quarterly metrics");

    expect(results.map((r) => r.conversationId)).toEqual([surfaced.id]);
  });

  test("a non-surfaced background conversation stays excluded from title search", async () => {
    createConversation({
      title: "Quarterly metrics rollup",
      conversationType: "background",
    });

    expect(await searchConversations("Quarterly metrics")).toEqual([]);
  });

  test("private conversations are never included, even with surfaced_at set", async () => {
    const priv = createConversation("Quarterly metrics rollup");
    setConversationTypeDirect(priv.id, "private");
    setSurfaced(priv.id);

    expect(await searchConversations("Quarterly metrics")).toEqual([]);
  });

  test("surfaced subagent runs stay excluded from title search", async () => {
    const subagent = createConversation({
      title: "Quarterly metrics rollup",
      conversationType: "background",
      source: "subagent",
    });
    setSurfaced(subagent.id);

    expect(await searchConversations("Quarterly metrics")).toEqual([]);
  });
});

describe("listPinnedConversations · surfaced conversations", () => {
  beforeEach(() => {
    resetTables();
  });

  function setSurfaced(conversationId: string): void {
    rawRun(
      "test:setSurfaced",
      "UPDATE conversations SET surfaced_at = ? WHERE id = ?",
      Date.now(),
      conversationId,
    );
  }

  function setPinned(conversationId: string): void {
    rawRun(
      "test:setPinned",
      "UPDATE conversations SET is_pinned = 1 WHERE id = ?",
      conversationId,
    );
  }

  test("a pinned surfaced background conversation is returned", () => {
    const surfaced = createConversation({
      title: "bg-pinned-surfaced",
      conversationType: "background",
    });
    setSurfaced(surfaced.id);
    setPinned(surfaced.id);

    const results = listPinnedConversations();

    expect(results.map((r) => r.id)).toEqual([surfaced.id]);
  });

  test("a pinned non-surfaced background conversation stays excluded", () => {
    const background = createConversation({
      title: "bg-pinned-hidden",
      conversationType: "background",
    });
    setPinned(background.id);

    expect(listPinnedConversations()).toEqual([]);
  });

  test("pinned private conversations are never included, even with surfaced_at set", () => {
    const priv = createConversation("private-pinned");
    setConversationTypeDirect(priv.id, "private");
    setSurfaced(priv.id);
    setPinned(priv.id);

    expect(listPinnedConversations()).toEqual([]);
  });

  test("pinned surfaced subagent runs stay excluded", () => {
    const subagent = createConversation({
      title: "subagent-pinned",
      conversationType: "background",
      source: "subagent",
    });
    setSurfaced(subagent.id);
    setPinned(subagent.id);

    expect(listPinnedConversations()).toEqual([]);
  });
});

describe("getMessageRoleStatsByConversation", () => {
  beforeEach(() => {
    resetTables();
  });

  function insertMessage(
    conversationId: string,
    role: string,
    createdAt: number,
  ): void {
    rawRun(
      "test:insertMessage",
      "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
      `msg-${conversationId}-${role}-${createdAt}`,
      conversationId,
      role,
      "x",
      createdAt,
    );
  }

  test("returns empty map for empty input", () => {
    const result = getMessageRoleStatsByConversation([]);
    expect(result.size).toBe(0);
  });

  test("returns empty map when conversations exist but no matching role", () => {
    const a = createConversation("a");
    insertMessage(a.id, "user", 1000);

    const result = getMessageRoleStatsByConversation([a.id], "assistant");

    expect(result.size).toBe(0);
  });

  test("counts assistant messages and returns max createdAt", () => {
    const a = createConversation("a");
    insertMessage(a.id, "user", 1000);
    insertMessage(a.id, "assistant", 1500);
    insertMessage(a.id, "assistant", 2500);
    insertMessage(a.id, "assistant", 2000);

    const result = getMessageRoleStatsByConversation([a.id], "assistant");

    expect(result.size).toBe(1);
    expect(result.get(a.id)).toEqual({ count: 3, lastAt: 2500 });
  });

  test("does not count messages from other roles", () => {
    const a = createConversation("a");
    insertMessage(a.id, "user", 1000);
    insertMessage(a.id, "user", 2000);
    insertMessage(a.id, "system", 1500);
    insertMessage(a.id, "assistant", 3000);

    const result = getMessageRoleStatsByConversation([a.id], "assistant");

    expect(result.get(a.id)).toEqual({ count: 1, lastAt: 3000 });
  });

  test("scopes to the supplied conversation ids", () => {
    const a = createConversation("a");
    const b = createConversation("b");
    insertMessage(a.id, "assistant", 1000);
    insertMessage(b.id, "assistant", 2000);

    const result = getMessageRoleStatsByConversation([a.id], "assistant");

    expect(result.size).toBe(1);
    expect(result.has(a.id)).toBe(true);
    expect(result.has(b.id)).toBe(false);
  });

  test("aggregates per-conversation across many ids in a single query", () => {
    const a = createConversation("a");
    const b = createConversation("b");
    const c = createConversation("c");
    insertMessage(a.id, "assistant", 1000);
    insertMessage(a.id, "assistant", 1500);
    insertMessage(b.id, "assistant", 2000);
    // c has no assistant messages → absent from the result.

    const result = getMessageRoleStatsByConversation(
      [a.id, b.id, c.id],
      "assistant",
    );

    expect(result.size).toBe(2);
    expect(result.get(a.id)).toEqual({ count: 2, lastAt: 1500 });
    expect(result.get(b.id)).toEqual({ count: 1, lastAt: 2000 });
    expect(result.has(c.id)).toBe(false);
  });

  test("role parameter selects the counted role (defaults to assistant)", () => {
    const a = createConversation("a");
    insertMessage(a.id, "user", 1000);
    insertMessage(a.id, "user", 2000);
    insertMessage(a.id, "assistant", 1500);

    const assistants = getMessageRoleStatsByConversation([a.id]);
    expect(assistants.get(a.id)).toEqual({ count: 1, lastAt: 1500 });

    const users = getMessageRoleStatsByConversation([a.id], "user");
    expect(users.get(a.id)).toEqual({ count: 2, lastAt: 2000 });
  });
});

await initializeDb();
ensureGroupMigration();

/**
 * Every conversation list orders by recency, pinned and custom groups
 * included.
 *
 * `display_order` is a live column and some rows carry a value in it, so
 * "nothing writes it" is not enough to make the order consistent: a read that
 * consulted it would serve those rows in an arrangement no user can change,
 * while every other surface shows recency.
 *
 * Each test sets `display_order` to contradict recency, so a read that
 * consults it fails here rather than passing by coincidence.
 */
describe("conversation list ordering ignores display_order", () => {
  beforeEach(() => {
    const raw = getSqlite();
    raw.run("DELETE FROM conversations");
    raw.run("DELETE FROM conversation_groups WHERE is_system_group = 0");
  });

  /** Give a row a `display_order` and a recency stamp that disagree. */
  function arrange(id: string, displayOrder: number, lastMessageAt: number) {
    getSqlite().run(
      "UPDATE conversations SET display_order = ?, last_message_at = ? WHERE id = ?",
      [displayOrder, lastMessageAt, id],
    );
  }

  test("a custom group orders by recency, ignoring display_order", () => {
    const groupId = createGroup("Briefs").id;
    createConversation({ id: "conv-old", source: "user", groupId });
    createConversation({ id: "conv-new", source: "user", groupId });
    // `display_order` says old-then-new; recency says the opposite.
    arrange("conv-old", 0, 1_000);
    arrange("conv-new", 1, 9_000);

    expect(listConversations({ groupId }).map((c) => c.id)).toEqual([
      "conv-new",
      "conv-old",
    ]);
  });

  test("the pinned group orders by recency, ignoring display_order", () => {
    createConversation({
      id: "pin-old",
      source: "user",
      groupId: "system:pinned",
    });
    createConversation({
      id: "pin-new",
      source: "user",
      groupId: "system:pinned",
    });
    arrange("pin-old", 0, 1_000);
    arrange("pin-new", 1, 9_000);

    expect(
      listConversations({ groupId: "system:pinned" }).map((c) => c.id),
    ).toEqual(["pin-new", "pin-old"]);
  });

  /* The page-one pinned injection reads through its own query, so it needs
     the same guarantee: one section must not have two orderings depending on
     which read served it. */
  test("listPinnedConversations orders by recency too", () => {
    createConversation({
      id: "pin-old",
      source: "user",
      groupId: "system:pinned",
    });
    createConversation({
      id: "pin-new",
      source: "user",
      groupId: "system:pinned",
    });
    getSqlite().run("UPDATE conversations SET is_pinned = 1");
    arrange("pin-old", 0, 1_000);
    arrange("pin-new", 1, 9_000);

    expect(listPinnedConversations().map((c) => c.id)).toEqual([
      "pin-new",
      "pin-old",
    ]);
  });
});

await initializeDb();
ensureGroupMigration();

/**
 * `originChannel` is what lets each sidebar channel card fetch its own rows,
 * and what lets the Chats card ask for the ones no channel claimed.
 *
 * The asymmetry under test: `origin_channel` is deliberately NULL at insert so
 * an inbound message can claim the conversation for its channel, and migration
 * 288 settles the unclaimed ones to 'cadet' at daemon startup. So NULL means
 * "not yet attributed", and between one boot and the next it is what most rows
 * carry. Reading `cadet` strictly would leave every one of them in no section
 * at all: not native, not any channel.
 */
describe("listConversations originChannel filter", () => {
  beforeEach(() => {
    getDb().delete(conversations).run();
  });

  /** Set `origin_channel` directly; `createConversation` leaves it unset. */
  function stamp(id: string, originChannel: string | null): void {
    getDb()
      .update(conversations)
      .set({ originChannel })
      .where(eq(conversations.id, id))
      .run();
  }

  function listedIds(originChannel: string): string[] {
    return listConversations({ originChannel }).map((c) => c.id);
  }

  test("cadet matches rows that were never attributed", () => {
    createConversation({ id: "conv-unattributed", source: "user" });
    stamp("conv-unattributed", null);

    expect(listedIds("cadet")).toEqual(["conv-unattributed"]);
  });

  test("cadet matches rows explicitly stamped cadet", () => {
    createConversation({ id: "conv-native", source: "user" });
    stamp("conv-native", "cadet");

    expect(listedIds("cadet")).toEqual(["conv-native"]);
  });

  /* The whole point: an unattributed row and a stamped native row are the same
     section. Asserting both are returned together, rather than each alone,
     is what fails if the predicate goes back to a strict equality. */
  test("cadet returns unattributed and stamped rows together", () => {
    createConversation({ id: "conv-native", source: "user" });
    stamp("conv-native", "cadet");
    createConversation({ id: "conv-unattributed", source: "user" });
    stamp("conv-unattributed", null);

    expect(listedIds("cadet").sort()).toEqual([
      "conv-native",
      "conv-unattributed",
    ]);
  });

  test("cadet does not claim a row belonging to a channel", () => {
    createConversation({ id: "conv-slack", source: "user" });
    stamp("conv-slack", "slack");

    expect(listedIds("cadet")).toEqual([]);
  });

  /* Only `cadet` is tolerant. A row is claimed for a channel by that channel
     alone, so there is no ambiguity for the others to absorb - and a tolerant
     `slack` would pull every unattributed row into the Slack card. */
  test("a channel matches exactly and never absorbs unattributed rows", () => {
    createConversation({ id: "conv-slack", source: "user" });
    stamp("conv-slack", "slack");
    createConversation({ id: "conv-unattributed", source: "user" });
    stamp("conv-unattributed", null);

    expect(listedIds("slack")).toEqual(["conv-slack"]);
  });
});

/**
 * Filing a background or scheduled conversation into a section the user reads
 * promotes it durably.
 *
 * Placement into Pinned or a custom group stamps `surfaced_at`, so the
 * promotion outlives the placement that caused it: taking the conversation
 * back out returns it to Recents rather than hiding it. Demotion is the
 * mirror image, and filing into `system:background` / `system:scheduled`
 * clears the stamp.
 *
 * The cases below pin both edges. Under-promoting hides a conversation the
 * user deliberately filed somewhere; over-promoting drags hidden automation
 * into the sidebar, so the "what promotion must not do" block is as
 * load-bearing as the rest.
 */

await initializeDb();

function seedRoutedBackground(title: string, type: "background" | "scheduled") {
  const conv = createConversation({ title, conversationType: type });
  rawRun(
    "test:routeToSystemBucket",
    "UPDATE conversations SET group_id = ? WHERE id = ?",
    type === "scheduled" ? "system:scheduled" : "system:background",
    conv.id,
  );
  return conv;
}

/** Titles the sidebar's standard listing would render. */
function visibleTitles(): string[] {
  return listConversations({ limit: 100 }).map((c) => c.title ?? "");
}

function titlesInGroup(groupId: string): string[] {
  return listConversations({ limit: 100, groupId }).map((c) => c.title ?? "");
}

beforeEach(() => {
  getDb().delete(conversations).run();
});

describe("pinning a background conversation", () => {
  test("shows it in Pinned", () => {
    const conv = seedRoutedBackground("bg-job", "background");
    expect(visibleTitles()).toEqual([]);

    batchSetConversationPlacement([{ id: conv.id, groupId: "system:pinned" }]);

    expect(titlesInGroup("system:pinned")).toEqual(["bg-job"]);
  });

  test("unpinning lands it in Recents rather than hiding it again", () => {
    const conv = seedRoutedBackground("bg-job", "background");
    batchSetConversationPlacement([{ id: conv.id, groupId: "system:pinned" }]);

    batchSetConversationPlacement([{ id: conv.id, groupId: "system:all" }]);

    expect(titlesInGroup("system:all")).toEqual(["bg-job"]);
  });
});

describe("filing a background conversation into a custom group", () => {
  test("shows it in that group", () => {
    const group = createGroup("Car Chat");
    const conv = seedRoutedBackground("bg-job", "background");

    batchSetConversationPlacement([{ id: conv.id, groupId: group.id }]);

    expect(titlesInGroup(group.id)).toEqual(["bg-job"]);
  });

  test("removing it from the group lands it in Recents rather than losing it", () => {
    const group = createGroup("Car Chat");
    const conv = seedRoutedBackground("bg-job", "background");
    batchSetConversationPlacement([{ id: conv.id, groupId: group.id }]);

    batchSetConversationPlacement([{ id: conv.id, groupId: "system:all" }]);

    expect(titlesInGroup("system:all")).toEqual(["bg-job"]);
    expect(visibleTitles()).toEqual(["bg-job"]);
  });

  test("applies to scheduled conversations too", () => {
    const group = createGroup("Morning Briefs");
    const conv = seedRoutedBackground("sched-job", "scheduled");

    batchSetConversationPlacement([{ id: conv.id, groupId: group.id }]);
    batchSetConversationPlacement([{ id: conv.id, groupId: "system:all" }]);

    expect(titlesInGroup("system:all")).toEqual(["sched-job"]);
  });
});

describe("what promotion must not do", () => {
  test("filing into system:background still demotes", () => {
    const conv = seedRoutedBackground("bg-job", "background");
    // Promote first, so the demotion has something to undo.
    batchSetConversationPlacement([{ id: conv.id, groupId: "system:pinned" }]);
    expect(titlesInGroup("system:pinned")).toEqual(["bg-job"]);

    batchSetConversationPlacement([
      { id: conv.id, groupId: "system:background" },
    ]);

    expect(visibleTitles()).toEqual([]);
  });

  test("a background conversation nobody placed anywhere stays hidden", () => {
    seedRoutedBackground("untouched", "background");

    expect(visibleTitles()).toEqual([]);
  });

  test("moving to system:all does not by itself promote", () => {
    // Removal is not a promotion: a row that was never filed into a section
    // the user reads must not become visible just by being moved out of its
    // system bucket.
    const conv = seedRoutedBackground("bg-job", "background");

    batchSetConversationPlacement([{ id: conv.id, groupId: "system:all" }]);

    expect(visibleTitles()).toEqual([]);
  });

  test("unpinning through the legacy isPinned path still lands in Recents", () => {
    // Old clients send `isPinned: false` with no `groupId`, and that branch
    // restores the row's original system bucket to keep its provenance. It
    // deliberately does not clear the promotion: unpinning is not a demotion,
    // so the conversation belongs in Recents afterwards, the same as the
    // modern path that sends `groupId: "system:all"`.
    //
    // The row therefore sits in `system:background` while remaining visible.
    // That is the intended split: the bucket records where the conversation
    // came from, `surfaced_at` records that the user promoted it, and only
    // an explicit demotion clears the latter.
    const conv = seedRoutedBackground("bg-job", "background");
    batchSetConversationPlacement([{ id: conv.id, groupId: "system:pinned" }]);

    batchSetConversationPlacement([{ id: conv.id, isPinned: false }]);

    expect(visibleTitles()).toEqual(["bg-job"]);
    expect(titlesInGroup("system:all")).toEqual(["bg-job"]);
  });

  test("standard conversations are not stamped as surfaced", () => {
    // They are already visible, so stamping them would leave `surfaced_at`
    // meaning nothing.
    const group = createGroup("Car Chat");
    const conv = createConversation("plain-chat");

    batchSetConversationPlacement([{ id: conv.id, groupId: group.id }]);

    const row = z
      .looseObject({ surfaced_at: z.union([z.number(), z.null()]) })
      .parse(
        getDb()
          .all(`SELECT surfaced_at FROM conversations WHERE id = '${conv.id}'`)
          .at(0),
      );
    expect(row.surfaced_at).toBeNull();
  });
});
