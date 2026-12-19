/**
 * Message operations: history retrieval, polling, sending, and attachments.
 *
 * The daemon's history-row wire contract is the canonical `ConversationMessage`
 * schema from `@mycadet/assistant-api`, consumed here alongside content
 * normalization helpers and the `postChatMessage` / `uploadChatAttachment` /
 * `deleteQueuedMessage` writes.
 */

import type {
  BackgroundToolCompletion,
  ConversationContentBlock,
  ConversationMessage,
  ConversationMessageToolCall,
  ConversationSubagentNotification,
} from "@mycadet/assistant-api";
import { parseAttachmentSummariesFromContent } from "@/domains/chat/utils/parse-attachment-summaries";
import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";
import type { DisplayMessage } from "@/domains/chat/types/types";
import type { BackgroundTaskEntry } from "@/domains/chat/background-task-store";
import {
  attachmentsDelete,
  attachmentsPost,
  messagesGet,
  messagesPost,
  messagesQueuedByIdSteerPost,
  messagesQueuedByIdDelete,
} from "@/generated/daemon/sdk.gen";
import type {
  MessagesGetData,
  MessagesGetResponse,
  MessagesPostData,
} from "@/generated/daemon/types.gen";
import { assertHasResponse, extractErrorMessage } from "@/utils/api-errors";
import {
  normalizePreChatOnboardingContext,
  type PreChatOnboardingContext,
} from "@/domains/chat/prechat";
import { mapRuntimeToDisplayMessage } from "@/domains/chat/utils/map-runtime-message";
import { pickConversationIdWireField } from "@/lib/backwards-compat/conversation-id-wire-field";
import { getClientInterfaceId } from "@/lib/client-identity";
import { getVisibleAppIdForSend } from "@/domains/chat/utils/visible-app-context";
import { getEffectiveTimezone } from "@/utils/effective-timezone";
import { detectClientOs } from "@/runtime/platform-detection";

/**
 * Subagent notification as carried by the web. The wire shape
 * (`ConversationSubagentNotification`) is enriched during history
 * reconstruction with the client-derived id of the parent assistant message
 * that spawned the subagent (see `history.ts`); those fields are not part of
 * the wire contract.
 */
export interface RuntimeSubagentNotification extends ConversationSubagentNotification {
  /** StableId of the parent assistant message that spawned this subagent. */
  parentMessageStableId?: string;
  /** Daemon UUID of the parent assistant message. Stable across reloads. */
  parentMessageId?: string;
}

/**
 * Project a history message's `backgroundToolCompletion` wire record onto the
 * `BackgroundTaskEntry` the viewer store seeds from. The `id` is preserved
 * exactly: web background-card detection keys off the spawning tool result's
 * `bg-…` id, so the seeded entry's id must equal the completion's id.
 */
export function toBackgroundTaskEntryFromCompletion(
  c: BackgroundToolCompletion,
): BackgroundTaskEntry {
  return {
    id: c.id,
    toolName: c.toolName,
    conversationId: c.conversationId,
    command: c.command,
    startedAt: c.startedAt,
    status: c.status,
    exitCode: c.exitCode,
    output: c.output,
    completedAt: c.completedAt,
  };
}

export function mapRuntimeToolCalls(
  toolCalls: ConversationMessageToolCall[],
  messageId: string,
): ChatMessageToolCall[] {
  return toolCalls.map((tc, idx) => {
    // Drop `confirmationDecision` from the spread and re-add it only when the
    // wire row actually carries one. A history row that omits it must not
    // materialize `confirmationDecision: undefined`, or reconciliation would
    // spread that over a live `"denied"`/`"timed_out"` decision set locally by
    // `confirmation-actions`.
    const { confirmationDecision, ...rest } = tc;
    return {
      ...rest,
      id: tc.id ?? `tool-history-${messageId}-${idx}`,
      ...(confirmationDecision !== undefined ? { confirmationDecision } : {}),
    };
  });
}

/**
 * Normalize a contentOrder entry from the server's string format
 * (e.g. "text:0", "tool:1", "surface:2") into the client's object format
 * ({ type, id }). Already-object entries are passed through unchanged.
 */
function normalizeContentOrderEntry(
  entry: unknown,
): { type: string; id: string } | null {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>;
    if (typeof obj.type === "string" && typeof obj.id === "string") {
      return { type: obj.type, id: obj.id };
    }
  }
  if (typeof entry === "string") {
    const colonIdx = entry.indexOf(":");
    if (colonIdx > 0) {
      return { type: entry.slice(0, colonIdx), id: entry.slice(colonIdx + 1) };
    }
  }
  return null;
}

