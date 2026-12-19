import { useEffect, useRef } from "react";

import { useMarkConversationSeenMutation } from "@/domains/chat/hooks/use-mark-conversation-seen-mutation";
import type { Conversation } from "@/types/conversation-types";

export function useMarkSeenOnOpen({
  assistantId,
  activeConversationId,
  activeConversation,
  isTranscriptOnScreen,
}: {
  assistantId: string | null;
  activeConversationId: string | null;
  activeConversation: Conversation | undefined;
  isTranscriptOnScreen: boolean;
}) {
  const { mutate: markSeen } = useMarkConversationSeenMutation();
  const lastSeenOnOpenConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!assistantId || !activeConversationId || !isTranscriptOnScreen) {
      return;
    }
    if (!activeConversation) {
      return;
    }
    if (!activeConversation.hasUnseenLatestAssistantMessage) {
      return;
    }
    if (lastSeenOnOpenConversationIdRef.current === activeConversationId) {
      return;
    }

    lastSeenOnOpenConversationIdRef.current = activeConversationId;

    markSeen(
      { assistantId, conversationId: activeConversationId },
      {
        // Releasing the guard on settle (not only on success) lets a failed
        // write be retried the next time the effect re-evaluates; the
        // mutation has already rolled its optimistic patch back by then.
        onSettled: () => {
          lastSeenOnOpenConversationIdRef.current = null;
        },
      },
    );
    // `markSeen` is a stable reference from TanStack Query, so listing it
    // does not re-run this effect.
  }, [
    activeConversation,
    activeConversationId,
    assistantId,
    isTranscriptOnScreen,
    markSeen,
  ]);
}
