import { type RefObject, useEffect } from "react";

import { useQuoteReplyStore } from "@/domains/chat/quote-reply-store";
import {
  isAssistantMessageNode,
  resolveAssistantSelection,
} from "@/domains/chat/resolve-assistant-selection";
import { isNativePlatform } from "@/runtime/native-platform";

const NATIVE_SELECTION_HANDLER = "cadetTextSelection";

declare global {
  interface Window {
    __cadetQuoteReplyFromSelection?: () => void;
    /**
     * Set to `true` by the native iOS shell (only on OS versions that can
     * render the native edit-menu "Reply" item) to advertise that it hosts
     * quote-and-reply natively. Absent on older App Store installs and on OS
     * versions where the native menu is unavailable.
     */
    __cadetNativeQuoteReplyMenu?: boolean;
    webkit?: {
      messageHandlers?: Record<
        string,
        { postMessage: (message: unknown) => void } | undefined
      >;
    };
  }
}

export function hasNativeQuoteReplyMenu(): boolean {
  return (
    typeof window !== "undefined" && window.__cadetNativeQuoteReplyMenu === true
  );
}

export function useNativeQuoteReply(
  containerRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!isNativePlatform()) {
      return;
    }

    const openFromSelection = () => {
      const resolved = resolveAssistantSelection(containerRef.current);
      if (!resolved) {
        return;
      }
      useQuoteReplyStore.getState().openReplyBubble({
        quotedText: resolved.text,
        sourceMessageId: resolved.messageId,
        anchorRect: {
          top: resolved.rect.top,
          left: resolved.rect.left + resolved.rect.width / 2,
          width: 0,
          height: 0,
        },
      });
      window.getSelection()?.removeAllRanges();
    };

    const postCanReply = (canReply: boolean) => {
      const handler =
        window.webkit?.messageHandlers?.[NATIVE_SELECTION_HANDLER];
      if (!handler) {
        return;
      }
      handler.postMessage({ canReply });
    };

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      postCanReply(isAssistantMessageNode(target, containerRef.current));
    };

    // `selectionchange` keeps the flag in sync once a real selection exists.
    const handleSelectionChange = () => {
      postCanReply(resolveAssistantSelection(containerRef.current) !== null);
    };

    window.__cadetQuoteReplyFromSelection = openFromSelection;
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("selectionchange", handleSelectionChange);
      if (window.__cadetQuoteReplyFromSelection === openFromSelection) {
        delete window.__cadetQuoteReplyFromSelection;
      }
    };
  }, [containerRef]);
}
