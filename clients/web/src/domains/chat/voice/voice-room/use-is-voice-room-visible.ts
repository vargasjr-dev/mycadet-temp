import { useState } from "react";
import { useLocation } from "react-router";

import { isPopoutWindow } from "@/runtime/popout-window";

import { useComposerOnScreen } from "@/domains/chat/hooks/use-composer-on-screen";
import {
  isLiveVoiceSessionActive,
  useIsLiveVoiceSessionOwnedBy,
  useLiveVoiceStore,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { useConversationStore } from "@/stores/conversation-store";

export function useOwningComposerSurfaceVisible(): boolean {
  const state = useLiveVoiceStore.use.state();
  const activeConversationId = useConversationStore.use.activeConversationId();
  const composerOnScreen = useComposerOnScreen();
  const activeComposerOwnsSession =
    useIsLiveVoiceSessionOwnedBy(activeConversationId);

  return (
    isLiveVoiceSessionActive(state) &&
    composerOnScreen &&
    activeComposerOwnsSession
  );
}

/**
 * Whether the voice room should render. See the module docstring for the
 * complement contract with the title-bar session pill, the pop-out
 * exclusion, and the minimize gate.
 */
export function useIsVoiceRoomVisible(): boolean {
  const owningSurfaceVisible = useOwningComposerSurfaceVisible();
  const roomMinimized = useLiveVoiceStore.use.roomMinimized();
  const location = useLocation();
  const [isPopout] = useState(() => isPopoutWindow(location.search));

  return owningSurfaceVisible && !isPopout && !roomMinimized;
}
