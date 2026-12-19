import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Distance (px) from the bottom within which we treat the user as "pinned". */
const PIN_THRESHOLD = 80;

export interface UseStickToBottomReturn {
  // Callback ref so the scroll listener follows the node across remounts (see impl).
  scrollRef: (node: HTMLDivElement | null) => void;
  showScrollToLatest: boolean;
  scrollToLatest: () => void;
}

function isNearBottom(el: HTMLElement): boolean {
  const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
  return distance <= PIN_THRESHOLD;
}

export function useStickToBottom(contentKey: unknown): UseStickToBottomReturn {
  const nodeRef = useRef<HTMLDivElement | null>(null);
  // Whether the user is currently pinned to the bottom. Seeded true so a fresh
  // run lands at the latest block.
  const pinnedRef = useRef(true);
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);

  const pinToBottom = useCallback(() => {
    const el = nodeRef.current;
    if (!el) {
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, []);

  const reclassify = useCallback(() => {
    const el = nodeRef.current;
    if (!el) {
      return;
    }
    const pinned = isNearBottom(el);
    pinnedRef.current = pinned;
    setShowScrollToLatest((prev) => (prev === !pinned ? prev : !pinned));
  }, []);

  const scrollToLatest = useCallback(() => {
    pinnedRef.current = true;
    pinToBottom();
    setShowScrollToLatest(false);
  }, [pinToBottom]);

  const scrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      const prev = nodeRef.current;
      if (prev) {
        prev.removeEventListener("scroll", reclassify);
      }
      nodeRef.current = node;
      if (!node) {
        return;
      }
      node.addEventListener("scroll", reclassify, { passive: true });
      // Land at the latest (or surface the affordance) on (re)mount.
      if (pinnedRef.current) {
        node.scrollTop = node.scrollHeight;
      } else {
        reclassify();
      }
    },
    [reclassify],
  );

  // Re-pin (or surface the affordance) whenever the content identity changes.
  // useLayoutEffect so the pin lands before paint and there's no visible jump.
  useLayoutEffect(() => {
    if (pinnedRef.current) {
      pinToBottom();
    } else {
      reclassify();
    }
  }, [contentKey, pinToBottom, reclassify]);

  return { scrollRef, showScrollToLatest, scrollToLatest };
}
