import {
  reactionEmojiIdentity,
  type ReactionEmojiFields,
} from "@mycadet/service-contracts/reactions";
import type { ResponseArtifact } from "@/domains/chat/transcript/response-artifacts";
import {
  isAcpSpawnCall,
  isBackgroundBashCall,
  isRunWorkflowCall,
  isSubagentSpawnCall,
} from "@/domains/chat/transcript/message-content";
import {
  EMPTY_SUBAGENT_ENTRIES,
  type SubagentEntry,
} from "@/domains/chat/subagent-store";
import type { DisplayMessage } from "@/domains/chat/types/types";
import type { ConfirmationDecision } from "@/types/event-types";
import { AllowlistOption } from "@mycadet/assistant-api";
import { ScopeOption } from "@mycadet/assistant-api";
import type { ChatMessageToolCall } from "@/domains/chat/api/event-types";

export interface OpenRuleEditorContext {
  toolName: string;
  riskLevel?: string;
  riskReason?: string;
  input?: Record<string, unknown>;
  allowlistOptions: AllowlistOption[];
  scopeOptions: ScopeOption[];
}

/**
 * Props for a single chat message body, shared by both render trees (the
 * legacy positional walk and the blocks-driven walk) so the render seam can
 * forward one prop shape to whichever tree the flag selects.
 */
export interface TranscriptMessageBodyProps {
  message: DisplayMessage;
  cameraFrames?: DisplayMessage[];
  /** Conversation the message belongs to. Forwarded to the hover actions so
   *  the bookmark toggle can key on (messageId, conversationId). */
  conversationId?: string | null;
  /** Tool call the inline Connect card renders under, or `null` when the card
   *  belongs above the composer instead. Resolved once by `Transcript`: a
   *  per-row read would subscribe every row to the whole transcript and
   *  defeat `TranscriptRow`'s memo boundary on every streaming delta. */
  acpConnectInlineToolUseId?: string | null;
  assistantDisplayName?: string | null;

  onSurfaceAction: (
    surfaceId: string,
    actionId: string,
    data?: Record<string, unknown>,
  ) => void;
  onForkConversation?: (messageId: string) => void;
  onSummarizeUpToHere?: (messageId: string) => void;
  onInspectMessage?: (messageId: string) => void;
  onOpenRuleEditor?: (context: OpenRuleEditorContext) => void;
  unknownNudgeToolCallIds?: Set<string>;
  onDismissUnknownNudge?: (toolCallId: string) => void;
  /** Callback when the user clicks Allow or Deny on an inline confirmation. */
  onConfirmationSubmit?: (
    decision: ConfirmationDecision,
    toolCall: ChatMessageToolCall,
  ) => void | Promise<void>;
  /** Callback when the user picks "Allow & Create Rule" from the split button. */
  onAllowAndCreateRule?: (
    toolCall: ChatMessageToolCall,
  ) => void | Promise<void>;
  onOpenApp?: (appId: string) => void;
  onOpenDocument?: (documentSurfaceId: string) => void;
  /** Forwarded to inline app surfaces so they can render live preview iframes. */
  assistantId?: string | null;
  /** Click handler when the user clicks a subagent's open-timeline button on
   *  an inline subagent card. */
  onSubagentClick?: (subagentId: string) => void;
  /** Callback to abort/stop a running subagent from an inline card. */
  onStopSubagent?: (subagentId: string) => void;
  /** Click handler when the user clicks a workflow's open button on an inline
   *  workflow progress card. */
  onWorkflowClick?: (runId: string) => void;
  /** Callback to abort/stop a running workflow from an inline card. */
  onStopWorkflow?: (runId: string) => void;
  /**
   * The assets this message's whole response touched (its documents and apps),
   * resolved by `Transcript` (see `resolveResponseArtifacts`) and set only on
   * the message that ends a completed response. Each one renders a card below
   * the message body, so a response closes with one card per asset however many
   * of its messages wrote to it.
   */
  responseArtifacts?: ResponseArtifact[];
  isStreaming?: boolean;
  isLatestMessage?: boolean;
}

function extractSubagentIdFromResult(
  toolCall: ChatMessageToolCall,
): string | undefined {
  if (!isSubagentSpawnCall(toolCall)) {
    return undefined;
  }
  if (typeof toolCall.result !== "string" || !toolCall.result) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(toolCall.result) as { subagentId?: unknown };
    return typeof parsed.subagentId === "string"
      ? parsed.subagentId
      : undefined;
  } catch {
    return undefined;
  }
}

export function lookupSubagentEntriesForMessage(
  byParent: Map<string, SubagentEntry[]>,
  message: DisplayMessage,
): readonly SubagentEntry[] {
  if (byParent.size === 0) {
    return EMPTY_SUBAGENT_ENTRIES;
  }

  // `byParent` never stores empty buckets, so a present bucket always has
  // entries and can be returned by reference.
  return byParent.get(message.id) ?? EMPTY_SUBAGENT_ENTRIES;
}