/**
 * Normalize a contentOrder array from the server, converting string-format
 * entries into the object format the client rendering code expects.
 */
export function normalizeContentOrder(
  raw: unknown[] | undefined,
): Array<{ type: string; id: string }> | undefined {
  if (!raw || raw.length === 0) {
    return undefined;
  }
  const result: Array<{ type: string; id: string }> = [];
  for (const entry of raw) {
    const normalized = normalizeContentOrderEntry(entry);
    if (normalized) {
      result.push(normalized);
    }
  }
  return result.length > 0 ? result : undefined;
}

export function normalizeContentBlocks(
  m: ConversationMessage,
): ConversationContentBlock[] | undefined {
  if (m.contentBlocks !== undefined) {
    return m.contentBlocks;
  }

  const order = normalizeContentOrder(m.contentOrder);
  if (!order) {
    return undefined;
  }

  const blocks: ConversationContentBlock[] = [];
  for (const { type, id } of order) {
    const idx = Number.parseInt(id, 10);
    if (Number.isNaN(idx)) {
      continue;
    }
    switch (type) {
      case "text": {
        const raw = m.textSegments?.[idx];
        if (raw == null) {
          break;
        }
        const { cleanedContent } = parseAttachmentSummariesFromContent(raw);
        if (cleanedContent.trim().length > 0) {
          blocks.push({ type: "text", text: cleanedContent });
        }
        break;
      }
      case "thinking": {
        const thinking = m.thinkingSegments?.[idx];
        if (thinking != null) {
          blocks.push({ type: "thinking", thinking });
        }
        break;
      }
      case "tool":
      case "toolCall": {
        const toolCall = m.toolCalls?.[idx];
        if (toolCall) {
          // Mirror `mapRuntimeToolCalls`'s positional id synthesis so a
          // reconstructed tool_use block carries the same stable id the
          // positional `toolCalls` array does. Pre-0.8.8 wire tool calls omit
          // `id`; without this the block-native render path can't key them.
          blocks.push({
            type: "tool_use",
            toolCall: {
              ...toolCall,
              id: toolCall.id ?? `tool-history-${m.id}-${idx}`,
            },
          });
        }
        break;
      }
      case "surface": {
        const surface = m.surfaces?.[idx];
        if (surface) {
          blocks.push({ type: "surface", surface });
        }
        break;
      }
      case "attachment": {
        const attachment = m.attachments[idx];
        if (attachment) {
          blocks.push({ type: "attachment", attachment });
        }
        break;
      }
    }
  }

  return blocks.length > 0 ? blocks : undefined;
}

export type ChatHistoryResult =
  | { ok: true; messages: DisplayMessage[] }
  | { ok: false; status: number; error: string };

export async function getChatHistory(
  assistantId: string,
  conversationId: string,
): Promise<ChatHistoryResult> {
  try {
    const { data, error, response } = await messagesGet({
      path: { assistant_id: assistantId },
      query: { conversationId },
      throwOnError: false,
    });
    assertHasResponse(response, error, "Failed to fetch history");

    if (!response.ok) {
      const msg = extractErrorMessage(
        error,
        response,
        "Failed to fetch history",
      );
      return {
        ok: false,
        status: response.status,
        error: msg,
      };
    }

    const messages = (data?.messages ?? []).map(mapRuntimeToDisplayMessage);

    return { ok: true, messages };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : "Something went wrong.",
    };
  }
}

export const RECONCILE_LATEST_PAGE_LIMIT = 50;

export async function fetchConversationMessages(
  assistantId: string,
  conversationId: string,
  options?: { latestPageLimit?: number },
): Promise<MessagesGetResponse | undefined> {
  const query: NonNullable<MessagesGetData["query"]> =
    options?.latestPageLimit != null
      ? { conversationId, page: "latest", limit: options.latestPageLimit }
      : { conversationId };
  const { data, error, response } = await messagesGet({
    path: { assistant_id: assistantId },
    query,
    throwOnError: false,
  });
  assertHasResponse(response, error, "Failed to fetch conversation messages");
  if (!response.ok) {
    throw new Error(
      `Failed to fetch conversation messages (HTTP ${response.status})`,
    );
  }
  return data;
}

