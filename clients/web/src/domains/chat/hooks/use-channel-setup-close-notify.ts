import { useEffect } from "react";

import { notifyChannelSetupClosed } from "@/domains/chat/channel-setup-close-notify";
import { MOBILE_MEDIA_QUERY } from "@/hooks/use-is-mobile";
import type { ChannelSetupPayload } from "@/stores/viewer-store";
import { useViewerStore } from "@/stores/viewer-store";

export function useChannelSetupCloseNotify(): void {
  useEffect(() => {
    return useViewerStore.subscribe((state, prevState) => {
      const prev = visibleWizard(prevState);
      const now = visibleWizard(state);
      if (!prev || prev === now) {
        return;
      }
      // Same wizard re-shown (e.g. the assistant re-issued ui_show for the
      // channel it already has open): a fresh payload object, not a close.
      if (
        now &&
        now.channel === prev.channel &&
        now.conversationId === prev.conversationId
      ) {
        return;
      }
      if (window.matchMedia(MOBILE_MEDIA_QUERY).matches) {
        return;
      }
      void notifyChannelSetupClosed(prev);
    });
  }, []);
}

function visibleWizard(state: {
  mainView: string;
  activeChannelSetup: ChannelSetupPayload | null;
}): ChannelSetupPayload | null {
  return state.mainView === "channel-setup" ? state.activeChannelSetup : null;
}
