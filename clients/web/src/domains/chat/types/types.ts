/**
 * Shared types for the chat/surface system.
 */

import type {
  ConversationContentBlock,
  ConversationMessage,
  ConversationMessageSurface,
} from "@mycadet/assistant-api";
import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";
import { isToolCallCompleted } from "@/domains/chat/utils/tool-call-status";
import type { DisplayAttachment } from "@/types/attachment-types";
import type { ExternalSourceLink } from "@/utils/external-source-link";

export interface SlackMessageSender {
  id?: string;
  externalUserId?: string;
  name?: string;
  displayName?: string;
  username?: string;
  avatarUrl?: string;
  isBot?: boolean;
}

/** A reaction as Slack's own envelope carries it on the wire. */
export type SlackReaction = NonNullable<
  NonNullable<ConversationMessage["slackMessage"]>["reaction"]
>;

export interface SlackRuntimeMessage {
  channelId: string;
  channelName?: string;
  channelTs: string;
  threadTs?: string;
  sender?: SlackMessageSender;
  messageLink?: ExternalSourceLink;
  threadLink?: ExternalSourceLink;
  eventKind?: "message" | "reaction";
  reaction?: SlackReaction;
}

export interface EphemeralMetaResult {
  /** Stable key for the transcript row. */
  id: string;
  kind: "clean" | "info";
  /** User-facing text to render (clean stats card or info listing). */
  text: string;
}

export interface DisplayMessage {
  id: string;
  /**
   * True when `id` is a transient placeholder rather than a persisted message
   * id. Set on optimistic user sends, dequeued request-id rows awaiting their
   * persisted echo, and assistant rows born from SSE events that didn't carry
   * `messageId`. Reconcile uses this as the signal that the row's id can't be
   * matched against the server snapshot directly; optimistic user rows get a
   * derived-text match + id swap, optimistic assistant rows are preserved
   * as-is until a subsequent SSE event or history fetch resolves them.
   */
  isOptimistic?: boolean;
  /**
   * Server message ids folded into this canonical display row. Reconcile treats
   * these as aliases so a live SSE row can merge into its collapsed history row.
   */
  mergedMessageIds?: string[];
  /**
   * Client-generated correlation nonce, carried from the wire
   * `ConversationMessage["clientMessageId"]`. The originating client mints it
   * at send time, sends it on the POST body, and the daemon echoes it back on
   * the `user_message_echo` event and the messages snapshot. Reconcile and the
   * echo handler match an optimistic user row to its confirmed server row on
   * this identity rather than on text, so duplicate or normalized content
   * cannot mis-correlate. Absent on rows that never originated a client send
   * (passive viewers, assistant turns, daemons that predate the field).
   */
  clientMessageId?: string;
  /**
   * Message role, carried straight through from the canonical wire contract
   * (`ConversationMessage["role"]`). The transcript renders `"user"` rows as
   * the sender's bubble and treats every other role as an assistant turn, so
   * no narrowing of the wire value is required.
   */
  role: ConversationMessage["role"];
  surfaces?: Surface[];
  /**
   * `ui_show` tool calls on this row that announced a still-streaming
   * `visual` surface (`ui_surface_pending`). Each entry renders a shimmer
   * placeholder at the end of the row's activity area, holding the space the
   * widget will claim while the fragment streams. An id is retired when its
   * surface attaches, when its tool call resolves either way, or when the
   * turn ends, whichever happens first. Client-only and transient: it never
   * comes back from history.
   */
  pendingVisualToolUseIds?: string[];
  /**
   * Unified, single-ordered list of content blocks (text / thinking /
   * tool_use / surface / attachment), carried straight through from the wire
   * `ConversationMessage["contentBlocks"]`. Populated at the ingest boundary
   * by `normalizeContentBlocks`, which returns the daemon's projection
   * verbatim when present and reconstructs it from the positional arrays for
   * daemons that predate it. This is the canonical ordering the transcript
   * renders from; the positional arrays below (`contentOrder` /
   * `textSegments` / `thinkingSegments`) are the legacy transport this
   * supersedes and are retired once every renderer reads `contentBlocks`.
   */
  contentBlocks?: ConversationContentBlock[];
  /** Ordered text bodies, matching the wire `textSegments: string[]`. Each
   *  entry is referenced positionally by a `text:N` entry in `contentOrder`. */
  textSegments?: string[];
  contentOrder?: Array<{ type: string; id: string }>;
  slackMessage?: SlackRuntimeMessage;
  toolCalls?: ChatMessageToolCall[];
  /** Attachments rendered inside the message bubble. For user messages these
   *  are populated client-side from the upload flow; for assistant messages
   *  they arrive via the `message_complete` SSE event. */
  attachments?: DisplayAttachment[];
  /** Timestamp in milliseconds since epoch. Sourced from the server when
   *  available, otherwise set client-side when the message is first created. */
  timestamp?: number;
  /** Set on user messages that are waiting in the server queue. */
  queueStatus?: "queued" | "processing";
  /** 1-based position in the queue, updated by `message_queued` SSE events. */
  queuePosition?: number;
  /** Reasoning content produced by thinking-capable models. Each entry
   *  corresponds to a `thinking:N` entry in `contentOrder`. Populated from
   *  the server's `thinkingSegments` field on history loads, and
   *  accumulated live from `assistant_thinking_delta` SSE events. */
  thinkingSegments?: string[];
  /** True for daemon-injected subagent lifecycle notifications that should
   *  not render as user bubbles. Matches macOS `isSubagentNotification`. */
  isSubagentNotification?: boolean;
  /** True for daemon-injected ACP-run lifecycle notifications; suppressed from
   *  the transcript like {@link isSubagentNotification}. */
  isAcpNotification?: boolean;
  isBackgroundEventNotification?: boolean;
  isSystemCard?: boolean;
  /** Deliberate-silence turn: the whole reply was the no-response sentinel.
   *  Mirrors `ConversationMessage["noResponse"]`; renders as a quiet marker
   *  and counts as the turn's reply. */
  isNoResponse?: boolean;
  /** Standalone ambient camera frame, mirrored from the persisted row's
   *  `ConversationMessage["cameraFrame"]`. The transcript folds frame runs
   *  into the following user row; never inferred from text. */
  isCameraFrame?: boolean;
  /** Reaction row, either direction; renders as a reaction line, never the
   *  stored sentinel text. */
  reaction?: ConversationMessage["reaction"];
  /** Provider-failure notice metadata, carried from the wire
   *  `ConversationMessage["providerError"]`. `code` is the stable classified
   *  error code (e.g. `"PROVIDER_BILLING"`), `category` the classified
   *  category (e.g. `"credits_exhausted"`). Credits-exhausted rows render as
   *  the upsell card instead of a persona bubble; other categories keep the
   *  plain rendering. */
  providerError?: { code?: string; category?: string };
  /** Unix ms at which the message was deleted on its channel after the
   *  daemon stored it. Mirrors `ConversationMessage["deletedAt"]`; renders as
   *  a tombstone in place of the stored content, which stays for Inspect. */
  deletedAt?: number;
}

