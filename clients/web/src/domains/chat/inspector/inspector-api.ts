import { queryOptions, useQuery } from "@tanstack/react-query";

import {
  conversationsLlmcontextGet,
  messagesByIdLlmcontextGet,
} from "@/generated/daemon/sdk.gen";
import { assertHasResponse, extractErrorMessage } from "@/utils/api-errors";
import { fetchConversationMessages } from "@/domains/chat/api/messages";

import type {
  ConversationMessage,
  LlmContextResponse,
  LLMRequestLogEntry,
  MemoryRecallLog,
  MemoryV2ActivationLog,
} from "@mycadet/assistant-api";

/**
 * Stable error code the daemon returns (in the standard `{ error: { code } }`
 * envelope) when LLM request logging is disabled (`llmRequestLogs.enabled ===
 * false`). The inspector branches on it to render an "enable logging"
 * affordance instead of a generic failure.
 */
export const LLM_REQUEST_LOGS_DISABLED_CODE = "LLM_REQUEST_LOGS_DISABLED";

export class LlmContextRequestError extends Error {
  status: number;
  /**
   * Machine-readable `error.code` from the daemon envelope when present.
   * `undefined` for network errors and responses without a coded body.
   */
  code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "LlmContextRequestError";
    this.status = status;
    this.code = code;
  }
}

/** Pull `error.code` out of the daemon's `{ error: { code, message } }` envelope. */
function extractErrorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "error" in error) {
    const inner = error.error;
    if (inner && typeof inner === "object" && "code" in inner) {
      const code = inner.code;
      if (typeof code === "string") {
        return code;
      }
    }
  }
  return undefined;
}

/** True when the failure is the daemon's "logging is disabled" signal. */
export function isLlmRequestLogsDisabledError(error: unknown): boolean {
  return (
    error instanceof LlmContextRequestError &&
    error.code === LLM_REQUEST_LOGS_DISABLED_CODE
  );
}

export function llmContextQueryOptions(
  assistantId: string | undefined,
  conversationId: string | undefined,
  messageId: string | null | undefined,
) {
  const normalizedMessageId = messageId || undefined;
  const enabled = Boolean(
    assistantId && (normalizedMessageId || conversationId),
  );
  return queryOptions({
    queryKey: [
      "assistants",
      assistantId,
      "llm-context",
      normalizedMessageId
        ? { scope: "message", messageId: normalizedMessageId }
        : { scope: "conversation", conversationId },
    ] as const,
    queryFn: async ({ signal }): Promise<LlmContextResponse> => {
      if (!assistantId) {
        throw new LlmContextRequestError(0, "Missing assistantId");
      }
      if (normalizedMessageId) {
        return await fetchMessageLlmContextOrThrow(
          assistantId,
          normalizedMessageId,
          signal,
        );
      }
      if (!conversationId) {
        throw new LlmContextRequestError(0, "Missing conversationId");
      }
      return await fetchConversationLlmContext(
        assistantId,
        conversationId,
        signal,
      );
    },
    enabled,
    staleTime: 30_000,
  });
}

export function useLlmContext(
  assistantId: string | undefined,
  conversationId: string | undefined,
  messageId?: string | null,
) {
  return useQuery(
    llmContextQueryOptions(assistantId, conversationId, messageId),
  );
}

export function useConversationMessageList(
  assistantId: string | undefined,
  conversationId: string | undefined,
) {
  const enabled = Boolean(assistantId && conversationId);
  return useQuery({
    queryKey: [
      "assistants",
      assistantId,
      "conversations",
      conversationId,
      "messages",
      "for-inspector",
    ] as const,
    queryFn: async (): Promise<ConversationMessage[]> => {
      if (!assistantId || !conversationId) {
        return [];
      }
      const snapshot = await fetchConversationMessages(
        assistantId,
        conversationId,
      );
      return snapshot?.messages ?? [];
    },
    enabled,
    staleTime: 30_000,
  });
}

/**
 * Try the conversation-scoped endpoint first. If the daemon doesn't
 * know that route (404), fall back to the per-message endpoint for
 * every message in the conversation. Exported for testing.
 */
