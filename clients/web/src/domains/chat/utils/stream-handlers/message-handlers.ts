import { recordDiagnostic } from "@/lib/diagnostics";
import type { StreamHandlerContext } from "@/domains/chat/utils/stream-handlers/types";
import {
  findConversation,
  patchConversation,
} from "@/utils/conversation-cache";
import { useConversationStore } from "@/stores/conversation-store";
import type {
  AssistantActivityStateEvent,
  AssistantTextDeltaEvent,
  AssistantThinkingDeltaEvent,
  AssistantTurnStartEvent,
  GenerationCancelledEvent,
  GenerationHandoffEvent,
  MessageCompleteEvent,
  UserMessageEchoEvent,
} from "@mycadet/assistant-api";
import { useSubagentStore } from "@/domains/chat/subagent-store";
import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import { useInteractionStore } from "@/domains/chat/interaction-store";
import { hasAnyInteractiveSurface } from "@/domains/chat/utils/chat";

function resolveConversationId(
  event: { conversationId?: string },
  ctx: StreamHandlerContext,
): string | undefined {
  return event.conversationId ?? ctx.streamContext?.conversationId;
}

function markConversationProcessingFromStream(
  ctx: StreamHandlerContext,
  conversationId: string,
): void {
  const cached = findConversation(
    ctx.queryClient,
    ctx.assistantId,
    conversationId,
  );
  if (cached?.isProcessing !== true) {
    patchConversation(ctx.queryClient, ctx.assistantId, conversationId, {
      isProcessing: true,
    });
  }
  useConversationStore
    .getState()
    .markConversationProcessing(
      conversationId,
      cached?.latestAssistantMessageAt,
    );
}

/**
 * Apply an `assistant_turn_start` event.
 *
 * The daemon emits this from event zero of each LLM call in a turn,
 * carrying the `messageId` of the row it `reserveMessage`'d in SQLite.
 * The handler stamps `currentAssistantMessageIdRef` with the anchor id so
 * subagent attribution and any other consumer that reads the ref before a
 * delta lands sees the correct anchor immediately, and marks the
 * conversation as processing.
 */
export function handleAssistantTurnStart(
  event: AssistantTurnStartEvent,
  ctx: StreamHandlerContext,
): void {
  ctx.currentAssistantMessageIdRef.current = event.messageId;

  // Mark the conversation as processing the moment the daemon emits its
  // first start signal. Covers external-channel turns (Slack/Telegram)
  // where the local `useSendMessage` flow never ran.
  const convId = resolveConversationId(event, ctx);
  if (convId) {
    markConversationProcessingFromStream(ctx, convId);
  }
}

export function handleAssistantTextDelta(
  event: AssistantTextDeltaEvent,
  ctx: StreamHandlerContext,
): void {
  ctx.cancelReconciliation();
  ctx.turnActions.onTextDelta();

  const convId = resolveConversationId(event, ctx);
  if (convId) {
    markConversationProcessingFromStream(ctx, convId);
  }

  // Transcript content is folded into the materialized snapshot by the
  // rolling-snapshot reducer (`use-event-stream`); the handler only stamps the
  // current-assistant anchor so subagent handlers attribute nested
  // notifications to the right parent bubble.
  if (event.messageId) {
    ctx.currentAssistantMessageIdRef.current = event.messageId;
  }
}

export function handleAssistantThinkingDelta(
  event: AssistantThinkingDeltaEvent,
  ctx: StreamHandlerContext,
): void {
  ctx.cancelReconciliation();

  // Content folds into the snapshot via the reducer; stamp the anchor only.
  if (event.messageId) {
    ctx.currentAssistantMessageIdRef.current = event.messageId;
  }
}

function maybeRecoverStrandedPhase(
  convId: string | undefined,
  ctx: StreamHandlerContext,
): void {
  const activeConversationId =
    useConversationStore.getState().activeConversationId;
  if (convId == null || convId !== activeConversationId) {
    return;
  }
  const interaction = useInteractionStore.getState();
  if (
    interaction.pendingSecret != null ||
    interaction.pendingConfirmation != null ||
    interaction.pendingQuestion != null ||
    interaction.pendingContactRequest != null
  ) {
    return;
  }
  const snapshot = useChatSessionStore.getState().snapshot;
  if (hasAnyInteractiveSurface(snapshot?.messages ?? [])) {
    return;
  }
  ctx.turnActions.recoverFromAwaitingUserInput();
}

