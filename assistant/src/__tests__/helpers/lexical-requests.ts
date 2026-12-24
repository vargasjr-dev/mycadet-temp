import { beforeEach } from "bun:test";

import { z } from "zod";

import {
  initMessagesLexicalIndex,
  type MessageLexicalSearchResult,
} from "../../persistence/embeddings/messages-lexical-index.js";
import { useMemoryCollection } from "./qdrant-requests.js";

const querySchema = z.looseObject({ limit: z.number(), query: z.unknown() });
export function useLexicalRequests() {
  const responses: {
    hits: MessageLexicalSearchResult[];
    unavailable: boolean;
    queries: z.infer<typeof querySchema>[];
  } = {
    hits: [],
    unavailable: false,
    queries: [],
  };
  beforeEach(() => {
    initMessagesLexicalIndex({ url: "http://127.0.0.1:6333" });
    responses.hits = [];
    responses.unavailable = false;
    responses.queries.length = 0;
  });
  useMemoryCollection({
    query(_name, body) {
      responses.queries.push(querySchema.parse(body));
      if (responses.unavailable) {
        throw new Error("qdrant unavailable");
      }
      return {
        points: responses.hits.map(({ messageId, score }) => ({
          payload: { message_id: messageId },
          score,
        })),
      };
    },
  });
  return responses;
}
export const lexicalBatch = z.object({
  points: z.array(
    z
      .object({
        payload: z.object({
          message_id: z.string(),
          conversation_id: z.string(),
          created_at: z.number(),
        }),
        vector: z.object({
          sparse: z.object({
            indices: z.array(z.number()),
            values: z.array(z.number()),
          }),
        }),
      })
      .transform(({ payload, vector }) => ({
        messageId: payload.message_id,
        conversationId: payload.conversation_id,
        createdAt: payload.created_at,
        sparse: vector.sparse,
      })),
  ),
});
