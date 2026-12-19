import { useMemo } from "react";

import {
  groupContentBlocks,
  groupOptionsForMessage,
} from "@/domains/chat/transcript/message-content";
import { useTranscriptMessageById } from "@/domains/chat/hooks/use-transcript-message-by-id";

export function useLiveThinkingText(
  messageId: string | undefined,
  groupIndex: number | undefined,
  thinkingItemIndex?: number,
): string | null {
  const message = useTranscriptMessageById(messageId);
  return useMemo(() => {
    if (!message || groupIndex == null) {
      return null;
    }
    const groups = groupContentBlocks(
      message.contentBlocks ?? [],
      groupOptionsForMessage(message),
    );
    const group = groups[groupIndex];
    if (!group || group.type !== "activity") {
      return null;
    }
    const segments = group.items.flatMap((item) =>
      item.type === "thinking" && item.thinking ? [item.thinking] : [],
    );
    if (thinkingItemIndex == null) {
      return segments.join("\n");
    }
    return segments[thinkingItemIndex] ?? null;
  }, [message, groupIndex, thinkingItemIndex]);
}
