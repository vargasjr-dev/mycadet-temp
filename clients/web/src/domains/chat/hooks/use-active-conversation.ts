import { useEffect, useMemo, useRef } from "react";
import { captureError } from "@/lib/error-reporting/capture-error";
import { useQueryClient } from "@tanstack/react-query";

import type { Conversation } from "@/types/conversation-types";

import {
  useArchivedConversationListQuery,
  useBackgroundConversationListQuery,
  useConversationListQuery,
  useScheduledConversationListQuery,
} from "@/hooks/conversation-queries";
import { useConversationStore } from "@/stores/conversation-store";
import { refreshConversationRow } from "@/utils/conversation-cache-mutations";

export function useActiveConversation(
  assistantId: string | null,
  conversationId: string | null | undefined,
  /** `false` subscribes read-only: no single-row fetch for a cache miss. */
  allowFetch = true,
): Conversation | undefined {
  const queryClient = useQueryClient();
  const { conversations: foreground } = useConversationListQuery(assistantId);
  const { conversations: background } = useBackgroundConversationListQuery(
    assistantId,
    false,
  );
  const { conversations: scheduled } = useScheduledConversationListQuery(
    assistantId,
    false,
  );
  const { conversations: archived } = useArchivedConversationListQuery(
    assistantId,
    false,
  );
  const activeConversation = useMemo(() => {
    if (!conversationId) {
      return undefined;
    }
    return (
      foreground.find((c) => c.conversationId === conversationId) ??
      background.find((c) => c.conversationId === conversationId) ??
      scheduled.find((c) => c.conversationId === conversationId) ??
      archived.find((c) => c.conversationId === conversationId)
    );
  }, [foreground, background, scheduled, archived, conversationId]);

  const fetchedConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!allowFetch || !assistantId || !conversationId) {
      return;
    }
    if (activeConversation) {
      return;
    }
    if (
      useConversationStore.getState().draftConversationIds.has(conversationId)
    ) {
      return;
    }
    if (fetchedConversationIdRef.current === conversationId) {
      return;
    }
    fetchedConversationIdRef.current = conversationId;
    void refreshConversationRow(queryClient, assistantId, conversationId).catch(
      (error) => {
        fetchedConversationIdRef.current = null;
        captureError(error, {
          context: "useActiveConversation.refreshRow",
          bestEffort: true,
        });
      },
    );
  }, [
    allowFetch,
    assistantId,
    conversationId,
    activeConversation,
    queryClient,
  ]);

  return activeConversation;
}