export function resolveSpawnedSubagentIds(
  toolCalls: ChatMessageToolCall[],
  linkedEntries: readonly SubagentEntry[],
  byToolUseId: Map<string, string>,
  claimed: Set<string>,
): string[] {
  const ids: string[] = [];

  for (const tc of toolCalls) {
    // A shell command or its stdout can contain arbitrary text. Only the
    // daemon's parent tool-use anchor can identify a CLI spawn.
    const byId = byToolUseId.get(tc.id);
    if (
      byId &&
      !claimed.has(byId) &&
      (tc.name === "bash" || isSubagentSpawnCall(tc))
    ) {
      ids.push(byId);
      claimed.add(byId);
      continue;
    }
    if (!isSubagentSpawnCall(tc)) {
      continue;
    }
    const fromResult = extractSubagentIdFromResult(tc);
    if (fromResult) {
      ids.push(fromResult);
      claimed.add(fromResult);
      continue;
    }
    const next = linkedEntries.find((entry) => !claimed.has(entry.subagentId));
    if (next) {
      ids.push(next.subagentId);
      claimed.add(next.subagentId);
    }
  }

  return ids;
}

function extractRunIdFromResult(toolCall: ChatMessageToolCall): string | null {
  if (!isRunWorkflowCall(toolCall)) {
    return null;
  }
  if (typeof toolCall.result !== "string" || !toolCall.result) {
    return null;
  }
  try {
    const parsed = JSON.parse(toolCall.result) as { runId?: unknown };
    return typeof parsed.runId === "string" ? parsed.runId : null;
  } catch {
    return null;
  }
}

export function workflowRunIdForCall(
  toolCall: ChatMessageToolCall,
  byToolUseId: Map<string, string>,
): string | null {
  if (!isRunWorkflowCall(toolCall)) {
    return null;
  }
  return byToolUseId.get(toolCall.id) ?? extractRunIdFromResult(toolCall);
}

export function resolveWorkflowRunIds(
  toolCalls: ChatMessageToolCall[],
  byToolUseId: Map<string, string>,
  claimed: Set<string>,
): string[] {
  const ids: string[] = [];

  for (const tc of toolCalls) {
    if (!isRunWorkflowCall(tc)) {
      continue;
    }
    const byId = byToolUseId.get(tc.id);
    if (byId && !claimed.has(byId)) {
      ids.push(byId);
      claimed.add(byId);
      continue;
    }
    const fromResult = extractRunIdFromResult(tc);
    if (fromResult && !claimed.has(fromResult)) {
      ids.push(fromResult);
      claimed.add(fromResult);
    }
  }

  return ids;
}

export interface WorkflowCardBackingState {
  byId: Record<string, unknown>;
  byToolUseId: Map<string, string>;
  notFoundRunIds: Set<string>;
  hydrationFailedRunIds: Set<string>;
}

export function computeCardBackedWorkflowRunIds(
  toolCalls: ChatMessageToolCall[],
  state: WorkflowCardBackingState,
): Set<string> {
  const backed = new Set<string>();
  for (const tc of toolCalls) {
    const rid = workflowRunIdForCall(tc, state.byToolUseId);
    if (rid === null) {
      continue;
    }
    if (state.byId[rid] !== undefined) {
      backed.add(rid);
      continue;
    }
    if (state.notFoundRunIds.has(rid)) {
      continue;
    }
    if (state.hydrationFailedRunIds.has(rid)) {
      continue;
    }
    backed.add(rid);
  }
  return backed;
}

function extractAcpSessionIdFromResult(
  toolCall: ChatMessageToolCall,
): string | null {
  if (!isAcpSpawnCall(toolCall)) {
    return null;
  }
  if (typeof toolCall.result !== "string" || !toolCall.result) {
    return null;
  }
  try {
    const parsed = JSON.parse(toolCall.result) as { acpSessionId?: unknown };
    return typeof parsed.acpSessionId === "string" ? parsed.acpSessionId : null;
  } catch {
    return null;
  }
}

/**
 * Extract the `bg-…` id from a backgrounded `bash`/`host_bash` tool call's
 * synchronous result. The daemon returns `JSON.stringify({ backgrounded: true,
 * id })` when the command is launched in the background. Returns `undefined`
 * for a foreground command or a non-JSON/malformed result so callers can anchor
 * only on real background runs.
 */
