/**
 * Orchestrates the message pipeline: reconciliation, stream event
 * handling, SSE subscription, active-conversation message sync, and
 * latest-message refresh.
 *
 * These hooks form a strict dependency chain where intermediate values
 * (handleStreamEvent) never escape to the parent. Only the values
 * needed by external consumers are exposed.
 */

import { type Dispatch, type SetStateAction, useCallback } from "react";

import { useNavigate } from "react-router";

import { useIsNativePlatform } from "@/runtime/native-platform";
import { useMessageReconciliation } from "@/domains/chat/hooks/use-message-reconciliation";
import { useStreamEventHandler } from "@/domains/chat/hooks/use-stream-event-handler";
import { useEventStream } from "@/domains/chat/hooks/use-event-stream";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { getClientId } from "@/lib/client-identity";
import { parseConversationSyncTag } from "@/lib/sync/types";
import { useConversationStore } from "@/stores/conversation-store";
import type {
  ReconcileActiveConversationResult,
  ReconcileTrigger,
} from "@/domains/chat/hooks/use-message-reconciliation";

// ---------------------------------------------------------------------------
// Params
// ---------------------------------------------------------------------------

export interface UseMessageLifecycleParams {
  assistantId: string | null;
  activeConversationId: string | null;
  conversationExistsOnServer: boolean;
  latestPageOldestTimestamp: number | null;
  setAssetsRefreshKey: Dispatch<SetStateAction<number>>;
}

// ---------------------------------------------------------------------------
// Return
// ---------------------------------------------------------------------------

export interface UseMessageLifecycleReturn {
  startReconciliationLoop: (epoch: number) => void;
  cancelReconciliation: () => void;
  reconcileActiveConversation: (
    trigger: ReconcileTrigger,
    authoritative?: boolean,
  ) => Promise<ReconcileActiveConversationResult>;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useMessageLifecycle({
  assistantId,
  activeConversationId,
  conversationExistsOnServer,
  latestPageOldestTimestamp,
  setAssetsRefreshKey,
}: UseMessageLifecycleParams): UseMessageLifecycleReturn {
  const navigate = useNavigate();
  const isNative = useIsNativePlatform();

  // Thin wrapper matching StreamHandlerContext.router.push signature.
  const push = useCallback(
    (url: string) => {
      void navigate(url);
    },
    [navigate],
  );

  const {
    startReconciliationLoop,
    cancelReconciliation,
    reconcileActiveConversation,
  } = useMessageReconciliation({
    latestPageOldestTimestamp,
  });

  const { handleStreamEvent } = useStreamEventHandler({
    push,
    isNative,
    cancelReconciliation,
    startReconciliationLoop,
    setAssetsRefreshKey,
  });

  useEventStream({
    assistantId,
    activeConversationId,
    conversationExistsOnServer,
    handleStreamEvent,
    reconcileActiveConversation,
    startReconciliationLoop,
    cancelReconciliation,
  });

  useBusSubscription("sse.event", (envelope) => {
    if (!assistantId) {
      return;
    }
    const event = envelope.message;
    if (event.type !== "sync_changed") {
      return;
    }
    if (event.originClientId && event.originClientId === getClientId()) {
      return;
    }
    const currentActiveId =
      useConversationStore.getState().activeConversationId;
    if (!currentActiveId) {
      return;
    }
    for (const tag of event.tags) {
      const parsed = parseConversationSyncTag(tag);
      if (
        parsed &&
        parsed.resource === "messages" &&
        parsed.conversationId === currentActiveId
      ) {
        // Authoritative: the daemon says this conversation's messages
        // changed, and the change may sit on a loaded page older than the
        // latest one the reconcile fetches (a channel deletion of an older
        // row), so every loaded page refetches rather than only when the
        // latest page differs.
        void reconcileActiveConversation("sync_tag", true);
        return;
      }
    }
  });

  return {
    startReconciliationLoop,
    cancelReconciliation,
    reconcileActiveConversation,
  };
}
