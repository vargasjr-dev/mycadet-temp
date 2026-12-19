import { useConversationStore } from "@/stores/conversation-store";
import { isSending, useTurnStore } from "@/domains/chat/turn-store";

export type TurnTerminalReason =
  | "complete"
  | "cancelled"
  | "error"
  | "session_error"
  | "timeout"
  | "rescued";

export interface EndTurnArgs {
  /**
   * Conversation whose processing key should be cleared. Optional
   * because some terminal events (e.g. stream errors with no surviving
   * stream context) can't identify the conversation; the turn-store
   * still transitions, the processing-key clear is skipped.
   */
  conversationId: string | null | undefined;
  reason: TurnTerminalReason;
  /**
   * Required when `reason === "rescued"`. Scopes the polling-rescue
   * dispatch to a specific turn id so a rescue resolved during a
   * follow-up turn can't accidentally idle the new active turn.
   */
  rescuedTurnId?: string | null;
}

export function endTurn(args: EndTurnArgs): void {
  const turn = useTurnStore.getState();

  if (args.reason === "rescued") {
    const isStaleRescue =
      !isSending(turn.phase) ||
      (args.rescuedTurnId != null && turn.activeTurnId !== args.rescuedTurnId);
    if (isStaleRescue) {
      return;
    }
    turn.onPollReconciled(args.rescuedTurnId ?? undefined);
  } else {
    switch (args.reason) {
      case "complete":
        turn.completeTurn();
        break;
      case "cancelled":
        turn.cancelGeneration();
        break;
      case "error":
        turn.onStreamError();
        break;
      case "session_error":
        turn.onSessionError();
        break;
      case "timeout":
        turn.onTurnTimeout();
        break;
    }
  }

  if (args.conversationId) {
    useConversationStore
      .getState()
      .removeProcessingConversationId(args.conversationId);
  }
}