export type PostMessageResult =
  | {
      ok: true;
      queued?: false;
      assistantId: string;
      conversationId: string;
      messageId: string;
      /** Present when the assistant returned one. Correlates a delivery failure
       *  that arrives after acceptance back to this send. */
      requestId?: string;
    }
  | {
      ok: true;
      queued: true;
      assistantId: string;
      conversationId: string;
      requestId?: string;
    }
  | { ok: false; status: number; error: { code?: string; detail?: string } };

export type UploadAttachmentResult =
  | {
      ok: true;
      id: string;
      filename?: string;
      mimeType?: string;
      sizeBytes?: number;
    }
  | { ok: false; status: number; error: { detail?: string } };

/**
 * Upload a single file as a chat attachment and return the server-assigned id.
 *
 * The assistant backend exposes a multipart upload at
 * `/v1/assistants/{assistant_id}/attachments` that accepts a `file` field
 * plus `filename` and `mimeType` text fields. The response body contains an
 * `id` that can be included in a subsequent `postChatMessage` call via
 * `attachmentIds`.
 */
export async function uploadChatAttachment(
  assistantId: string,
  file: File,
): Promise<UploadAttachmentResult> {
  const filename = file.name || "attachment";
  const mimeType = file.type || "application/octet-stream";

  const { data, error, response } = await attachmentsPost({
    path: { assistant_id: assistantId },
    body: { file, filename, mimeType },
    throwOnError: false,
  });
  assertHasResponse(response, error, "Failed to upload attachment");

  if (!response.ok) {
    const errorBody =
      error && typeof error === "object" && !Array.isArray(error)
        ? (error as Record<string, unknown>)
        : {};
    const detail =
      (typeof errorBody.detail === "string" ? errorBody.detail : undefined) ??
      (typeof errorBody.error === "string" ? errorBody.error : undefined) ??
      `HTTP ${response.status}`;
    return { ok: false, status: response.status, error: { detail } };
  }

  const id = data?.id;
  if (!id) {
    return {
      ok: false,
      status: 422,
      error: { detail: "Upload response did not include an attachment id." },
    };
  }
  return {
    ok: true,
    id,
    ...(typeof data.filename === "string" ? { filename: data.filename } : {}),
    ...(typeof data.mimeType === "string" ? { mimeType: data.mimeType } : {}),
    ...(typeof data.sizeBytes === "number"
      ? { sizeBytes: data.sizeBytes }
      : {}),
  };
}

/**
 * Give back an attachment that was uploaded and then never used.
 *
 * The store keeps an uploaded row until a message links it, and collection is
 * scoped to message deletion with no global sweep, so an id the client uploads
 * and then abandons has nothing that will ever come for it. Callers that
 * speculatively upload need this; callers whose id reached a message, or a
 * surface that owns it (a live-voice parked frame), must not call it and leave
 * the collection to whoever owns the id.
 *
 * Never throws and never reports: the caller has already decided this
 * attachment does not matter, and a delete that fails costs one abandoned row.
 * Returns whether the daemon accepted it, so a caller that wants to say
 * something about a failure can.
 */
export async function deleteChatAttachment(
  assistantId: string,
  attachmentId: string,
): Promise<boolean> {
  try {
    const { response } = await attachmentsDelete({
      path: { assistant_id: assistantId },
      body: { attachmentId },
      throwOnError: false,
    });
    return response?.ok === true;
  } catch {
    return false;
  }
}

/**
 * Optional fields for {@link postChatMessage}.
 *
 * The wire-bound fields are Picked from the generated request body so they
 * can never drift from the daemon's schema; `onboarding` stays the domain
 * type because it is normalized (`normalizePreChatOnboardingContext`) before
 * it reaches the wire.
 */
export type PostChatMessageOptions = Pick<
  MessagesPostData["body"],
  | "attachmentIds"
  | "clientMessageId"
  | "inferenceProfile"
  | "riskThreshold"
  | "hidden"
  | "bypassSecretCheck"
  | "scripted"
> & {
  onboarding?: PreChatOnboardingContext;
};

