import { useEffect } from "react";

import { publish } from "@/lib/event-bus";
import { setNotificationTapHandler } from "@/runtime/notifications";
import type { NotificationTapPayload } from "@/runtime/notification-taps";
import { getActiveAssistantId } from "@/stores/resolved-assistant-store";

function resolveCurrentTapAssistant(payload: NotificationTapPayload): boolean {
  const identity = payload.identity;
  if (!identity) {
    return false;
  }
  return getActiveAssistantId() === identity.assistantId;
}

export function useNotificationTapNavigation(): void {
  useEffect(() => {
    if (window.location.search.includes("popout=1")) {
      return;
    }
    setNotificationTapHandler((payload) => {
      if (!payload.conversationId) {
        return;
      }
      if (!payload.identity) {
        publish("deeplink.openThread", { threadId: payload.conversationId });
        return;
      }
      if (!resolveCurrentTapAssistant(payload)) {
        return;
      }
      publish("deeplink.openThread", { threadId: payload.conversationId });
    });
  }, []);
}
