import { useEffect, useRef, useState } from "react";

import { useAutoGreetStore } from "@/domains/chat/auto-greet-store";
import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import {
  hasAssistantMessage,
  shouldClearFirstMessageGateOnConversationChange,
} from "@/domains/chat/utils/chat";

export interface AutoGreetGateResult {
  show: boolean;
  timedOut: boolean;
}

export function useAutoGreetGate(
  activeConversationId: string | null,
  hasPendingPreChatMessage: boolean,
  onboardingDraftConversationId: string | null,
): AutoGreetGateResult {
  const autoGreetPending = useAutoGreetStore.use.expectingFirstMessage();
  // The post-hatch greeting folds into the materialized snapshot as it streams;
  // a freshly hatched conversation has no persisted history yet, so the snapshot
  // is the right (and sufficient) place to watch for the first assistant message.
  const snapshot = useChatSessionStore.use.snapshot();
  const firstAssistantMessageArrived = hasAssistantMessage(snapshot?.messages);
  const [timedOut, setTimedOut] = useState(false);

  useEffect(() => {
    if (hasPendingPreChatMessage) {
      useAutoGreetStore.getState().markExpectingFirstMessage();
    }
  }, [hasPendingPreChatMessage]);

  // 2. Clear gate once assistant output appears.
  useEffect(() => {
    if (!autoGreetPending) {
      return;
    }
    if (firstAssistantMessageArrived) {
      setTimedOut(false);
      useAutoGreetStore.getState().clearExpectingFirstMessage();
    }
  }, [autoGreetPending, firstAssistantMessageArrived]);

  useEffect(() => {
    if (!autoGreetPending) {
      setTimedOut(false);
      return;
    }
    const timeout = setTimeout(() => setTimedOut(true), 30_000);
    return () => clearTimeout(timeout);
  }, [autoGreetPending]);

  const lastSeenConvIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeConversationId == null) {
      return;
    }
    const previous = lastSeenConvIdRef.current;
    lastSeenConvIdRef.current = activeConversationId;
    if (
      shouldClearFirstMessageGateOnConversationChange({
        previousConversationId: previous,
        nextConversationId: activeConversationId,
        onboardingDraftConversationId,
        autoGreetPending,
        assistantMessagePresent: firstAssistantMessageArrived,
      })
    ) {
      useAutoGreetStore.getState().clearExpectingFirstMessage();
    }
  }, [
    activeConversationId,
    autoGreetPending,
    firstAssistantMessageArrived,
    onboardingDraftConversationId,
  ]);

  return { show: autoGreetPending, timedOut };
}