/**
 * Semantic tone of a completed surface, mapped to an icon + color in
 * {@link SurfaceContainer}. `success` is the affirmative green check; `danger`
 * is a rejection (denied/blocked); `neutral` is a non-affirmative terminal
 * state (expired/cancelled/timed out) that should not read as success.
 */
export type SurfaceCompletionTone = "success" | "neutral" | "danger";

/**
 * A UI surface (widget) rendered in the transcript. Extends the canonical wire
 * `ConversationMessageSurface` (carrying `surfaceId`/`surfaceType`/`data`/
 * `actions`/`completed`/`completionSummary`/`toolCallId`) with the client-only
 * binding state the wire omits: a narrowed placement and the live attach/orphan
 * tracking used while a streaming row's id is still settling.
 */
export interface Surface extends ConversationMessageSurface {
  /** Narrowed placement; the wire ships `display` as a free string. */
  display?: "inline" | "panel";
  /**
   * Client-only semantic tone for the completion summary, driving the
   * completed-state icon/color. Set by the optimistic action handler (which
   * knows the decision outcome); absent on surfaces completed via the SSE
   * `ui_surface_complete` path or restored from history, where the tone is
   * inferred from {@link ConversationMessageSurface.completionSummary}.
   */
  completionTone?: SurfaceCompletionTone;
  /** Resolved id of the message the surface is bound to. */
  messageId?: string;
  orphaned?: boolean;
}

export const INHERENTLY_INTERACTIVE_SURFACE_TYPES = [
  "choice",
  "oauth_connect",
  "form",
  "confirmation",
  "file_upload",
  "task_preferences",
];

export function isSurfaceInteractive(surface: Surface): boolean {
  if (surface.completed) {
    return false;
  }
  const hasActions =
    Array.isArray(surface.actions) && surface.actions.length > 0;
  return (
    hasActions ||
    INHERENTLY_INTERACTIVE_SURFACE_TYPES.includes(surface.surfaceType)
  );
}

/**
 * Tool names that produce or re-render a surface. Used to locate a surface's
 * likely originating tool call when the surface itself doesn't carry an
 * explicit `toolCallId`.
 */
const SURFACE_PRODUCING_TOOL_NAMES = new Set([
  "ui_show",
  "ui_update",
  "app_open",
  "app_create",
  "app_update",
  "app_refresh",
]);

export function isSurfaceToolCallComplete(
  surface: Surface,
  toolCalls: ChatMessageToolCall[] | undefined,
): boolean {
  if (surface.toolCallId) {
    const linked = toolCalls?.find((tc) => tc.id === surface.toolCallId);
    if (linked) {
      return isToolCallCompleted(linked);
    }
    return true;
  }
  let latestSurfaceToolCall: ChatMessageToolCall | undefined;
  for (const toolCall of toolCalls ?? []) {
    if (SURFACE_PRODUCING_TOOL_NAMES.has(toolCall.name)) {
      latestSurfaceToolCall = toolCall;
    }
  }
  if (!latestSurfaceToolCall) {
    return true;
  }
  return isToolCallCompleted(latestSurfaceToolCall);
}

export function classifySurfaceDisplay(surface: Surface): Surface["display"] {
  if (surface.surfaceType === "dynamic_page") {
    const data = surface.data as Record<string, unknown>;
    const hasPreview = data?.appId || data?.preview;
    return hasPreview ? "inline" : surface.display;
  }
  return "inline";
}
