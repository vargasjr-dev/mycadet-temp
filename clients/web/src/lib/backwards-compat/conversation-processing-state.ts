import { useActiveConversation } from "@/domains/chat/hooks/use-active-conversation";
import { useAssistantSupports } from "@/lib/backwards-compat/utils";
import { useConversationStore } from "@/stores/conversation-store";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

const MIN_VERSION = "0.8.8";

/**
 * Resolve whether the active conversation is processing.
 *
 * - `>= 0.8.8`: trust the server flag alone.
 * - `< 0.8.8` (or version not yet hydrated): OR the server flag with the
 *   client optimistic mirror, preserving the legacy belt-and-suspenders
 *   behavior for daemons that may not surface `isProcessing` on the wire.
 */
export function useActiveConversationIsProcessing(): boolean {
  const serverOwnsProcessingState = useAssistantSupports(MIN_VERSION);

  const assistantId = useActiveAssistantId();
  const activeConversationId = useConversationStore.use.activeConversationId();
  const processingConversationIds =
    useConversationStore.use.processingConversationIds();

  // Cache-only read (`enabled: false`): the chat view owns the fetch via
  // its own `useActiveConversation` call; here we only subscribe to the
  // row the SSE turn lifecycle keeps fresh.
  const serverIsProcessing = useActiveConversation(
    assistantId,
    activeConversationId,
    false,
  )?.isProcessing;

  if (serverOwnsProcessingState) {
    return serverIsProcessing === true;
  }

  const isMarkedProcessingLocally =
    activeConversationId != null &&
    processingConversationIds.has(activeConversationId);
  return isMarkedProcessingLocally || serverIsProcessing === true;
}
