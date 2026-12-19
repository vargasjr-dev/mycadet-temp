import { useEffect, useRef } from "react";

import { useConversationStore } from "@/stores/conversation-store";
import { useConversationListQuery } from "@/hooks/conversation-queries";
import { listConversationIdsWithPendingInteractions } from "@/domains/chat/api/interactions";
import { USER_PROMPT_INTERACTION_KINDS } from "@mycadet/assistant-api";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { decideGraduationDispatches } from "@/domains/chat/hooks/attention-tracking-utils";
import { reconcileAttentionKeys } from "@/domains/chat/utils/reconcile-attention-keys";
import { useDesktopPreviewStore } from "@/domains/chat/desktop/desktop-preview-store";
import { reconcileDesktopHelp } from "@/domains/chat/desktop/reconcile-desktop-help";

import { useActiveConversation } from "./use-active-conversation";
import { useMarkSeenOnOpen } from "./use-mark-seen-on-open";
import { useSurfaceOnOpen } from "./use-surface-on-open";

interface UseAttentionTrackingParams {
  /** From `useAssistantLifecycle` in `ChatLayout`. */
  assistantId: string | null;
  /** From the boot resolution in `ChatLayout`. */
  /**
   * Whether the transcript is on screen. `ChatLayout` reads the route and the
   * viewer, so the answer is resolved once there rather than by each hook
   * that needs it.
   */
  isTranscriptOnScreen: boolean;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useAttentionTracking({
  assistantId,
  isTranscriptOnScreen,
}: UseAttentionTrackingParams) {
  const { conversations } = useConversationListQuery(assistantId);
  const activeConversationId = useConversationStore.use.activeConversationId();
  const processingConversationIds =
    useConversationStore.use.processingConversationIds();

  // Resolve from either list cache (fetching the single row on demand) so a
  // background/scheduled thread opened before its sidebar section is revealed
  // is still marked seen on open.
  const activeConversation = useActiveConversation(
    assistantId,
    activeConversationId,
  );

  const initialAttentionSweepDoneRef = useRef(false);

  useEffect(() => {
    if (assistantId) {
      void reconcileDesktopHelp(assistantId);
    }
  }, [assistantId]);

  // -------------------------------------------------------------------------
  // Mark conversation as seen when opened
  // -------------------------------------------------------------------------
  useMarkSeenOnOpen({
    assistantId,
    activeConversationId,
    activeConversation,
    isTranscriptOnScreen,
  });

  // -------------------------------------------------------------------------
  // Surface a background/scheduled run when opened
  // -------------------------------------------------------------------------
  useSurfaceOnOpen({
    assistantId,
    activeConversationId,
    activeConversation,
  });

  useEffect(() => {
    if (processingConversationIds.size === 0) {
      return;
    }
    const snapshots = useConversationStore.getState().processingSnapshots;
    const graduatingKeys: string[] = [];
    for (const key of processingConversationIds) {
      if (key === activeConversationId) {
        continue;
      }
      const conv = conversations.find((c) => c.conversationId === key);
      if (!conv) {
        continue;
      }
      const snapshot = snapshots.get(key);
      if (
        conv.latestAssistantMessageAt &&
        conv.latestAssistantMessageAt !== snapshot
      ) {
        graduatingKeys.push(key);
      }
    }
    if (graduatingKeys.length === 0) {
      return;
    }

    let cancelled = false;
    (async () => {
      if (!assistantId) {
        return;
      }
      let pendingKeys: Set<string>;
      try {
        pendingKeys =
          await listConversationIdsWithPendingInteractions(assistantId);
      } catch {
        return;
      }
      if (cancelled) {
        return;
      }
      const actions = decideGraduationDispatches(graduatingKeys, pendingKeys);
      for (const action of actions) {
        if (action.type === "ADD_ATTENTION_KEY") {
          useConversationStore
            .getState()
            .addAttentionConversationId(action.key);
        } else {
          useConversationStore
            .getState()
            .removeProcessingConversationId(action.key);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    conversations,
    processingConversationIds,
    activeConversationId,
    assistantId,
  ]);

  useBusSubscription("sse.event", (envelope) => {
    if (!assistantId) {
      return;
    }
    const event = envelope.message;
    if (event.type !== "interaction_resolved") {
      return;
    }
    if (event.kind === "question") {
      useDesktopPreviewStore.getState().resolveHelpSubmission(event.requestId);
    }
    if (!USER_PROMPT_INTERACTION_KINDS.has(event.kind)) {
      return;
    }
    const key = event.conversationId;
    if (!key) {
      return;
    }
    const state = useConversationStore.getState();
    if (key === state.activeConversationId) {
      return;
    }
    if (state.attentionConversationIds.has(key)) {
      state.removeAttentionConversationId(key);
    }
    if (state.processingConversationIds.has(key)) {
      state.removeProcessingConversationId(key);
    }
  });

  useBusSubscription("sse.opened", ({ cause }) => {
    if (!assistantId) {
      return;
    }
    void reconcileDesktopHelp(assistantId);
    if (cause === "fresh") {
      return;
    }
    void reconcileAttentionKeys(assistantId, {
      pruneStale: true,
    });
  });

  // -------------------------------------------------------------------------
  // One-time sweep on mount: seed attention keys for every non-active
  // conversation with a pending interaction. Single bulk request, intersected
  // with the loaded conversations list so we only flag conversations the
  // sidebar actually knows about.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (
      !assistantId ||
      conversations.length === 0 ||
      initialAttentionSweepDoneRef.current
    ) {
      return;
    }
    initialAttentionSweepDoneRef.current = true;

    void reconcileAttentionKeys(assistantId);
  }, [assistantId, conversations]);
}