export async function postChatMessage(
  assistantId: string,
  conversationId: string | null,
  content: string,
  options: PostChatMessageOptions = {},
): Promise<PostMessageResult> {
  const {
    attachmentIds = [],
    onboarding,
    clientMessageId,
    inferenceProfile,
    riskThreshold,
    hidden,
    bypassSecretCheck,
    scripted,
  } = options;
  const body: MessagesPostData["body"] = {
    content,
    sourceChannel: "cadet",
    interface: getClientInterfaceId(),
    clientOs: detectClientOs(),
  };
  // Read the effective timezone LIVE at send time (not from cached state) so
  // every message carries the user's current zone, keeping the assistant's
  // per-turn time awareness fresh as the OS/browser timezone changes. The
  // daemon route consumes this field in its turn-timezone cascade (see
  // `assistant/src/runtime/routes/conversation-routes.ts`, where the request
  // schema accepts `clientTimezone: z.string().optional()` and forwards it
  // into `resolveTurnTimezoneContext`).
  const clientTimezone = getEffectiveTimezone();
  if (clientTimezone) {
    body.clientTimezone = clientTimezone;
  }
  // The app the user has on screen, read live at send time. The daemon turns
  // it into the assistant's `visible_app:` per-turn context line so "the app"
  // resolves without the user naming it; nothing user-visible depends on it.
  const visibleAppId = getVisibleAppIdForSend();
  if (visibleAppId) {
    body.visibleAppId = visibleAppId;
  }
  const conversationField = pickConversationIdWireField();
  if (conversationId !== null || conversationField !== "conversationId") {
    body[conversationField] = conversationId;
  }
  if (attachmentIds.length > 0) {
    body.attachmentIds = attachmentIds;
  }
  // Client-generated idempotency nonce. The daemon persists it, dedupes
  // duplicate sends for the same (conversation, clientMessageId), and echoes
  // it back so the originating client can correlate its optimistic row by
  // identity. Omitted when absent so pre-idempotency daemons are unaffected.
  if (clientMessageId) {
    body.clientMessageId = clientMessageId;
  }
  if (riskThreshold !== undefined) {
    body.riskThreshold = riskThreshold;
  }
  if (inferenceProfile) {
    body.inferenceProfile = inferenceProfile;
  }
  if (hidden) {
    body.hidden = true;
  }
  if (bypassSecretCheck) {
    body.bypassSecretCheck = true;
  }
  // Whether this turn was auto-sent on the user's behalf. Tri-state on the
  // wire: `false` is a real assertion ("the user typed this") that activation
  // metrics trust, and omission means UNKNOWN. So this is an explicit
  // `typeof` check, NOT `if (scripted)`: a truthiness test would silently drop
  // every `false` and downgrade honest turns to unknown, which is the
  // measurement gap this field exists to close.
  if (typeof scripted === "boolean") {
    body.scripted = scripted;
  }
  const normalizedOnboarding = onboarding
    ? normalizePreChatOnboardingContext(onboarding)
    : undefined;
  if (normalizedOnboarding) {
    const onboardingDict: NonNullable<MessagesPostData["body"]["onboarding"]> =
      {
        tools: normalizedOnboarding.tools,
        tasks: normalizedOnboarding.tasks,
        tone: normalizedOnboarding.tone,
      };
    if (normalizedOnboarding.userName !== undefined) {
      onboardingDict.userName = normalizedOnboarding.userName;
    }
    if (normalizedOnboarding.occupation !== undefined) {
      onboardingDict.occupation = normalizedOnboarding.occupation;
    }
    if (normalizedOnboarding.assistantName !== undefined) {
      onboardingDict.assistantName = normalizedOnboarding.assistantName;
    }
    if (normalizedOnboarding.googleConnected !== undefined) {
      onboardingDict.googleConnected = normalizedOnboarding.googleConnected;
    }
    if (normalizedOnboarding.googleScopes !== undefined) {
      onboardingDict.googleScopes = normalizedOnboarding.googleScopes;
    }
    if (normalizedOnboarding.priorAssistants !== undefined) {
      onboardingDict.priorAssistants = normalizedOnboarding.priorAssistants;
    }
    if (normalizedOnboarding.cohort !== undefined) {
      onboardingDict.cohort = normalizedOnboarding.cohort;
    }
    if (normalizedOnboarding.bootstrapTemplate !== undefined) {
      onboardingDict.bootstrapTemplate = normalizedOnboarding.bootstrapTemplate;
    }
    if (
      normalizedOnboarding.initialMessage !== undefined &&
      normalizedOnboarding.initialMessage
        .trim()
        .toLowerCase()
        .replace(/[.!?]+$/, "") !== "wake up, my friend"
    ) {
      onboardingDict.initialMessage = normalizedOnboarding.initialMessage;
    }
    if (normalizedOnboarding.skills !== undefined) {
      onboardingDict.skills = normalizedOnboarding.skills;
    }
    if (normalizedOnboarding.researchFindings !== undefined) {
      onboardingDict.researchFindings = normalizedOnboarding.researchFindings;
    }
    if (normalizedOnboarding.title !== undefined) {
      onboardingDict.title = normalizedOnboarding.title;
    }
    body.onboarding = onboardingDict;
  }
  const {
    data,
    error,
    response: sendResponse,
  } = await messagesPost({
    path: { assistant_id: assistantId },
    body,
    throwOnError: false,
  });
  assertHasResponse(sendResponse, error, "Failed to send chat message");

  if (!sendResponse.ok) {
    const errorBody =
      error && typeof error === "object" && !Array.isArray(error)
        ? (error as Record<string, unknown>)
        : {};
    const nestedError =
      errorBody.error &&
      typeof errorBody.error === "object" &&
      !Array.isArray(errorBody.error)
        ? (errorBody.error as Record<string, unknown>)
        : {};

    return {
      ok: false,
      status: sendResponse.status,
      error: {
        code:
          typeof errorBody.code === "string"
            ? errorBody.code
            : typeof nestedError.code === "string"
              ? nestedError.code
              : typeof errorBody.error === "string"
                ? errorBody.error
                : undefined,
        detail:
          (typeof errorBody.detail === "string"
            ? errorBody.detail
            : undefined) ??
          (typeof errorBody.message === "string"
            ? errorBody.message
            : undefined) ??
          (typeof nestedError.message === "string"
            ? nestedError.message
            : undefined) ??
          `HTTP ${sendResponse.status}`,
      },
    };
  }

  const sendData = data;
  if (!sendData?.accepted) {
    return {
      ok: false,
      status: 422,
      error: { detail: "Message was not accepted by the assistant." },
    };
  }

  const resolvedConversationId =
    typeof sendData.conversationId === "string"
      ? sendData.conversationId
      : undefined;
  if (resolvedConversationId === undefined) {
    return {
      ok: false,
      status: 422,
      error: {
        detail:
          "Assistant accepted the message but did not return a conversation id.",
      },
    };
  }

  if (sendData.queued) {
    return {
      ok: true,
      queued: true,
      assistantId,
      conversationId: resolvedConversationId,
      requestId:
        typeof sendData.requestId === "string" ? sendData.requestId : undefined,
    };
  }

  if (typeof sendData.messageId !== "string") {
    return {
      ok: false,
      status: 422,
      error: { detail: "Message was not accepted by the assistant." },
    };
  }

  return {
    ok: true,
    assistantId,
    conversationId: resolvedConversationId,
    messageId: sendData.messageId,
    // Carried on the non-queued path too: a send the daemon accepted can still
    // fail afterwards (an `interrupt-on-send` handover whose queue fallback is
    // refused), and the request id is the only handle that failure event has.
    requestId:
      typeof sendData.requestId === "string" ? sendData.requestId : undefined,
  };
}

