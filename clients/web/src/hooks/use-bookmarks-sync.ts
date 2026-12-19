import { useQueryClient } from "@tanstack/react-query";

import { bookmarksGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

export function useBookmarksSync(): void {
  const queryClient = useQueryClient();
  const assistantId = useActiveAssistantId();

  useBusSubscription("sse.event", (envelope) => {
    const type = (envelope.message as { type?: string }).type;
    if (type !== "bookmark.created" && type !== "bookmark.deleted") {
      return;
    }
    if (!assistantId) {
      return;
    }
    void queryClient.invalidateQueries({
      queryKey: bookmarksGetQueryKey({ path: { assistant_id: assistantId } }),
    });
  });
}
