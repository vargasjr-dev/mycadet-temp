/**
 * Message-content updaters for SSE stream events.
 *
 * Handles: assistant_text_delta, assistant_thinking_delta,
 * assistant_activity_state (idle), message_complete, user_message_echo,
 * conversation_error.
 *
 * Each exported function has the signature
 * `(prev: DisplayMessage[], ...args) => DisplayMessage[]`.
 */

import { isNoResponseOnlyText } from "@mycadet/service-contracts/no-response";

import type { DisplayMessage } from "@/domains/chat/types/types";
import { messagePlainText } from "@/domains/chat/utils/message-plain-text";
import { toDisplayAttachments } from "@/utils/display-attachments";
import type {
  ConversationContentBlock,
  GenerationHandoffEvent,
  MessageCompleteEvent,
} from "@mycadet/assistant-api";
import {
  tailIsAssistant,
  findAssistantRowIndexByMessageId,
  withMergedAlias,
  finalizeRunningToolCalls,
} from "@/domains/chat/utils/stream-updaters/shared";

// ---------------------------------------------------------------------------
// assistant_text_delta
// ---------------------------------------------------------------------------

/** Create a new streaming assistant bubble for the first text delta. */
export function createStreamingBubble(
  prev: DisplayMessage[],
  text: string,
  messageId?: string,
  at: number = Date.now(),
): DisplayMessage[] {
  return [
    ...prev,
    {
      id: messageId ?? crypto.randomUUID(),
      ...(messageId ? {} : { isOptimistic: true }),
      role: "assistant",
      textSegments: [text],
      contentOrder: [{ type: "text", id: "0" }],
      contentBlocks: [{ type: "text", text }],
      timestamp: at,
    },
  ];
}

function upsertTrailingSegmentBlock(
  blocks: ConversationContentBlock[],
  block: ConversationContentBlock,
  coalesce: boolean,
): void {
  if (coalesce && blocks[blocks.length - 1]?.type === block.type) {
    blocks[blocks.length - 1] = block;
  } else {
    blocks.push(block);
  }
}

/**
 * Append a text chunk into the row at `prev[idx]`, maintaining the
 * positional `textSegments`/`contentOrder` arrays and the `contentBlocks`
 * projection in lockstep. When the trailing `contentOrder` entry is
 * already text the chunk extends the trailing segment/block; otherwise a
 * new text segment and order entry are opened.
 */
function appendTextSegmentIntoRow(
  prev: DisplayMessage[],
  idx: number,
  content: string,
  messageId: string | undefined,
): DisplayMessage[] {
  const row = withMergedAlias(prev[idx]!, messageId);
  const segments = [...(row.textSegments ?? [])];
  const order = [...(row.contentOrder ?? [])];
  const blocks = [...(row.contentBlocks ?? [])];
  const coalesce =
    order[order.length - 1]?.type === "text" && segments.length > 0;

  if (coalesce) {
    segments[segments.length - 1] = segments[segments.length - 1]! + content;
  } else {
    order.push({ type: "text", id: String(segments.length) });
    segments.push(content);
  }

  upsertTrailingSegmentBlock(
    blocks,
    { type: "text", text: segments[segments.length - 1]! },
    coalesce,
  );

  const next = [...prev];
  next[idx] = {
    ...row,
    textSegments: segments,
    contentOrder: order,
    contentBlocks: blocks,
  };
  return next;
}

/**
 * Append a thinking chunk into the row at `prev[idx]`, maintaining the
 * positional `thinkingSegments`/`contentOrder` arrays and the
 * `contentBlocks` projection in lockstep. When the trailing `contentOrder`
 * entry is already thinking the chunk extends the trailing segment/block;
 * otherwise a new thinking segment and order entry are opened.
 */
function appendThinkingSegmentIntoRow(
  prev: DisplayMessage[],
  idx: number,
  content: string,
  messageId: string | undefined,
): DisplayMessage[] {
  const row = withMergedAlias(prev[idx]!, messageId);
  const segments = [...(row.thinkingSegments ?? [])];
  const order = [...(row.contentOrder ?? [])];
  const blocks = [...(row.contentBlocks ?? [])];
  const coalesce =
    order[order.length - 1]?.type === "thinking" && segments.length > 0;

  if (coalesce) {
    segments[segments.length - 1] = segments[segments.length - 1]! + content;
  } else {
    order.push({ type: "thinking", id: String(segments.length) });
    segments.push(content);
  }

  upsertTrailingSegmentBlock(
    blocks,
    { type: "thinking", thinking: segments[segments.length - 1]! },
    coalesce,
  );

  const next = [...prev];
  next[idx] = {
    ...row,
    thinkingSegments: segments,
    contentOrder: order,
    contentBlocks: blocks,
  };
  return next;
}

