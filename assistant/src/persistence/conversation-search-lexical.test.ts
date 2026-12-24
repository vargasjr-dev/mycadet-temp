import { beforeEach, describe, expect, test } from "bun:test";

import { useMemoryCollection } from "../__tests__/helpers/qdrant-requests.js";
import { searchMessageIdsLexical } from "./conversation-search-lexical.js";
import { generateSparseEmbedding } from "./embeddings/embedding-backend.js";
import { initMessagesLexicalIndex } from "./embeddings/messages-lexical-index.js";

const queries: unknown[] = [];
beforeEach(() => {
  queries.length = 0;
  initMessagesLexicalIndex({ url: "http://127.0.0.1:6333" });
});
useMemoryCollection({
  query(_name, body) {
    queries.push(body);
    return {
      points: [
        { payload: { message_id: "msg-1" }, score: 0.9 },
        { payload: { message_id: "msg-2" }, score: 0.4 },
      ],
    };
  },
});
describe("searchMessageIdsLexical", () => {
  test("encodes the query and returns the index results", async () => {
    const results = await searchMessageIdsLexical("hello world", 5);

    expect(queries).toMatchObject([
      {
        using: "sparse",
        query: generateSparseEmbedding("hello world"),
        limit: 5,
      },
    ]);
    expect(results).toEqual([
      { messageId: "msg-1", score: 0.9 },
      { messageId: "msg-2", score: 0.4 },
    ]);
  });

  test("passes conversationId through to the index", async () => {
    await searchMessageIdsLexical("scoped", 3, { conversationId: "conv-xyz" });

    expect(queries).toMatchObject([
      {
        filter: {
          must: [{ key: "conversation_id", match: { value: "conv-xyz" } }],
        },
      },
    ]);
  });

  test("returns [] without querying the index for an empty-after-tokenize query", async () => {
    const results = await searchMessageIdsLexical("   ... !!! ", 5);

    expect(results).toEqual([]);
    // The empty sparse vector must never reach Qdrant.
    expect(queries).toHaveLength(0);
  });
});
