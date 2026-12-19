/**
 * Render-decision selectors derived from TurnState + UI context.
 *
 * These pure functions replace the ad-hoc boolean conditions that were
 * previously scattered across the component tree.
 */

import {
  type TurnPhase,
  isSending,
  isThinking,
} from "@/domains/chat/turn-store";

export interface UIContext {
  hasStreamingAssistantMessage: boolean;
  hasStreamingAssistantThinking: boolean;
  /** True when the live assistant message already renders a step stack under
   * `send-user-message`, which is then the turn's one progress label. Gates
   * off the standalone thinking row for the rest of the turn. Always false
   * with the flag off. */
  hasLiveStepStack?: boolean;
  hasPendingSecret: boolean;
  hasPendingConfirmation: boolean;
  hasPendingQuestion: boolean;
  hasPendingContactRequest: boolean;
  hasUncompletedVisibleSurface: boolean;
  /** True when the active conversation is known to be processing even though
   * the local turn reducer was reset by a conversation switch. */
  activeConversationIsProcessing?: boolean;
  /** True when the latest non-queued user message has no following assistant
   * message yet. Used with `activeConversationIsProcessing` to restore the
   * thinking indicator after switching back to an in-flight conversation. */
  hasPendingAssistantResponse?: boolean;
  /** The daemon's authoritative per-conversation `processing` flag, carried on
   * the rolling snapshot (`PaginatedHistoryResult.processing`) and refreshed by
   * every `/messages` reseed. Consumed as an authoritative gate in both
   * directions: `false` means the server considers the turn over, so a `phase`
   * left stuck by a dropped terminal SSE event stops driving the indicator;
   * `true` means the daemon still holds this conversation's processing lock, so
   * {@link isAssistantBusy} reports busy (and the composer offers Stop) even
   * when this client never observed the turn locally. `undefined` (older
   * daemons, or a cold snapshot) leaves phase-only behavior untouched. */
  snapshotProcessing?: boolean;
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export function shouldShowThinkingIndicator(
  phase: TurnPhase,
  activeToolCallCount: number,
  ctx: UIContext,
): boolean {
  if (ctx.snapshotProcessing === false && !ctx.hasPendingAssistantResponse) {
    return false;
  }

  const restoredProcessing =
    ctx.activeConversationIsProcessing === true &&
    ctx.hasPendingAssistantResponse === true;

  return (
    (isSending(phase) || restoredProcessing) &&
    !ctx.hasPendingSecret &&
    !ctx.hasPendingConfirmation &&
    !ctx.hasPendingQuestion &&
    !ctx.hasPendingContactRequest &&
    !ctx.hasUncompletedVisibleSurface &&
    (isThinking(phase) ||
      restoredProcessing ||
      !ctx.hasStreamingAssistantMessage) &&
    // Inline SingleActivity owns the loading state once reasoning is present.
    !ctx.hasStreamingAssistantThinking &&
    // The step stack owns it once a step exists (send-user-message only).
    !ctx.hasLiveStepStack &&
    activeToolCallCount === 0
  );
}

export function isAssistantBusy(phase: TurnPhase, ctx: UIContext): boolean {
  if (ctx.snapshotProcessing === false && !ctx.hasPendingAssistantResponse) {
    return false;
  }

  if (
    ctx.hasPendingSecret ||
    ctx.hasPendingConfirmation ||
    ctx.hasPendingQuestion ||
    ctx.hasPendingContactRequest ||
    ctx.hasUncompletedVisibleSurface
  ) {
    return false;
  }

  return (
    isSending(phase) ||
    ctx.hasStreamingAssistantMessage ||
    ctx.activeConversationIsProcessing === true ||
    ctx.snapshotProcessing === true
  );
}

export function isSendDisabled(ctx: UIContext): boolean {
  return ctx.hasPendingSecret || ctx.hasPendingConfirmation;
}