export function appendTextDelta(
  prev: DisplayMessage[],
  text: string,
  messageId?: string,
  seedTwin?: () => DisplayMessage | undefined,
  at: number = Date.now(),
): DisplayMessage[] {
  if (messageId) {
    const idx = findAssistantRowIndexByMessageId(prev, messageId);
    if (idx >= 0) {
      return appendTextSegmentIntoRow(prev, idx, text, messageId);
    }
    if (tailIsAssistant(prev)) {
      return appendTextSegmentIntoRow(prev, prev.length - 1, text, messageId);
    }
    const twin = seedTwin?.();
    if (twin) {
      return appendTextSegmentIntoRow(
        [...prev, twin],
        prev.length,
        text,
        messageId,
      );
    }
    return createStreamingBubble(prev, text, messageId, at);
  }

  if (!tailIsAssistant(prev)) {
    return createStreamingBubble(prev, text, messageId, at);
  }
  return appendTextSegmentIntoRow(prev, prev.length - 1, text, undefined);
}

// ---------------------------------------------------------------------------
// assistant_thinking_delta
// ---------------------------------------------------------------------------

/**
 * Create a new streaming assistant bubble whose first content entry is a
 * thinking block. Reasoning-heavy models (e.g. Kimi) emit their entire
 * chain of thought before any `assistant_text_delta`, so the row is often
 * born from a thinking delta rather than a text one.
 */
export function createStreamingThinkingBubble(
  prev: DisplayMessage[],
  thinking: string,
  messageId?: string,
  at: number = Date.now(),
): DisplayMessage[] {
  return [
    ...prev,
    {
      id: messageId ?? crypto.randomUUID(),
      ...(messageId ? {} : { isOptimistic: true }),
      role: "assistant",
      thinkingSegments: [thinking],
      contentOrder: [{ type: "thinking", id: "0" }],
      contentBlocks: [{ type: "thinking", thinking }],
      timestamp: at,
    },
  ];
}

/**
 * Apply an `assistant_thinking_delta` to the message array.
 *
 * Mirrors `appendTextDelta`'s identity resolution: identity-keyed on
 * `messageId` (the assistant row's db id) when present, with a tail-based
 * fallback for older daemons that don't stamp it. A thinking delta that
 * arrives before any text/tool event opens a fresh assistant bubble via
 * `createStreamingThinkingBubble`.
 */
export function appendThinkingDelta(
  prev: DisplayMessage[],
  thinking: string,
  messageId?: string,
  seedTwin?: () => DisplayMessage | undefined,
  at: number = Date.now(),
): DisplayMessage[] {
  if (messageId) {
    const idx = findAssistantRowIndexByMessageId(prev, messageId);
    if (idx >= 0) {
      return appendThinkingSegmentIntoRow(prev, idx, thinking, messageId);
    }
    if (tailIsAssistant(prev)) {
      return appendThinkingSegmentIntoRow(
        prev,
        prev.length - 1,
        thinking,
        messageId,
      );
    }
    const twin = seedTwin?.();
    if (twin) {
      return appendThinkingSegmentIntoRow(
        [...prev, twin],
        prev.length,
        thinking,
        messageId,
      );
    }
    return createStreamingThinkingBubble(prev, thinking, messageId, at);
  }

  if (!tailIsAssistant(prev)) {
    return createStreamingThinkingBubble(prev, thinking, messageId, at);
  }
  return appendThinkingSegmentIntoRow(
    prev,
    prev.length - 1,
    thinking,
    undefined,
  );
}

// ---------------------------------------------------------------------------
// assistant_activity_state (idle)
// ---------------------------------------------------------------------------

/**
 * Finalize assistant messages when the daemon signals turn idle by marking
 * any running tool calls as completed. Liveness is derived from the
 * conversation's processing state (see `liveAssistantRowId`), which the
 * idle event clears, so no per-row flag needs flipping here.
 */
export function finalizeOnIdle(
  prev: DisplayMessage[],
  at: number = Date.now(),
): DisplayMessage[] {
  let changed = false;
  const updated = prev.map((m) => {
    if (m.role !== "assistant") {
      return m;
    }
    const finalized = finalizeRunningToolCalls(m, at);
    if (!finalized) {
      return m;
    }
    changed = true;
    return { ...m, ...finalized };
  });
  return changed ? updated : prev;
}

// ---------------------------------------------------------------------------
// message_complete
// ---------------------------------------------------------------------------

