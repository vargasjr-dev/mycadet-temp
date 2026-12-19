import type { RefObject } from "react";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { recordUpdate } from "@/lib/commit-pressure";
import type { TranscriptItem } from "@/domains/chat/transcript/types";
import {
  classifyScrollPosition,
  decideItemsChangeAction,
  findAnchorIndex,
  findLatestUserAnchorKey,
  haveSameItemKeys,
  isStandaloneCameraFramePrepend,
  shouldGestureLoadOlder,
  type AnchorSnapshot,
  type ScrollMetrics,
} from "@/domains/chat/transcript/transcript-scroll-utils";

import type { TranscriptHandle } from "@/domains/chat/transcript/transcript";

// ---------------------------------------------------------------------------
// Public hook API
// ---------------------------------------------------------------------------

export interface UseTranscriptScrollArgs {
  transcriptRef: RefObject<TranscriptHandle | null>;
  items: TranscriptItem[];
  conversationId: string | null;
  hasMore: boolean;
  isLoadingOlder: boolean;
  onLoadOlder: () => void;
  /** Hidden transcript content stays mounted without measuring or scrolling. */
  isVisible?: boolean;
}

export interface UseTranscriptScrollReturn {
  showScrollToLatest: boolean;
  scrollToLatest: (opts?: { behavior?: "auto" | "smooth" }) => void;
  prepareForDisclosureToggle: () => void;
}

// ---------------------------------------------------------------------------
// Hook implementation
// ---------------------------------------------------------------------------