export function handleAssistantActivityState(
  event: AssistantActivityStateEvent,
  ctx: StreamHandlerContext,
): void {
  const convId = resolveConversationId(event, ctx);

  if (convId) {
    const lastSeen = ctx.lastActivityVersionRef.current.get(convId) ?? 0;
    if (event.activityVersion <= lastSeen) {
      recordDiagnostic("sse_activity_state_version_skipped", {
        convId,
        phase: event.phase,
        eventVersion: event.activityVersion,
        lastSeenVersion: lastSeen,
      });
      return;
    }
    ctx.lastActivityVersionRef.current.set(convId, event.activityVersion);
  }

  if (event.phase === "thinking") {
    // A prompt may have resolved without a turn-state transition, stranding
    // the phase at `awaiting_user_input`; recover it before routing the
    // thinking signal (which otherwise no-ops on that phase).
    maybeRecoverStrandedPhase(convId, ctx);
    const activeConversationId =
      useConversationStore.getState().activeConversationId;
    ctx.turnActions.onActivityThinking(event.statusText, {
      canStartFromIdle: convId != null && convId === activeConversationId,
    });
    recordDiagnostic("sse_activity_state_thinking_handled", {
      convId,
      reason: event.reason,
      activityVersion: event.activityVersion,
    });
    return;
  }

  if (event.phase !== "idle") {
    if (event.phase === "streaming" || event.phase === "tool_running") {
      maybeRecoverStrandedPhase(convId, ctx);
    }
    recordDiagnostic("sse_activity_state_non_idle", {
      convId,
      phase: event.phase,
      reason: event.reason,
      activityVersion: event.activityVersion,
    });
    return;
  }

  // The reducer finalizes running tool calls on the snapshot when it folds the
  // `idle` activity state; the handler owns only the turn/processing teardown.
  if (convId) {
    patchConversation(ctx.queryClient, ctx.assistantId, convId, {
      isProcessing: false,
    });
  }
  const turnPhaseBefore = ctx.getTurnState().phase;
  ctx.endTurn({ conversationId: convId, reason: "complete" });
  recordDiagnostic("sse_activity_state_idle_handled", {
    convId,
    reason: event.reason,
    activityVersion: event.activityVersion,
    turnPhaseBefore,
  });
}

export function handleMessageComplete(
  event: MessageCompleteEvent,
  ctx: StreamHandlerContext,
): void {
  // The reducer folds `message_complete` into the snapshot (finalizing the
  // assistant row); the handler owns subagent re-anchoring and turn teardown.

  // Re-anchor subagents spawned in this turn from the optimistic streaming
  // bubble id (`currentAssistantMessageIdRef`, the same id used as
  // `parentMessageStableId` at spawn time) onto the durable server
  // `messageId`, which survives reconcile. Multi-LLM-call turns collapse onto
  // the first row's id daemon-side; the common single-call spawn turn is
  // unaffected because entries are indexed under both ids in `byParent`.
  const stableId = ctx.currentAssistantMessageIdRef.current;
  if (event.messageId && stableId) {
    useSubagentStore
      .getState()
      .reanchorToMessage({ stableId, messageId: event.messageId });
  }

  // Prefer the event's own `conversationId` over `streamContext`.
  // The event carries the canonical id; the ref is a mirror that may be
  // cleared by a stream teardown that races the terminal event. All
  // three terminal handlers (`handleAssistantActivityState(idle)`,
  // `handleMessageComplete`, `handleGenerationCancelled`) use this same
  // fallback chain so the processing-key clear stays reliable across
  // reconnects.
  const convId = resolveConversationId(event, ctx);
  if (convId) {
    // Patch the cached conversation row so the server-snapshot half of
    // the processing OR (`activeConversation?.isProcessing`) can't stay
    // latched on a stale `true` after the local set is cleared. Without
    // this, conversations opened or refreshed mid-turn would keep the
    // badge / Stop / streaming state lit until an unrelated refetch.
    patchConversation(ctx.queryClient, ctx.assistantId, convId, {
      isProcessing: false,
    });
  }
  const turnPhaseBefore = ctx.getTurnState().phase;
  ctx.endTurn({ conversationId: convId, reason: "complete" });
  recordDiagnostic("sse_message_complete_handled", {
    convId,
    turnPhaseBefore,
    messageId: event.messageId,
    hasAttachments: !!event.attachments?.length,
    reanchored: !!(event.messageId && stableId),
  });
}

export function handleUserMessageEcho(
  event: UserMessageEchoEvent,
  ctx: StreamHandlerContext,
): void {
  if (event.clientMessageId) {
    // No snapshot yet → the paired fold can't materialize this row, so retiring
    // the overlay now would leave a render gap (the staging first-message
    // flicker). Defer to the reseed's `pruneConfirmedOptimisticSends`, which
    // matches the persisted row on this same `clientMessageId`.
    if (!useChatSessionStore.getState().snapshot) {
      return;
    }
    const nonce = event.clientMessageId;
    const serverId = event.messageId;
    ctx.setOptimisticSends((prev) => {
      const idx = prev.findIndex((m) => m.clientMessageId === nonce);
      if (idx === -1) {
        return prev;
      }
      const row = prev[idx]!;
      if (serverId === undefined || !row.attachments?.length) {
        return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      }
      const next = [...prev];
      next[idx] = {
        ...row,
        id: serverId,
        isOptimistic: false,
        queueStatus: undefined,
        queuePosition: undefined,
      };
      return next;
    });
    return;
  }
  ctx.setOptimisticSends((prev) => {
    for (let i = prev.length - 1; i >= 0; i--) {
      const m = prev[i];
      if (m && m.role === "user" && m.isOptimistic === true) {
        return [...prev.slice(0, i), ...prev.slice(i + 1)];
      }
    }
    return prev;
  });
}

export function handleGenerationHandoff(
  _event: GenerationHandoffEvent,
  ctx: StreamHandlerContext,
): void {
  ctx.cancelReconciliation();
  ctx.turnActions.handoffGeneration();
}

export function handleGenerationCancelled(
  event: GenerationCancelledEvent,
  ctx: StreamHandlerContext,
): void {
  // See `handleMessageComplete` for the rationale on the event-first
  // fallback chain and the cache-patch.
  const convId = resolveConversationId(event, ctx);
  if (convId) {
    patchConversation(ctx.queryClient, ctx.assistantId, convId, {
      isProcessing: false,
    });
  }
  ctx.endTurn({ conversationId: convId, reason: "cancelled" });
}