export async function fetchConversationLlmContext(
  assistantId: string,
  conversationId: string,
  signal: AbortSignal | undefined,
): Promise<LlmContextResponse> {
  // The `{ 200: T }` shape is the documented HeyAPI pattern for
  // declaring a response type by status code. Passing a flat object as
  // the generic happens to work for *interfaces* (which don't satisfy
  // HeyAPI's `Record<string, unknown>` branch), but `z.infer`-derived
  // type aliases trip that branch and `data` collapses to the union of
  // property value types. Status-keyed form avoids the quirk and is
  // strictly more correct.
  const { data, error, response } = await conversationsLlmcontextGet({
    path: { assistant_id: assistantId },
    query: { conversationId, view: "summary" },
    signal,
    throwOnError: false,
  });

  assertHasResponse(response, error, "Failed to fetch LLM context");

  if (response.status === 404) {
    return await fetchConversationLlmContextFromPerMessage(
      assistantId,
      conversationId,
      signal,
    );
  }

  if (!response.ok) {
    const msg = extractErrorMessage(
      error,
      response,
      "Failed to load LLM context",
    );
    throw new LlmContextRequestError(
      response.status,
      msg,
      extractErrorCode(error),
    );
  }

  if (!data) {
    throw new LlmContextRequestError(
      response.status,
      "Empty response from LLM context endpoint",
    );
  }

  return data;
}

export async function fetchMessageLlmContextOrThrow(
  assistantId: string,
  messageId: string,
  signal: AbortSignal | undefined,
): Promise<LlmContextResponse> {
  const { data, error, response } = await messagesByIdLlmcontextGet({
    path: { assistant_id: assistantId, id: messageId },
    query: { view: "summary" },
    signal,
    throwOnError: false,
  });
  assertHasResponse(response, error, "Failed to fetch message LLM context");
  if (!response.ok) {
    const msg = extractErrorMessage(
      error,
      response,
      "Failed to load LLM context",
    );
    throw new LlmContextRequestError(
      response.status,
      msg,
      extractErrorCode(error),
    );
  }
  if (!data) {
    throw new LlmContextRequestError(
      response.status,
      "Empty response from message LLM context endpoint",
    );
  }
  return data;
}

async function fetchConversationLlmContextFromPerMessage(
  assistantId: string,
  conversationId: string,
  signal: AbortSignal | undefined,
): Promise<LlmContextResponse> {
  const snapshot = await fetchConversationMessages(assistantId, conversationId);
  const messages = snapshot?.messages ?? [];

  const messageIds: string[] = [];
  const seenMessageId = new Set<string>();
  for (const m of messages) {
    const id = m.id;
    if (!id || seenMessageId.has(id)) {
      continue;
    }
    seenMessageId.add(id);
    messageIds.push(id);
  }

  if (messageIds.length === 0) {
    return {
      conversationId,
      conversationKind: "user",
      conversationTotalEstimatedCostUsd: null,
      logs: [],
      memoryRecall: null,
      memoryV2Activation: null,
    };
  }

  const perMessage = await Promise.all(
    messageIds.map((messageId) =>
      fetchMessageLlmContextTolerant(assistantId, messageId, signal),
    ),
  );

  let conversationKind = "user";
  let conversationTotalEstimatedCostUsd: number | null = null;
  let memoryRecall: MemoryRecallLog | null = null;
  let memoryV2Activation: MemoryV2ActivationLog | null = null;

  const seenLogId = new Set<string>();
  const allLogs: LLMRequestLogEntry[] = [];

  for (const r of perMessage) {
    if (!r) {
      continue;
    }
    if (r.conversationKind) {
      conversationKind = r.conversationKind;
    }
    if (r.conversationTotalEstimatedCostUsd != null) {
      conversationTotalEstimatedCostUsd = r.conversationTotalEstimatedCostUsd;
    }
    if (r.memoryRecall) {
      memoryRecall = r.memoryRecall;
    }
    if (r.memoryV2Activation) {
      memoryV2Activation = r.memoryV2Activation;
    }
    for (const log of r.logs ?? []) {
      if (seenLogId.has(log.id)) {
        continue;
      }
      seenLogId.add(log.id);
      allLogs.push(log);
    }
  }

  allLogs.sort((a, b) => a.createdAt - b.createdAt);

  return {
    conversationId,
    conversationKind,
    conversationTotalEstimatedCostUsd,
    logs: allLogs,
    memoryRecall,
    memoryV2Activation,
  };
}

async function fetchMessageLlmContextTolerant(
  assistantId: string,
  messageId: string,
  signal: AbortSignal | undefined,
): Promise<LlmContextResponse | null> {
  const { data, response } = await messagesByIdLlmcontextGet({
    path: { assistant_id: assistantId, id: messageId },
    signal,
    throwOnError: false,
  });
  if (!response || !response.ok || !data) {
    return null;
  }
  return data;
}