export function finalizeMessageComplete(
  prev: DisplayMessage[],
  event: MessageCompleteEvent | GenerationHandoffEvent,
  at: number = Date.now(),
): DisplayMessage[] {
  const last = prev[prev.length - 1];
  const attachments = toDisplayAttachments(event.attachments);
  // The profile Auto picked for the turn, stamped on the live row from the
  // same terminal event (completion or handoff) so it shows without waiting
  // for a history refetch.
  const membership = {};

  if (last?.role !== "assistant") {
    if (!attachments) {
      return prev;
    }
    return [
      ...prev,
      {
        id: event.messageId ?? crypto.randomUUID(),
        ...(event.messageId ? {} : { isOptimistic: true }),
        role: "assistant" as const,
        timestamp: at,
        attachments,
        ...membership,
      },
    ];
  }

  const finalized = finalizeRunningToolCalls(last, at);
  const adoptServerId = last.isOptimistic === true && !!event.messageId;
  const silent = isNoResponseOnlyText(
    (last.textSegments ?? []).join("\n").trim(),
  );
  const blocks = finalized?.contentBlocks ?? last.contentBlocks ?? [];
  return [
    ...prev.slice(0, -1),
    {
      ...last,
      ...(adoptServerId ? { id: event.messageId!, isOptimistic: false } : {}),
      ...(attachments ? { attachments } : {}),
      ...(finalized ?? {}),
      ...membership,
      // Replace streamed sentinel text while preserving the turn's tool activity.
      ...(silent
        ? {
            textSegments: [],
            contentBlocks: [
              ...blocks.filter((block) => block.type !== "text"),
              {
                type: "no_response" as const,
                messageId: event.messageId ?? last.id,
                timestamp: new Date(at).toISOString(),
              },
            ],
          }
        : {}),
    },
  ];
}

// ---------------------------------------------------------------------------
// user_message_echo
// ---------------------------------------------------------------------------

function findOptimisticUserEchoIdx(
  prev: DisplayMessage[],
  clientMessageId: string | undefined,
): number {
  if (clientMessageId !== undefined) {
    return prev.findIndex(
      (m) => m.role === "user" && m.clientMessageId === clientMessageId,
    );
  }

  let nonceBearingFallbackIdx = -1;
  for (let i = prev.length - 1; i >= 0; i--) {
    const m = prev[i];
    if (m && m.role === "user" && m.isOptimistic === true) {
      if (!m.clientMessageId) {
        return i;
      }
      if (nonceBearingFallbackIdx === -1) {
        nonceBearingFallbackIdx = i;
      }
    }
  }
  return nonceBearingFallbackIdx;
}

export function applyUserMessageEcho(
  prev: DisplayMessage[],
  event: {
    text: string;
    messageId?: string;
    clientMessageId?: string;
  },
  at: number = Date.now(),
): DisplayMessage[] {
  const serverId = event.messageId;

  if (serverId !== undefined) {
    const alreadyPresentIndex = prev.findIndex(
      (m) =>
        m.role === "user" &&
        (m.id === serverId || m.mergedMessageIds?.includes(serverId)),
    );
    if (alreadyPresentIndex !== -1) {
      return prev;
    }
  }

  const optimisticIdx = findOptimisticUserEchoIdx(prev, event.clientMessageId);
  if (optimisticIdx !== -1) {
    if (serverId === undefined) {
      return prev;
    }
    const next = [...prev];
    next[optimisticIdx] = {
      ...next[optimisticIdx]!,
      id: serverId,
      isOptimistic: false,
      queueStatus: undefined,
      queuePosition: undefined,
    };
    return next;
  }

  return [
    ...prev,
    {
      id: serverId ?? crypto.randomUUID(),
      ...(serverId === undefined ? { isOptimistic: true } : {}),
      ...(event.clientMessageId
        ? { clientMessageId: event.clientMessageId }
        : {}),
      role: "user",
      textSegments: [event.text],
      contentOrder: [{ type: "text", id: "0" }],
      contentBlocks: [{ type: "text", text: event.text }],
      timestamp: at,
    },
  ];
}

// ---------------------------------------------------------------------------
// conversation_error
// ---------------------------------------------------------------------------

/** Handle conversation error: finalize tool calls, remove empty bubbles. */
export function handleConversationError(
  prev: DisplayMessage[],
  at: number = Date.now(),
): DisplayMessage[] {
  const lastIdx = prev.length - 1;
  const last = prev[lastIdx];
  if (!last || last.role !== "assistant") {
    return prev;
  }

  const finalized = finalizeRunningToolCalls(last, at);
  const hasContent =
    messagePlainText(last).trim().length > 0 ||
    (last.thinkingSegments != null && last.thinkingSegments.length > 0) ||
    (last.toolCalls != null && last.toolCalls.length > 0) ||
    (last.surfaces != null && last.surfaces.length > 0);

  if (!hasContent) {
    return prev.slice(0, -1);
  }

  const updated = [...prev];
  updated[lastIdx] = {
    ...last,
    ...(finalized ?? {}),
  };
  return updated;
}
