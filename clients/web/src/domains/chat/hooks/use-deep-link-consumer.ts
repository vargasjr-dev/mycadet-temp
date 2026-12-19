import { useEffect } from "react";

import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";
import { usePendingDeepLinkStore } from "@/stores/pending-deep-link-store";

export function useDeepLinkConsumer(): void {
  const pending = usePendingDeepLinkStore.use.pendingComposerMessage();

  useEffect(() => {
    if (pending === null) {
      return;
    }
    const consumed = usePendingDeepLinkStore
      .getState()
      .consumePendingComposerMessage();
    if (consumed === null) {
      return;
    }
    const {
      input,
      restoredDraftConversationId,
      setInput,
      clearRestoredDraftNotice,
    } = useComposerStore.getState();
    const activeConversationId =
      useConversationStore.getState().activeConversationId;
    // A just-restored draft (cold load) is not live typing, so a deeplink may
    // replace it; only genuine typed text blocks the prefill.
    const inputIsRestoredDraft =
      restoredDraftConversationId !== null &&
      restoredDraftConversationId === activeConversationId;
    if (input.trim().length > 0 && !inputIsRestoredDraft) {
      return;
    }
    setInput(consumed);
    // The deeplink supersedes the restored draft, so retire its notice too.
    if (inputIsRestoredDraft) {
      clearRestoredDraftNotice();
    }
  }, [pending]);
}