export function extractBgIdFromResult(
  toolCall: ChatMessageToolCall,
): string | undefined {
  if (!isBackgroundBashCall(toolCall)) {
    return undefined;
  }
  if (typeof toolCall.result !== "string" || !toolCall.result) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(toolCall.result) as {
      backgrounded?: unknown;
      id?: unknown;
    };
    return parsed.backgrounded === true && typeof parsed.id === "string"
      ? parsed.id
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveBackgroundTaskIds(
  toolCalls: ChatMessageToolCall[],
  claimed: Set<string>,
): string[] {
  const ids: string[] = [];

  for (const tc of toolCalls) {
    if (!isBackgroundBashCall(tc)) {
      continue;
    }
    const id = extractBgIdFromResult(tc);
    if (id && !claimed.has(id)) {
      ids.push(id);
      claimed.add(id);
    }
  }

  return ids;
}

export function acpRunIdForCall(
  toolCall: ChatMessageToolCall,
  byToolUseId: Map<string, string>,
): string | null {
  if (!isAcpSpawnCall(toolCall)) {
    return null;
  }
  return (
    byToolUseId.get(toolCall.id) ?? extractAcpSessionIdFromResult(toolCall)
  );
}

export function resolveAcpRunIds(
  toolCalls: ChatMessageToolCall[],
  byToolUseId: Map<string, string>,
  claimed: Set<string>,
): string[] {
  const ids: string[] = [];

  for (const tc of toolCalls) {
    if (!isAcpSpawnCall(tc)) {
      continue;
    }
    const byId = byToolUseId.get(tc.id);
    if (byId && !claimed.has(byId)) {
      ids.push(byId);
      claimed.add(byId);
      continue;
    }
    const fromResult = extractAcpSessionIdFromResult(tc);
    if (fromResult && !claimed.has(fromResult)) {
      ids.push(fromResult);
      claimed.add(fromResult);
    }
  }

  return ids;
}

function fallbackRoleLabel(
  role: DisplayMessage["role"],
  assistantDisplayName?: string | null,
): string {
  if (role === "assistant") {
    return firstPresentLabel(assistantDisplayName) ?? "Assistant";
  }
  return "User";
}

function firstPresentLabel(
  ...candidates: Array<string | null | undefined>
): string | undefined {
  for (const candidate of candidates) {
    const normalized = candidate?.trim();
    if (normalized) {
      return normalized;
    }
  }
  return undefined;
}

function getSlackSenderLabel(
  message: DisplayMessage,
  assistantDisplayName?: string | null,
): string | null {
  if (!message.slackMessage) {
    return null;
  }
  const sender = message.slackMessage.sender;
  return (
    firstPresentLabel(
      sender?.displayName,
      sender?.name,
      sender?.username,
      sender?.externalUserId,
    ) ?? fallbackRoleLabel(message.role, assistantDisplayName)
  );
}

export function SlackMessageAttribution({
  message,
  assistantDisplayName,
}: {
  message: DisplayMessage;
  assistantDisplayName?: string | null;
}) {
  const label = getSlackSenderLabel(message, assistantDisplayName);
  if (!label) {
    return null;
  }

  const className =
    "inline-flex items-center gap-1.5 text-body-small-default text-[var(--content-tertiary)]";
  return (
    <div data-testid="slack-message-attribution" className={className}>
      <span>{label}</span>
    </div>
  );
}

/**
 * Compact inline rendering of a Slack reaction event. Shows the emoji
 * character (or `:shortcode:` fallback) plus the actor name and verb.
 */
/**
 * Display form of a reaction emoji, shared by every reaction line. The
 * channel's adapter says what the emoji is: a `unicode` reaction renders its
 * character, and a `custom` or `shortcode` one renders its bare ":name:",
 * since its image belongs to the channel and a name must never swap into an
 * unrelated standard emoji. A row carrying only a spelling has its kind
 * recovered by the contract's grammar and renders the same way; a bare name
 * is never resolved here.
 */
export function displayReactionEmoji(
  reaction: { emoji: string } & ReactionEmojiFields,
): string {
  const { emojiKind, emojiName } = reactionEmojiIdentity(reaction);
  return emojiKind === "unicode" ? emojiName : `:${emojiName}:`;
}

export function SlackReactionLine({ message }: { message: DisplayMessage }) {
  const reaction = message.slackMessage?.reaction;
  if (!reaction) {
    return null;
  }

  // The neutral reaction fact carries the typed emoji fields.
  const emojiDisplay = displayReactionEmoji(
    message.contentBlocks?.find((block) => block.type === "reaction")
      ?.reaction ?? { emoji: reaction.emoji },
  );
  const actor =
    reaction.actorDisplayName ??
    message.slackMessage?.sender?.displayName ??
    message.slackMessage?.sender?.name;
  const verb = reaction.op === "added" ? "reacted" : "removed reaction";

  return (
    <div
      data-testid="slack-reaction-line"
      className="flex items-center gap-1.5 text-body-small-default text-[var(--content-tertiary)]"
    >
      <span className="text-base">{emojiDisplay}</span>
      {actor && <span>{actor}</span>}
      <span>{verb}</span>
    </div>
  );
}