export function useTranscriptScroll(
  args: UseTranscriptScrollArgs,
): UseTranscriptScrollReturn {
  const {
    transcriptRef,
    items,
    conversationId,
    hasMore,
    isLoadingOlder,
    onLoadOlder,
    isVisible = true,
  } = args;

  // Coerced to boolean so the dep arrays below re-fire exactly once on
  // the 0→N transition (Transcript mounts) without re-firing on every
  // TanStack Query background refetch that produces a new `items` array.
  const hasItems = items.length > 0;

  const [isPinnedToLatest, setIsPinnedToLatest] = useState(true);
  const [showScrollToLatest, setShowScrollToLatest] = useState(false);

  // TODO: migrate to useEffectEvent once it's stable in React.
  const latestRef = useRef({
    items,
    hasMore,
    isLoadingOlder,
    conversationId,
    onLoadOlder,
    isPinnedToLatest,
    showScrollToLatest,
    isVisible,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      items,
      hasMore,
      isLoadingOlder,
      conversationId,
      onLoadOlder,
      isPinnedToLatest,
      showScrollToLatest,
      isVisible,
    };
  }, [
    items,
    hasMore,
    isLoadingOlder,
    conversationId,
    onLoadOlder,
    isPinnedToLatest,
    showScrollToLatest,
    isVisible,
  ]);

  // ---------- Saved anchor for prepend preservation ---------------------
  const savedAnchorRef = useRef<AnchorSnapshot | null>(null);

  const loadOlderInFlightRef = useRef(false);
  const prevIsLoadingOlderRef = useRef(isLoadingOlder);

  // ---------- Lock release on isLoadingOlder true→false transition ------
  //
  // Declared as its own effect (not co-located with the items-effect)
  // so transitions of `isLoadingOlder` that do NOT coincide with an
  // items change cannot accidentally trigger the items-effect's
  // anchor-correct + chain-load work. Declared BEFORE the items-effect
  // so in commits where BOTH `isLoadingOlder` and `items` change
  // (underfilled-viewport prepend), this effect runs first within the
  // commit phase and the items-effect's chain-load branch sees the
  // released lock immediately.
  useLayoutEffect(() => {
    if (prevIsLoadingOlderRef.current && !isLoadingOlder) {
      loadOlderInFlightRef.current = false;
    }
    prevIsLoadingOlderRef.current = isLoadingOlder;
  }, [isLoadingOlder]);

  // ---------- Previous items ref (for change detection) -----------------
  const previousItemsRef = useRef<TranscriptItem[]>(items);

  // ---------- Previous latest-user-anchor key (submit detection) --------
  // Seeded from the initial items so the items-effect's first run on
  // mount does not register a spurious "new anchor" event.
  const previousAnchorKeyRef = useRef<string | null>(
    findLatestUserAnchorKey(items),
  );

  const shouldAutoPinRef = useRef(false);
  const autoPinTimeoutRef = useRef<number | null>(null);
  const previousVisibilityRef = useRef(isVisible);
  const pendingScrollToLatestRef = useRef(false);
  const suppressNextItemsLoadRef = useRef(false);
  const disclosureSuppressionFrameRef = useRef<number | null>(null);
  const renderedMessageIdsRef = useRef<ReadonlySet<string>>(new Set());

  const disengageAutoPin = useCallback(() => {
    shouldAutoPinRef.current = false;
    if (autoPinTimeoutRef.current !== null) {
      clearTimeout(autoPinTimeoutRef.current);
      autoPinTimeoutRef.current = null;
    }
  }, []);

  const engageAutoPin = useCallback(() => {
    shouldAutoPinRef.current = true;
    if (autoPinTimeoutRef.current !== null) {
      clearTimeout(autoPinTimeoutRef.current);
    }
    autoPinTimeoutRef.current = window.setTimeout(() => {
      shouldAutoPinRef.current = false;
      autoPinTimeoutRef.current = null;
    }, 500);
  }, []);

  const clearDisclosureSuppression = useCallback(() => {
    suppressNextItemsLoadRef.current = false;
    if (disclosureSuppressionFrameRef.current !== null) {
      cancelAnimationFrame(disclosureSuppressionFrameRef.current);
      disclosureSuppressionFrameRef.current = null;
    }
  }, []);

  const prepareForDisclosureToggle = useCallback(() => {
    clearDisclosureSuppression();
    suppressNextItemsLoadRef.current = true;
    disclosureSuppressionFrameRef.current = requestAnimationFrame(() => {
      suppressNextItemsLoadRef.current = false;
      disclosureSuppressionFrameRef.current = null;
    });
    disengageAutoPin();
  }, [clearDisclosureSuppression, disengageAutoPin]);

  // Always clear the timer on unmount.
  useEffect(
    () => () => {
      if (autoPinTimeoutRef.current !== null) {
        clearTimeout(autoPinTimeoutRef.current);
      }
      clearDisclosureSuppression();
    },
    [clearDisclosureSuppression],
  );

  useLayoutEffect(() => {
    if (
      isVisible &&
      !previousVisibilityRef.current &&
      (latestRef.current.isPinnedToLatest || pendingScrollToLatestRef.current)
    ) {
      engageAutoPin();
    }
    if (isVisible) {
      pendingScrollToLatestRef.current = false;
    }
    previousVisibilityRef.current = isVisible;
  }, [isVisible, engageAutoPin]);

  // -----------------------------------------------------------------------
  // Conversation switch: reset pinned state and engage the auto-pin
  // window. The items effect + content ResizeObserver will land the
  // viewport on the latest message once the new content is in the DOM,
  // and keep re-pinning across the async layout-settling phase
  // (useViewportMinHeight, late image loads). The window auto-expires
  // before any streaming response could start.
  // -----------------------------------------------------------------------
  useLayoutEffect(() => {
    startTransition(() => {
      setIsPinnedToLatest(true);
      setShowScrollToLatest(false);
    });
    savedAnchorRef.current = null;
    previousItemsRef.current = [];
    // Force the items-effect's submit-detection block to treat the next
    // run as a "new anchor" event so a fresh conversation lands at the
    // latest message even if it happens to share an anchor key with the
    // outgoing one (e.g. seeded fixtures, restored drafts).
    previousAnchorKeyRef.current = null;
    engageAutoPin();
  }, [conversationId, engageAutoPin]);

  useLayoutEffect(() => {
    if (!isVisible) {
      return;
    }
    const prev = previousItemsRef.current;
    previousItemsRef.current = items;
    const latest = latestRef.current;

    const action = decideItemsChangeAction({
      items,
      previousItems: prev,
      conversationId,
      savedAnchor: savedAnchorRef.current,
    });

    switch (action.kind) {
      case "anchor-correct": {
        const transcript = transcriptRef.current;
        const correctAnchor = () => {
          const scrollElement = transcript?.getScrollElement();
          if (!scrollElement) {
            return;
          }
          const heightDelta =
            scrollElement.scrollHeight - action.savedScrollHeight;
          scrollElement.scrollTop = action.savedScrollTop + heightDelta;
          savedAnchorRef.current = null;
        };
        correctAnchor();
        break;
      }
      case "none":
      default:
        break;
    }

    const newAnchorKey = findLatestUserAnchorKey(items);
    const prevAnchorKey = previousAnchorKeyRef.current;
    previousAnchorKeyRef.current = newAnchorKey;
    const anchorChanged =
      newAnchorKey !== null && newAnchorKey !== prevAnchorKey;
    const framePrepend =
      anchorChanged &&
      prevAnchorKey !== null &&
      isStandaloneCameraFramePrepend(
        prev[findAnchorIndex(prev, prevAnchorKey)],
        items[findAnchorIndex(items, newAnchorKey)],
      );
    const isNewAnchor = anchorChanged && !framePrepend;
    if (isNewAnchor) {
      savedAnchorRef.current = null;
      engageAutoPin();
      transcriptRef.current?.scrollToLatest({ behavior: "auto" });
    } else if (
      framePrepend ||
      savedAnchorRef.current ||
      action.kind === "anchor-correct"
    ) {
      // Pagination owns the viewport through subsequent content resizes too.
      disengageAutoPin();
    } else if (
      shouldAutoPinRef.current &&
      items.length > 0 &&
      transcriptRef.current
    ) {
      // First-pass pin during the auto-pin window. The content
      // ResizeObserver will catch any subsequent height changes (async
      // min-height settle, late image loads) and re-pin until the
      // window expires.
      transcriptRef.current.scrollToLatest({ behavior: "auto" });
    }

    // After every items change re-classify the scroll position. The
    // browser does NOT fire a scroll event when scrollHeight grows under
    // a stationary scrollTop (the streaming case), so without this the
    // "Go to Newest" pill would only surface once the user touched the
    // scroll wheel. Read mutable flags from `latest` (synced by the
    // useLayoutEffect declared above this one, so values are fresh for
    // the current commit).
    const el = transcriptRef.current?.getScrollElement();
    if (el) {
      const itemKeysChanged = !haveSameItemKeys(prev, items);
      let hasRenderedProgress = true;
      if (itemKeysChanged) {
        const renderedMessageIds = new Set(
          transcriptRef.current?.getRenderedMessageIds?.() ?? [],
        );
        hasRenderedProgress = [...renderedMessageIds].some(
          (id) => !renderedMessageIdsRef.current.has(id),
        );
        renderedMessageIdsRef.current = renderedMessageIds;
      }
      const classification = classifyScrollPosition(
        {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        },
        {
          hasMore: latest.hasMore,
          isLoadingOlder: latest.isLoadingOlder,
          hasConversation: conversationId !== null,
        },
      );
      if (classification.isPinned !== latest.isPinnedToLatest) {
        recordUpdate("transcript-scroll");
        setIsPinnedToLatest(classification.isPinned);
      }
      if (classification.showScrollToLatest !== latest.showScrollToLatest) {
        recordUpdate("transcript-scroll");
        setShowScrollToLatest(classification.showScrollToLatest);
      }

      // Underfilled viewport: no scroll event can fire, so kick load-older
      // from here. Skip the anchor save during auto-pin (resize observer re-pins).
      // Gate on the synchronous in-flight lock so a chain-load sequence
      // (response prepends → items change → effect re-runs near top) cannot
      // double-fire on a single render cycle. Also gate on the item set
      // actually having changed (see `haveSameItemKeys`): re-firing on a
      // no-progress update would chain-load history the transcript will not
      // show. A real user gesture still reaches load-older: through the
      // scroll handler on a scrollable transcript, and through the gesture
      // listeners on an underfilled one (which emits no scroll events).
      if (
        classification.shouldLoadOlder &&
        !loadOlderInFlightRef.current &&
        itemKeysChanged &&
        hasRenderedProgress &&
        !suppressNextItemsLoadRef.current
      ) {
        if (!shouldAutoPinRef.current) {
          const firstItem = items[0];
          if (firstItem) {
            savedAnchorRef.current = {
              key: firstItem.key,
              scrollTop: el.scrollTop,
              scrollHeight: el.scrollHeight,
            };
          }
        }
        loadOlderInFlightRef.current = true;
        latest.onLoadOlder();
      }
      clearDisclosureSuppression();
    }
  }, [
    items,
    conversationId,
    isVisible,
    transcriptRef,
    clearDisclosureSuppression,
    engageAutoPin,
    disengageAutoPin,
  ]);

  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const el = transcriptRef.current?.getScrollElement() ?? null;
    if (el === observedElRef.current) {
      return;
    }

    resizeObserverRef.current?.disconnect();
    observedElRef.current = el;

    if (!el) {
      resizeObserverRef.current = null;
      return;
    }

    const observer = new ResizeObserver(() => {
      if (!latestRef.current.isVisible || !latestRef.current.isPinnedToLatest) {
        return;
      }
      // A row's own text field outranks the pin: keep the field the user is in
      // on screen rather than scrolling past it to the latest message. Only
      // reachable where the pin would have fired, so a reader who has scrolled
      // away keeps the viewport they chose.
      if (transcriptRef.current?.keepFocusedFieldVisible()) {
        return;
      }
      transcriptRef.current?.scrollToLatest({ behavior: "auto" });
    });
    observer.observe(el);
    resizeObserverRef.current = observer;
  }, [conversationId, transcriptRef, hasItems]);

  // Disconnect observer on hook unmount.
  useEffect(
    () => () => {
      resizeObserverRef.current?.disconnect();
    },
    [],
  );

  // -----------------------------------------------------------------------
  // Content resize re-pin. The *content* element (inner wrapper around
  // all rendered rows) changes size whenever scroll content grows:
  //   - `useViewportMinHeight` setting min-height after first paint
  //   - Late image / web-font loads
  //   - Streaming response items appended
  //   - User-submitted messages adding a new turn
  // While `shouldAutoPinRef` is true, every fire snaps scrollTop back
  // to the visual bottom so the viewport stays at the latest message
  // through all of those async height changes. The 500 ms window
  // ensures streaming alone (which starts after first token / HTTP
  // round-trip) never auto-follows.
  // -----------------------------------------------------------------------
  const contentObserverRef = useRef<ResizeObserver | null>(null);
  const observedContentElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") {
      return;
    }

    const el = transcriptRef.current?.getContentElement?.() ?? null;
    if (el === observedContentElRef.current) {
      return;
    }

    contentObserverRef.current?.disconnect();
    observedContentElRef.current = el;

    if (!el) {
      contentObserverRef.current = null;
      return;
    }

    const observer = new ResizeObserver(() => {
      if (!latestRef.current.isVisible || !shouldAutoPinRef.current) {
        return;
      }
      // Same precedence as the container observer above, inside this
      // observer's own auto-pin window.
      if (transcriptRef.current?.keepFocusedFieldVisible()) {
        return;
      }
      transcriptRef.current?.scrollToLatest({ behavior: "auto" });
    });
    observer.observe(el);
    contentObserverRef.current = observer;
  }, [conversationId, transcriptRef, hasItems]);

  useEffect(
    () => () => {
      contentObserverRef.current?.disconnect();
    },
    [],
  );

  const maybeGestureLoadOlder = useCallback(() => {
    clearDisclosureSuppression();
    const el = transcriptRef.current?.getScrollElement();
    if (!latestRef.current.isVisible || !el || loadOlderInFlightRef.current) {
      return;
    }
    const latest = latestRef.current;
    const wants = shouldGestureLoadOlder(
      {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      },
      {
        hasMore: latest.hasMore,
        isLoadingOlder: latest.isLoadingOlder,
        hasConversation: latest.conversationId !== null,
      },
    );
    if (wants) {
      loadOlderInFlightRef.current = true;
      latest.onLoadOlder();
    }
  }, [clearDisclosureSuppression, transcriptRef]);

  const handleWheelGesture = useCallback(
    (event: WheelEvent) => {
      if (!latestRef.current.isVisible) {
        return;
      }
      disengageAutoPin();
      if (event.deltaY < 0) {
        maybeGestureLoadOlder();
      }
    },
    [disengageAutoPin, maybeGestureLoadOlder],
  );
  const handleTouchGesture = useCallback(() => {
    if (!latestRef.current.isVisible) {
      return;
    }
    disengageAutoPin();
    // Touch direction is unknown without tracking the start point; any drag
    // on an underfilled transcript reads as intent to see more.
    maybeGestureLoadOlder();
  }, [disengageAutoPin, maybeGestureLoadOlder]);
  const handleKeyGesture = useCallback(
    (event: KeyboardEvent) => {
      if (!latestRef.current.isVisible) {
        return;
      }
      disengageAutoPin();
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home"
      ) {
        maybeGestureLoadOlder();
      }
    },
    [disengageAutoPin, maybeGestureLoadOlder],
  );

  useEffect(() => {
    const el = transcriptRef.current?.getScrollElement() ?? null;
    if (!el) {
      return;
    }
    el.addEventListener("wheel", handleWheelGesture, { passive: true });
    el.addEventListener("touchmove", handleTouchGesture, { passive: true });
    el.addEventListener("keydown", handleKeyGesture, { passive: true });
    return () => {
      el.removeEventListener("wheel", handleWheelGesture);
      el.removeEventListener("touchmove", handleTouchGesture);
      el.removeEventListener("keydown", handleKeyGesture);
    };
  }, [
    conversationId,
    transcriptRef,
    handleWheelGesture,
    handleTouchGesture,
    handleKeyGesture,
    hasItems,
  ]);

  // -----------------------------------------------------------------------
  // Stable scroll handler. Reads latest props via the ref pattern.
  // -----------------------------------------------------------------------
  const handleScroll = useCallback(
    (event: Event) => {
      const target = event.currentTarget as HTMLElement | null;
      if (!latestRef.current.isVisible || !target) {
        return;
      }
      const metrics: ScrollMetrics = {
        scrollTop: target.scrollTop,
        scrollHeight: target.scrollHeight,
        clientHeight: target.clientHeight,
      };
      const latest = latestRef.current;
      const suppressDisclosureLoad = suppressNextItemsLoadRef.current;
      clearDisclosureSuppression();
      const classification = classifyScrollPosition(metrics, {
        hasMore: latest.hasMore,
        isLoadingOlder: latest.isLoadingOlder,
        hasConversation: latest.conversationId !== null,
      });

      if (classification.isPinned !== latest.isPinnedToLatest) {
        recordUpdate("transcript-scroll");
        setIsPinnedToLatest(classification.isPinned);
      }
      if (classification.showScrollToLatest !== latest.showScrollToLatest) {
        recordUpdate("transcript-scroll");
        setShowScrollToLatest(classification.showScrollToLatest);
      }

      if (
        classification.shouldLoadOlder &&
        !loadOlderInFlightRef.current &&
        !suppressDisclosureLoad
      ) {
        // Capture the top-most visible item AND the current scrollHeight so
        // the items-effect can restore the reader's viewport after the
        // older-page prepend lands. The restore is
        // `savedScrollTop + (newScrollHeight − savedScrollHeight)`.
        const firstItem = latest.items[0];
        if (firstItem) {
          savedAnchorRef.current = {
            key: firstItem.key,
            scrollTop: metrics.scrollTop,
            scrollHeight: metrics.scrollHeight,
          };
        }
        // Flip the synchronous lock BEFORE firing so re-entrant scroll
        // events within the same gesture see the in-flight state
        // immediately, without waiting for React to commit the parent's
        // `setIsLoadingOlder(true)` and the mirror useEffect to refresh
        // `latestRef`.
        loadOlderInFlightRef.current = true;
        latest.onLoadOlder();
      }
    },
    [clearDisclosureSuppression],
  );

  const scrollToLatest = useCallback(
    (opts?: { behavior?: "auto" | "smooth" }) => {
      savedAnchorRef.current = null;
      if (!latestRef.current.isVisible) {
        pendingScrollToLatestRef.current = true;
        return;
      }
      engageAutoPin();
      transcriptRef.current?.scrollToLatest({
        behavior: opts?.behavior ?? "smooth",
      });
    },
    [transcriptRef, engageAutoPin],
  );

  // -----------------------------------------------------------------------
  // Attach the scroll-event listener. The hook owns its own listener
  // so the orchestrator does not have to wire one externally.
  //
  // Re-runs on `conversationId` so a transcript remount (inside
  // ResizablePanel) re-binds to the newly mounted scroll element.
  // `handleScroll` is stable across renders so it does not contribute
  // to re-binding.
  // -----------------------------------------------------------------------
  useEffect(() => {
    const el = transcriptRef.current?.getScrollElement();
    if (!el) {
      return;
    }
    el.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", handleScroll);
    };
  }, [handleScroll, transcriptRef, conversationId, hasItems]);

  return {
    showScrollToLatest,
    scrollToLatest,
    prepareForDisclosureToggle,
  };
}
