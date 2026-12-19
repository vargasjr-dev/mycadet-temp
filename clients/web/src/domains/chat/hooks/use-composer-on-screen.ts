import { useLocation } from "react-router";

import { useIsMobile } from "@/hooks/use-is-mobile";
import { isConversationChatPath } from "@/utils/routes";

import { showsFullWidthApp } from "@/stores/pane-state";
import { useViewerStore } from "@/stores/viewer-store";

export function useComposerOnScreen(): boolean {
  const mainView = useViewerStore.use.mainView();
  const activeAppId = useViewerStore.use.activeAppId();
  const openedAppState = useViewerStore.use.openedAppState();
  const isMobile = useIsMobile();
  const location = useLocation();

  return (
    isConversationChatPath(location.pathname) &&
    !showsFullWidthApp({
      mainView,
      isMobile,
      activeAppId,
      openedAppId: openedAppState?.appId ?? null,
    })
  );
}