function queuedMessageHeaders(conversationId: string) {
  return { "X-Cadet-Conversation-Id": conversationId };
}

/**
 * Steer the assistant to a queued message by aborting the current
 * generation and promoting the message to the head of the queue.
 */
export type SteerQueuedMessageResult =
  | "steered"
  | "not_steerable"
  | "request_failed";

export async function steerToMessage(
  assistantId: string,
  conversationId: string,
  requestId: string,
): Promise<SteerQueuedMessageResult> {
  try {
    const { response } = await messagesQueuedByIdSteerPost({
      path: { assistant_id: assistantId, id: requestId },
      query: { conversationId },
      headers: queuedMessageHeaders(conversationId),
      throwOnError: false,
    });
    if (response?.ok) {
      return "steered";
    }
    if (response?.status === 404) {
      return "not_steerable";
    }
    return "request_failed";
  } catch {
    return "request_failed";
  }
}

/**
 * Delete a queued message before it is processed by the daemon.
 * Routes through the assistant runtime proxy to the daemon's
 * DELETE /messages/queued/:requestId endpoint.
 */
export async function deleteQueuedMessage(
  assistantId: string,
  conversationId: string,
  requestId: string,
): Promise<boolean> {
  try {
    const { response } = await messagesQueuedByIdDelete({
      path: { assistant_id: assistantId, id: requestId },
      query: { conversationId },
      headers: queuedMessageHeaders(conversationId),
      throwOnError: false,
    });
    return response?.ok ?? false;
  } catch {
    return false;
  }
}
