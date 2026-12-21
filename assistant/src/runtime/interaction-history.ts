import { findConversation } from "../daemon/conversation-registry.js";
import {
  appendToolExchange,
  getConversation,
  getMessageById,
  recordConversationPersistedSeq,
} from "../persistence/conversation-crud.js";
import { withSqliteRetry } from "../util/sqlite-retry.js";
import { getCurrentSeq } from "./assistant-stream-state.js";
import type { StoredInteraction } from "./plugin-interaction.js";
import { ConflictError, NotFoundError } from "./routes/errors.js";
import { publishConversationMessagesChanged } from "./sync/resource-sync-events.js";

export function requireConversation(conversationId: string) {
  if (!getConversation(conversationId)) {
    throw new NotFoundError("Conversation not found");
  }
}

export async function persistResponse(
  conversationId: string,
  requestId: string,
  { owner, request, responseMessageId: messageId }: StoredInteraction,
  accepted: boolean,
) {
  const resource = accepted && request.resource;
  const content = JSON.stringify({
    owner,
    accepted,
    ...(resource
      ? {
          resource: {
            type: resource.type,
            id: resource.id ?? requestId,
          },
        }
      : {}),
  });
  await withSqliteRetry(
    async () => {
      // A previous attempt may have committed both rows and crashed before
      // notifying clients. Retry the invalidation without appending again.
      const existing = getMessageById(messageId, conversationId);
      if (existing) {
        const result = existing.content[0];
        if (
          existing.role !== "user" ||
          result?.type !== "tool_result" ||
          result.content !== content ||
          result.tool_use_id !== requestId
        ) {
          throw new ConflictError("Response message ID is already in use");
        }
        return;
      }
      // Do not insert between a live assistant tool call and its result.
      const active = findConversation(conversationId);
      if (active?.isProcessing()) {
        await active.waitForIdle({ timeoutMs: 30000 });
        if (findConversation(conversationId)?.isProcessing()) {
          throw new ConflictError(
            "Conversation is busy. Retry to finish saving the decision.",
          );
        }
      }
      appendToolExchange(
        conversationId,
        {
          type: "tool_use",
          id: requestId,
          name: "harness_request_interaction",
          input: { owner },
        },
        messageId,
        content,
      );
    },
    { op: "appendToolExchange", context: { conversationId } },
  );
  findConversation(conversationId)?.markHistoryStale();
  recordConversationPersistedSeq(conversationId, getCurrentSeq());
  publishConversationMessagesChanged(conversationId);
}
