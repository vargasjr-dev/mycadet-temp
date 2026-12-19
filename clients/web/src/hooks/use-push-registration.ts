import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

import { useBusSubscription } from "@/hooks/use-bus-subscription";
import {
  isFocusedNotificationConversation,
  postForegroundRemotePush,
} from "@/runtime/notifications";
import {
  registerForRemotePush,
  setForegroundPushHandler,
} from "@/runtime/push-registration";

/**
 * Registers for native remote push whenever an assistant is active.
 *
 * @param assistantId - current assistant; `null` disables registration
 */
export function usePushRegistration(assistantId: string | null): void {
  const { pathname } = useLocation();
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);

  useBusSubscription("app.resume", () => {
    if (assistantId) {
      void registerForRemotePush(assistantId);
    }
  });

  useEffect(() => {
    if (!assistantId) {
      return;
    }
    setForegroundPushHandler((notification) => {
      postForegroundRemotePush(notification, {
        shouldSuppressConversation: (conversationId) =>
          isFocusedNotificationConversation(
            conversationId,
            pathnameRef.current,
          ),
      });
    });
    void registerForRemotePush(assistantId);
    return () => setForegroundPushHandler(null);
  }, [assistantId]);
}
