import { useEffect } from "react";

import { useChatSessionStore } from "@/domains/chat/chat-session-store";
import { emptyHistory } from "@/domains/chat/transcript/rolling-snapshot";
import { useConversationStore } from "@/stores/conversation-store";

import { useIsLiveVoiceSessionOwnedBy } from "./live-voice-store";

export function useSeedLiveVoiceSnapshot(): void {
  const activeConversationId = useConversationStore.use.activeConversationId();
  const ownsActiveConversation =
    useIsLiveVoiceSessionOwnedBy(activeConversationId);

  useEffect(() => {
    if (!ownsActiveConversation || activeConversationId == null) {
      return;
    }
    // Read (don't subscribe) the snapshot: seed only a genuinely unseeded
    // draft, so an existing conversation's own history seed is never clobbered.
    if (useChatSessionStore.getState().snapshot !== null) {
      return;
    }
    useChatSessionStore
      .getState()
      .seedSnapshot(activeConversationId, emptyHistory());
  }, [ownsActiveConversation, activeConversationId]);
}
