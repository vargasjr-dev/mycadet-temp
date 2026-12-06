import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";

import type { DisplayMessage } from "@/domains/chat/types/types";

import { buildTranscriptItems } from "./build-items";
import type { TranscriptHandle } from "./transcript";
import {
  useTranscriptScroll,
  type UseTranscriptScrollArgs,
} from "./use-transcript-scroll";




const originalResizeObserver = globalThis.ResizeObserver;
let resizeCallbacks: (() => void)[];

beforeEach(() => {
  resizeCallbacks = [];
  globalThis.ResizeObserver = class implements ResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe() {
      resizeCallbacks.push(() => this.callback([], this));
    }
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
});

const frames: DisplayMessage[] = ["f1", "f2", "f3", "f4"].map((id) => ({
  id,
  role: "user",
  isCameraFrame: true,
}));
function project(messages: DisplayMessage[]) {
  return buildTranscriptItems({
    messages,
    pendingSecret: null,
    pendingConfirmation: null,
    isThinking: false,
  });
}

function createHarness(
  initialMessages = frames.slice(2),
  initialHeight = 1800,
) {
  let renderedMessages = initialMessages;
  const scrollElement = document.createElement("div");
  const contentElement = document.createElement("div");
  scrollElement.append(contentElement);
  Object.defineProperty(scrollElement, "scrollHeight", {
    configurable: true,
    value: initialHeight,
  });
  Object.defineProperty(scrollElement, "clientHeight", {
    configurable: true,
    value: 800,
  });
  const scrollToLatest = mock(() => {
    scrollElement.scrollTop = Math.max(
      0,
      scrollElement.scrollHeight - scrollElement.clientHeight,
    );
  });
  const handle: TranscriptHandle = {
    scrollToLatest,
    scrollToMessage: () => false,
    keepFocusedFieldVisible: () => false,
    getScrollElement: () => scrollElement,
    getContentElement: () => contentElement,
    getViewportHeight: () => 800,
    getRenderedMessageIds: () => renderedMessages.map((message) => message.id),
    getScrollState: () => ({
      distanceFromBottom: 0,
      isPinned: false,
      showScrollToLatest: false,
      shouldLoadOlder: false,
    }),
  };
  const onLoadOlder = mock();
  const initialProps: UseTranscriptScrollArgs = {
    transcriptRef: { current: handle },
    conversationId: "conv-123",
    items: project(initialMessages),
    hasMore: false,
    isLoadingOlder: false,
    onLoadOlder,
  };
  const hook = renderHook(
    (props: UseTranscriptScrollArgs) => useTranscriptScroll(props),
    { initialProps },
  );
  hook.rerender({ ...initialProps, hasMore: true });
  act(() => {
    scrollElement.scrollTop = Math.min(
      100,
      Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight),
    );
    scrollElement.dispatchEvent(new Event("scroll"));
  });
  expect(onLoadOlder).toHaveBeenCalledTimes(1);
  hook.rerender({ ...initialProps, hasMore: true, isLoadingOlder: true });
  scrollToLatest.mockClear();
  return {
    ...hook,
    scrollElement,
    scrollToLatest,
    onLoadOlder,
    update(
      messages: DisplayMessage[],
      isLoadingOlder = false,
      scrollHeight = 2300,
      hasMore = false,
    ) {
      renderedMessages = messages;
      Object.defineProperty(scrollElement, "scrollHeight", {
        configurable: true,
        value: scrollHeight,
      });
      hook.rerender({
        ...initialProps,
        items: project(messages),
        isLoadingOlder,
        hasMore,
      });
    },
  };
}

describe("camera frame pagination scrolling", () => {
  test("chain-loads frames folded into an unchanged host, then stops on no progress or hydration", () => {
    const utterance: DisplayMessage = { id: "speech", role: "user" };
    const harness = createHarness([...frames.slice(2), utterance], 400);
    const firstPage = [...frames.slice(1), utterance];
    expect(project(firstPage).map((item) => item.key)).toEqual(["speech"]);

    harness.update(firstPage, false, 450, true);
    expect(harness.onLoadOlder).toHaveBeenCalledTimes(2);

    harness.update(firstPage, true, 450, true);
    harness.update([...frames, utterance], false, 500, true);
    expect(harness.onLoadOlder).toHaveBeenCalledTimes(3);

    harness.update([...frames, utterance], true, 500, true);
    const unchanged = [...frames, utterance].map((message) => ({ ...message }));
    harness.update(unchanged, false, 500, true);
    expect(harness.onLoadOlder).toHaveBeenCalledTimes(3);

    harness.update(
      [
        {
          ...frames[0]!,
          attachments: [
            {
              id: "attachment-1",
              filename: "frame.png",
              mimeType: "image/png",
              sizeBytes: 1,
              previewUrl: "https://example.com/frame.png",
            },
          ],
        },
        ...frames.slice(1),
        utterance,
      ],
      false,
      500,
      true,
    );
    expect(harness.onLoadOlder).toHaveBeenCalledTimes(3);
  });

  test.each([false, true])(
    "hydration while loading preserves the saved anchor for the actual prepend (utterance: %j)",
    (withUtterance) => {
      const utterance: DisplayMessage = { id: "speech", role: "user" };
      const tail = withUtterance ? [utterance] : [];
      const harness = createHarness([...frames.slice(2), ...tail]);
      const hydrated: DisplayMessage = {
        ...frames[2]!,
        attachments: [
          {
            id: "att-3",
            filename: "frame.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl: null,
          },
        ],
      };
      harness.update([hydrated, frames[3]!, ...tail], true, 1800);
      expect(harness.scrollElement.scrollTop).toBe(100);
      expect(harness.scrollToLatest).not.toHaveBeenCalled();
      harness.update([frames[0]!, frames[1]!, hydrated, frames[3]!, ...tail]);
      expect(harness.scrollElement.scrollTop).toBe(600);
      expect(harness.scrollToLatest).not.toHaveBeenCalled();
    },
  );

  test.each(["into", "above"])(
    "preserves the viewport when paging %s the latest frame group",
    (location) => {
      const harness = createHarness();
      const messages =
        location === "into"
          ? frames
          : [{ id: "older", role: "assistant" as const }, ...frames.slice(2)];
      harness.update(messages);
      expect(harness.scrollElement.scrollTop).toBe(600);
      expect(harness.scrollToLatest).not.toHaveBeenCalled();
      act(() => {
        for (const resize of resizeCallbacks) {
          resize();
        }
      });
      expect(harness.scrollToLatest).not.toHaveBeenCalled();
      expect(harness.scrollElement.scrollTop).toBe(600);
    },
  );

  test.each([false, true])(
    "a genuine utterance rehosting the frames pins even during pagination (loading: %j)",
    (isLoadingOlder) => {
      const harness = createHarness();
      harness.update(
        [...frames, { id: "speech", role: "user" }],
        isLoadingOlder,
      );
      expect(harness.scrollToLatest).toHaveBeenCalled();
      expect(harness.scrollElement.scrollTop).toBe(1500);
      const count = harness.scrollToLatest.mock.calls.length;
      act(() => {
        for (const resize of resizeCallbacks) {
          resize();
        }
      });
      expect(harness.scrollToLatest.mock.calls.length).toBeGreaterThan(count);
    },
  );

  test("a distinct new user turn still pins when older frames arrive in the same update", () => {
    const harness = createHarness();
    harness.update([
      ...frames,
      { id: "response", role: "assistant" },
      { id: "new-submit", role: "user" },
    ]);
    expect(harness.scrollToLatest).toHaveBeenCalled();
    expect(harness.scrollElement.scrollTop).toBe(1500);
  });

  test("a keep appended during pagination preserves the same run and viewport", () => {
    const harness = createHarness();
    harness.update([
      ...frames,
      { id: "f5", role: "user", isCameraFrame: true },
    ]);
    expect(harness.scrollElement.scrollTop).toBe(600);
    expect(harness.scrollToLatest).not.toHaveBeenCalled();
    act(() => {
      for (const resize of resizeCallbacks) {
        resize();
      }
    });
    expect(harness.scrollToLatest).not.toHaveBeenCalled();
  });
});

// merged from clients/web/src/domains/chat/transcript/use-transcript-scroll.burst.test.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Regression tests for the load-older burst bug.
 *
 * Bug: when the user scrolls to the top, the browser fires many scroll
 * events (~60/sec). Each one was independently calling `onLoadOlder()`
 * because the `isLoadingOlder` prop took a React commit + useEffect to
 * propagate into the hook's `latestRef` mirror — by the time the lock
 * landed, 5–20 events had already fired, overwriting `savedAnchorRef`
 * with progressively different scrollTop values and producing jittery
 * scroll restoration after the prepend.
 *
 * Fix: synchronous `loadOlderInFlightRef` that flips true the moment
 * we fire, gating subsequent triggers within the same gesture, and a
 * mirror useEffect that syncs from the prop on settle.
 *
 * These tests mount the real hook against a fake scroll element and
 * dispatch real DOM scroll events — the pure-function test suite in
 * `use-transcript-scroll.test.ts` cannot catch this class of bug
 * because it never exercises the latestRef commit timing.
 */

// ---------------------------------------------------------------------------
// Fake scroll element
// ---------------------------------------------------------------------------
//
// A minimal element that lets the test drive `scrollTop`, `scrollHeight`,
// and `clientHeight` directly. The hook's scroll listener attaches via
// `addEventListener("scroll", ...)`, so dispatchEvent on this element
// routes through the listener exactly as a real scroll gesture would.

function use_transcript_scroll__createScrollElement(opts: {
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
}): HTMLDivElement {
  const el = document.createElement("div");
  let scrollTop = opts.scrollTop ?? 0;
  let scrollHeight = opts.scrollHeight ?? 5000;
  let clientHeight = opts.clientHeight ?? 800;

  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
    set: (v: number) => {
      scrollHeight = v;
    },
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
    set: (v: number) => {
      clientHeight = v;
    },
  });
  return el;
}

function use_transcript_scroll__makeMessageItem(key: string): TranscriptItem {
  return {
    key,
    kind: "message",
    message: {
      id: key,
      role: "user",
      content: "x",
      conversationId: "c1",
      createdAt: 0,
    } as any,
  };
}

// ---------------------------------------------------------------------------

describe("useTranscriptScroll — load-older burst regression", () => {
  beforeEach(() => {
    // Make sure each test owns a clean DOM.
    document.body.innerHTML = "";
  });

  afterEach(() => {
    cleanup();
  });

  test("burst of scroll events at the top fires onLoadOlder exactly once", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 500,
      scrollHeight: 5000,
      clientHeight: 800,
    });
    document.body.appendChild(scrollEl);

    const transcriptRef = createRef<{
      scrollToLatest: (opts?: { behavior?: "auto" | "smooth" }) => void;
      getScrollElement: () => HTMLDivElement | null;
    } | null>();
    (transcriptRef as any).current = {
      scrollToLatest: () => {},
      getScrollElement: () => scrollEl,
    };

    const items: TranscriptItem[] = [
      use_transcript_scroll__makeMessageItem("m1"),
      use_transcript_scroll__makeMessageItem("m2"),
      use_transcript_scroll__makeMessageItem("m3"),
    ];

    const initialArgs: UseTranscriptScrollArgs = {
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    };

    renderHook((args: UseTranscriptScrollArgs) => useTranscriptScroll(args), {
      initialProps: initialArgs,
    });

    // Move scrollTop into the load-older window (<= 200 px) and fire
    // a burst of scroll events WITHOUT rerendering the hook. This is the
    // exact pattern that produced the bug: the parent's
    // `setIsLoadingOlder(true)` cannot reach the hook between events.
    act(() => {
      scrollEl.scrollTop = 50;
      for (let i = 0; i < 20; i += 1) {
        scrollEl.dispatchEvent(new Event("scroll"));
      }
    });

    expect(onLoadOlderCalls).toBe(1);
  });

  test("after a settled load (isLoadingOlder true→false), a new burst at the top fires again", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 500,
      scrollHeight: 5000,
      clientHeight: 800,
    });
    document.body.appendChild(scrollEl);

    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
      },
    };

    const items: TranscriptItem[] = [
      use_transcript_scroll__makeMessageItem("m1"),
      use_transcript_scroll__makeMessageItem("m2"),
    ];

    const { rerender } = renderHook(
      (args: UseTranscriptScrollArgs) => useTranscriptScroll(args),
      {
        initialProps: {
          transcriptRef: transcriptRef as any,
          items,
          conversationId: "c1",
          hasMore: true,
          isLoadingOlder: false,
          onLoadOlder: () => {
            onLoadOlderCalls += 1;
          },
        },
      },
    );

    // First burst → fires once.
    act(() => {
      scrollEl.scrollTop = 50;
      for (let i = 0; i < 10; i += 1) {
        scrollEl.dispatchEvent(new Event("scroll"));
      }
    });
    expect(onLoadOlderCalls).toBe(1);

    // Parent flips isLoadingOlder=true (simulating fetch in flight).
    rerender({
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: true,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    });

    // Burst while loading → blocked.
    act(() => {
      for (let i = 0; i < 10; i += 1) {
        scrollEl.dispatchEvent(new Event("scroll"));
      }
    });
    expect(onLoadOlderCalls).toBe(1);

    // Page lands: items prepended, isLoadingOlder flips back to false.
    // Scroll restoration would normally bump scrollTop away from the
    // top — simulate that here so the next burst is at the new top.
    const itemsAfterPrepend: TranscriptItem[] = [
      use_transcript_scroll__makeMessageItem("m0"),
      ...items,
    ];
    scrollEl.scrollTop = 400; // restored to mid-page
    rerender({
      transcriptRef: transcriptRef as any,
      items: itemsAfterPrepend,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    });

    // User scrolls back to the top → a NEW burst should fire onLoadOlder
    // exactly once more (total = 2).
    act(() => {
      scrollEl.scrollTop = 30;
      for (let i = 0; i < 10; i += 1) {
        scrollEl.dispatchEvent(new Event("scroll"));
      }
    });
    expect(onLoadOlderCalls).toBe(2);
  });

  test("failed load (true→false without items change) still releases the lock", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 50,
      scrollHeight: 5000,
      clientHeight: 800,
    });
    document.body.appendChild(scrollEl);

    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
      },
    };

    const items: TranscriptItem[] = [
      use_transcript_scroll__makeMessageItem("m1"),
    ];

    const { rerender } = renderHook(
      (args: UseTranscriptScrollArgs) => useTranscriptScroll(args),
      {
        initialProps: {
          transcriptRef: transcriptRef as any,
          items,
          conversationId: "c1",
          hasMore: true,
          isLoadingOlder: false,
          onLoadOlder: () => {
            onLoadOlderCalls += 1;
          },
        },
      },
    );

    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderCalls).toBe(1);

    // Loading flips on, then back off WITHOUT items changing (fetch
    // failed or returned an empty page). The lock should release so a
    // user-initiated retry can fire.
    rerender({
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: true,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    });
    rerender({
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    });

    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderCalls).toBe(2);
  });

  test("isLoadingOlder transition without items change does not auto-fire onLoadOlder", () => {
    // Bug repro: parent's `transcriptPagination.isLoadingOlder` mirror
    // useEffect runs at urgent priority while `setMessages` runs inside
    // `startTransition` (in `use-conversation-history.ts`). That can
    // produce an intermediate commit where `isLoadingOlder` transitions
    // true→false BEFORE the older-page items have prepended. The
    // previous items-effect implementation listed `isLoadingOlder` in
    // its dep array, so this intermediate commit re-fired the effect
    // even though items hadn't changed — and the body would:
    //   - release the in-flight lock,
    //   - have `decideItemsChangeAction` return "anchor-correct" on a
    //     key still present in the unchanged list (consuming
    //     `savedAnchorRef` on a heightDelta=0 no-op), and
    //   - re-classify + chain-load fire `onLoadOlder()` again because
    //     the user is still near the top and the lock just released.
    // Result: scrolling to the top loads older pages two-at-a-time.
    //
    // Fix: trim items-effect deps to `[items, conversationId, ...]`
    // only, move the lock-release into its own `useLayoutEffect`
    // keyed on `isLoadingOlder`, and read other mutable values via
    // `latestRef`. An `isLoadingOlder` transition no longer reaches
    // the items-effect at all.
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 30,
      scrollHeight: 5000,
      clientHeight: 800,
    });
    document.body.appendChild(scrollEl);

    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
      },
    };

    const items: TranscriptItem[] = [
      use_transcript_scroll__makeMessageItem("m1"),
      use_transcript_scroll__makeMessageItem("m2"),
    ];

    const onLoadOlder = () => {
      onLoadOlderCalls += 1;
    };

    const { rerender } = renderHook(
      (args: UseTranscriptScrollArgs) => useTranscriptScroll(args),
      {
        initialProps: {
          transcriptRef: transcriptRef as any,
          items,
          conversationId: "c1",
          hasMore: true,
          isLoadingOlder: false,
          onLoadOlder,
        },
      },
    );

    // User scrolls into the load-older window → fires once.
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderCalls).toBe(1);

    // Parent flips loading on (mirror useEffect commit).
    rerender({
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: true,
      onLoadOlder,
    });

    // Parent flips loading off BEFORE the items have prepended (the
    // urgent vs. transition priority split). scrollTop is still 30 —
    // no anchor restoration could possibly have happened because no
    // items changed. The hook must NOT auto-fire onLoadOlder here.
    rerender({
      transcriptRef: transcriptRef as any,
      items,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder,
    });

    expect(onLoadOlderCalls).toBe(1);

    // Lock is released → a fresh user-initiated scroll still fires.
    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderCalls).toBe(2);
  });

  test("text updates do not scan rendered ids again", () => {
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 800,
    });
    let scans = 0;
    let loads = 0;
    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
        getRenderedMessageIds: () => {
          scans += 1;
          return ["m1"];
        },
      },
    };
    const args: UseTranscriptScrollArgs = {
      transcriptRef: transcriptRef as any,
      items: [use_transcript_scroll__makeMessageItem("m1")],
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder: () => {
        loads += 1;
      },
    };
    const { rerender } = renderHook(
      (props: UseTranscriptScrollArgs) => useTranscriptScroll(props),
      { initialProps: args },
    );
    const initialScans = scans;
    for (let i = 0; i < 10; i += 1) {
      rerender({
        ...args,
        items: [use_transcript_scroll__makeMessageItem("m1")],
      });
    }
    expect(scans).toBe(initialScans);
    expect(scans).toBe(1);
    rerender({ ...args, isLoadingOlder: true });
    rerender({
      ...args,
      items: [use_transcript_scroll__makeMessageItem("m0"), ...args.items],
    });
    expect(loads).toBe(1);
  });

  test("does not chain-load when a prepended page adds only unmounted messages", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 800,
    });
    const renderedIds = ["m1"];
    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
        getRenderedMessageIds: () => renderedIds,
      },
    };
    const initialItems = [use_transcript_scroll__makeMessageItem("m1")];
    const onLoadOlder = () => {
      onLoadOlderCalls += 1;
    };
    const { rerender } = renderHook(
      (args: UseTranscriptScrollArgs) => useTranscriptScroll(args),
      {
        initialProps: {
          transcriptRef: transcriptRef as any,
          items: initialItems,
          conversationId: "c1",
          hasMore: true,
          isLoadingOlder: false,
          onLoadOlder,
        },
      },
    );

    rerender({
      transcriptRef: transcriptRef as any,
      items: initialItems,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: true,
      onLoadOlder,
    });
    rerender({
      transcriptRef: transcriptRef as any,
      items: [
        use_transcript_scroll__makeMessageItem("hidden-old"),
        ...initialItems,
      ],
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder,
    });

    expect(onLoadOlderCalls).toBe(1);
  });

  test("suppresses disclosure layout scroll once without starving explicit or later loads", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 0,
      scrollHeight: 400,
      clientHeight: 800,
    });
    const renderedIds = ["m1"];
    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
        getRenderedMessageIds: () => renderedIds,
      },
    };
    const initialItems = [use_transcript_scroll__makeMessageItem("m1")];
    const args: UseTranscriptScrollArgs = {
      transcriptRef: transcriptRef as any,
      items: initialItems,
      conversationId: "c1",
      hasMore: false,
      isLoadingOlder: false,
      onLoadOlder: () => {
        onLoadOlderCalls += 1;
      },
    };
    const { result, rerender } = renderHook(
      (props: UseTranscriptScrollArgs) => useTranscriptScroll(props),
      { initialProps: args },
    );
    rerender({ ...args, hasMore: true });

    act(() => {
      result.current.prepareForDisclosureToggle();
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(onLoadOlderCalls).toBe(0);

    act(() => {
      scrollEl.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    });
    expect(onLoadOlderCalls).toBe(1);

    rerender({ ...args, hasMore: true, isLoadingOlder: true });
    rerender({ ...args, hasMore: true, isLoadingOlder: false });
    renderedIds.unshift("m0");
    rerender({
      ...args,
      items: [use_transcript_scroll__makeMessageItem("m0"), ...initialItems],
      hasMore: true,
    });
    expect(onLoadOlderCalls).toBe(2);
  });

  test("expires disclosure suppression when layout emits no scroll event", () => {
    let scheduledFrame: FrameRequestCallback | undefined;
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (callback) => {
      scheduledFrame = callback;
      return 1;
    };
    globalThis.cancelAnimationFrame = () => {};
    try {
      let onLoadOlderCalls = 0;
      const scrollEl = use_transcript_scroll__createScrollElement({
        scrollTop: 0,
        scrollHeight: 400,
        clientHeight: 800,
      });
      const renderedIds = ["m1"];
      const transcriptRef = {
        current: {
          scrollToLatest: () => {},
          getScrollElement: () => scrollEl,
          getRenderedMessageIds: () => renderedIds,
        },
      };
      const initialItems = [use_transcript_scroll__makeMessageItem("m1")];
      const args: UseTranscriptScrollArgs = {
        transcriptRef: transcriptRef as any,
        items: initialItems,
        conversationId: "c1",
        hasMore: false,
        isLoadingOlder: false,
        onLoadOlder: () => {
          onLoadOlderCalls += 1;
        },
      };
      const { result, rerender } = renderHook(
        (props: UseTranscriptScrollArgs) => useTranscriptScroll(props),
        { initialProps: args },
      );
      rerender({ ...args, hasMore: true });

      act(() => result.current.prepareForDisclosureToggle());
      expect(scheduledFrame).toBeDefined();
      act(() => scheduledFrame?.(0));

      renderedIds.push("m2");
      rerender({
        ...args,
        hasMore: true,
        items: [...initialItems, use_transcript_scroll__makeMessageItem("m2")],
      });
      expect(onLoadOlderCalls).toBe(1);
    } finally {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
    }
  });

  test("applies the prepend correction when a saved anchor is present", () => {
    const scrollEl = use_transcript_scroll__createScrollElement({
      scrollTop: 100,
      scrollHeight: 1_800,
      clientHeight: 800,
    });
    const transcriptRef = {
      current: {
        scrollToLatest: () => {},
        getScrollElement: () => scrollEl,
        getRenderedMessageIds: () => ["m1"],
      },
    };
    const initialItems = [use_transcript_scroll__makeMessageItem("m1")];
    const onLoadOlder = () => {};
    const { rerender } = renderHook(
      (props: UseTranscriptScrollArgs) => useTranscriptScroll(props),
      {
        initialProps: {
          transcriptRef: transcriptRef as any,
          items: initialItems,
          conversationId: "c1",
          hasMore: false,
          isLoadingOlder: false,
          onLoadOlder,
        },
      },
    );

    rerender({
      transcriptRef: transcriptRef as any,
      items: initialItems,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder,
    });

    act(() => {
      scrollEl.dispatchEvent(new Event("scroll"));
    });
    rerender({
      transcriptRef: transcriptRef as any,
      items: initialItems,
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: true,
      onLoadOlder,
    });
    (scrollEl as unknown as { scrollHeight: number }).scrollHeight = 2_100;
    rerender({
      transcriptRef: transcriptRef as any,
      items: [use_transcript_scroll__makeMessageItem("m0"), ...initialItems],
      conversationId: "c1",
      hasMore: false,
      isLoadingOlder: false,
      onLoadOlder,
    });

    // No reveal step anymore (the session groups are gone): the prepend
    // correction lands immediately — the saved top plus the height delta.
    expect(scrollEl.scrollTop).toBe(400);
  });
});

// merged from clients/web/src/domains/chat/transcript/use-transcript-scroll.visibility.test.tsx
const use_transcript_scroll__ORIGINAL_RESIZE_OBSERVER =
  globalThis.ResizeObserver;
const use_transcript_scroll__OBSERVERS =
  new Set<use_transcript_scroll__FixtureResizeObserver>();

class use_transcript_scroll__FixtureResizeObserver implements ResizeObserver {
  constructor(private callback: ResizeObserverCallback) {
    use_transcript_scroll__OBSERVERS.add(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    use_transcript_scroll__OBSERVERS.delete(this);
  }
  notify() {
    this.callback([], this);
  }
}

function use_transcript_scroll__message(
  id: string,
  role: "user" | "assistant",
): TranscriptItem {
  return {
    kind: "use_transcript_scroll__message",
    key: id,
    use_transcript_scroll__message: { id, role, ...textBody(id) },
  };
}

function use_transcript_scroll__harness(
  isVisible: boolean,
  items = [use_transcript_scroll__message("user-1", "user")],
) {
  const element = document.createElement("div");
  const metrics = {
    scrollTop: 4200,
    scrollHeight: 5000,
    clientHeight: 800,
  };
  let visible = isVisible;
  Object.defineProperties(element, {
    scrollTop: {
      get: () => (visible ? metrics.scrollTop : 0),
      set: (value: number) => {
        metrics.scrollTop = value;
      },
    },
    scrollHeight: { get: () => (visible ? metrics.scrollHeight : 0) },
    clientHeight: { get: () => (visible ? metrics.clientHeight : 0) },
  });
  const scrollToLatest = mock(() => {
    element.scrollTop = element.scrollHeight - element.clientHeight;
  });
  const onLoadOlder = mock(() => {});
  const handle: TranscriptHandle = {
    scrollToLatest,
    scrollToMessage: () => false,
    keepFocusedFieldVisible: () => false,
    getScrollElement: () => element,
    getContentElement: () => element,
    getViewportHeight: () => element.clientHeight,
    getScrollState: () => ({
      distanceFromBottom: 0,
      isPinned: true,
      showScrollToLatest: false,
      shouldLoadOlder: false,
    }),
  };
  let args: UseTranscriptScrollArgs = {
    transcriptRef: { current: handle },
    items,
    conversationId: "conversation-1",
    hasMore: true,
    isLoadingOlder: false,
    isVisible,
    onLoadOlder,
  };
  const hook = renderHook(useTranscriptScroll, { initialProps: args });
  scrollToLatest.mockClear();
  return {
    ...hook,
    element,
    metrics,
    scrollToLatest,
    onLoadOlder,
    rerender(patch: Partial<UseTranscriptScrollArgs>) {
      args = { ...args, ...patch };
      visible = args.isVisible ?? true;
      hook.rerender(args);
    },
    scrollTo(top: number) {
      act(() => {
        element.dispatchEvent(new Event("touchmove"));
        element.scrollTop = top;
        element.dispatchEvent(new Event("scroll"));
      });
    },
  };
}

function use_transcript_scroll__notifyResize() {
  act(() => {
    for (const observer of use_transcript_scroll__OBSERVERS) {
      observer.notify();
    }
  });
}

describe("useTranscriptScroll: hidden document presentation", () => {
  beforeEach(() => {
    globalThis.ResizeObserver = use_transcript_scroll__FixtureResizeObserver;
  });
  afterEach(() => {
    cleanup();
    use_transcript_scroll__OBSERVERS.clear();
    globalThis.ResizeObserver = use_transcript_scroll__ORIGINAL_RESIZE_OBSERVER;
  });

  test("does not page or pin while mounted with hidden geometry", () => {
    const fixture = use_transcript_scroll__harness(false);
    fixture.rerender({
      items: [
        use_transcript_scroll__message("user-1", "user"),
        use_transcript_scroll__message("assistant-1", "assistant"),
      ],
    });
    use_transcript_scroll__notifyResize();
    act(() => fixture.element.dispatchEvent(new Event("scroll")));
    expect(fixture.onLoadOlder).not.toHaveBeenCalled();
    expect(fixture.scrollToLatest).not.toHaveBeenCalled();
  });

  test("keeps the reader's older position through hidden response updates", () => {
    const fixture = use_transcript_scroll__harness(true);
    fixture.scrollTo(1200);
    expect(fixture.result.current.showScrollToLatest).toBe(true);
    fixture.rerender({ isVisible: false });
    fixture.rerender({
      items: [
        use_transcript_scroll__message("user-1", "user"),
        use_transcript_scroll__message("assistant-1", "assistant"),
      ],
    });
    use_transcript_scroll__notifyResize();
    expect(fixture.result.current.showScrollToLatest).toBe(true);
    expect(fixture.onLoadOlder).not.toHaveBeenCalled();
    expect(fixture.scrollToLatest).not.toHaveBeenCalled();

    fixture.rerender({ isVisible: true });
    use_transcript_scroll__notifyResize();
    expect(fixture.metrics.scrollTop).toBe(1200);
    expect(fixture.scrollToLatest).not.toHaveBeenCalled();
    expect(fixture.result.current.showScrollToLatest).toBe(true);
  });

  test("initial hidden assistant-only history lands at latest when revealed", async () => {
    const fixture = use_transcript_scroll__harness(false, [
      use_transcript_scroll__message("assistant-1", "assistant"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 550));
    fixture.metrics.scrollTop = 0;
    fixture.rerender({ isVisible: true });
    expect(fixture.metrics.scrollTop).toBe(4200);
    expect(fixture.scrollToLatest).toHaveBeenCalled();
  });

  test("defers a pending older-page anchor correction until reveal", () => {
    const fixture = use_transcript_scroll__harness(true);
    fixture.scrollTo(50);
    expect(fixture.onLoadOlder).toHaveBeenCalledTimes(1);
    fixture.rerender({ isVisible: false, isLoadingOlder: true });
    fixture.metrics.scrollHeight = 6000;
    fixture.rerender({
      isLoadingOlder: false,
      items: [
        use_transcript_scroll__message("older-1", "assistant"),
        use_transcript_scroll__message("user-1", "user"),
      ],
    });
    expect(fixture.metrics.scrollTop).toBe(50);
    expect(fixture.onLoadOlder).toHaveBeenCalledTimes(1);

    fixture.rerender({ isVisible: true });
    expect(fixture.metrics.scrollTop).toBe(1050);
    expect(fixture.onLoadOlder).toHaveBeenCalledTimes(1);
  });

  test("pins a new send on reveal without scrolling the hidden element", () => {
    const fixture = use_transcript_scroll__harness(true);
    fixture.scrollTo(1200);
    fixture.rerender({ isVisible: false });
    act(() => fixture.result.current.scrollToLatest());
    fixture.rerender({
      items: [
        use_transcript_scroll__message("user-1", "user"),
        use_transcript_scroll__message("user-2", "user"),
      ],
    });
    expect(fixture.scrollToLatest).not.toHaveBeenCalled();
    fixture.rerender({ isVisible: true });
    expect(fixture.metrics.scrollTop).toBe(4200);
    expect(fixture.scrollToLatest).toHaveBeenCalled();
  });
});

// merged from clients/web/src/domains/chat/transcript/use-transcript-scroll.focused-field.test.tsx
/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Precedence between the coordinator's layout-driven pins and a text field a
 * transcript row owns.
 *
 * A pin fires only when its observer would otherwise have pinned: the
 * container observer while the thread is pinned to latest, the content
 * observer inside its auto-pin window. Within that, a focused field in the
 * thread wins, and the coordinator asks the transcript handle to keep it on
 * screen instead of scrolling to the latest message. A reader who has scrolled
 * away keeps the viewport they chose, focused field or not.
 */

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Callbacks of every `ResizeObserver` the hook constructs. */
let use_transcript_scroll__observerCallbacks: ResizeObserverCallback[] = [];
let use_transcript_scroll__originalResizeObserver:
  | typeof ResizeObserver
  | undefined;

function use_transcript_scroll__installFakeResizeObserver() {
  use_transcript_scroll__originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      use_transcript_scroll__observerCallbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

/**
 * Fire every observer the hook installed. A shell resize moves both the
 * container and the content element on a real phone, and mount leaves the
 * auto-pin window open, so both are live here and each contributes one call.
 * Counts below are per observer for that reason.
 */
function use_transcript_scroll__fireResize() {
  act(() => {
    for (const callback of use_transcript_scroll__observerCallbacks) {
      callback([], {} as ResizeObserver);
    }
  });
}

/** Scroll element whose geometry the test drives directly. Starts pinned to
 *  the bottom (`scrollTop` at max). */
function use_transcript_scroll__createScrollElement(): HTMLDivElement {
  const el = document.createElement("div");
  let scrollTop = 4200;
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    value: 5000,
  });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 800 });
  return el;
}

function use_transcript_scroll__makeMessageItem(key: string): TranscriptItem {
  return {
    key,
    kind: "message",
    message: {
      id: key,
      role: "user",
      content: "x",
      conversationId: "c1",
      createdAt: 0,
    } as any,
  };
}

/** Mount the coordinator against a stub handle, so these tests exercise the
 *  `TranscriptHandle` abstraction rather than the DOM behind it.
 *  `focusedField` is what the transcript reports back from
 *  `keepFocusedFieldVisible`; the DOM side is covered in
 *  `focused-field.test.ts`. */
function use_transcript_scroll__mountHook(
  scrollEl: HTMLDivElement,
  focusedField: boolean,
) {
  const calls = { scrollToLatest: 0, keepFocusedFieldVisible: 0 };
  const transcriptRef = {
    current: {
      scrollToLatest: () => {
        calls.scrollToLatest += 1;
      },
      keepFocusedFieldVisible: () => {
        calls.keepFocusedFieldVisible += 1;
        return focusedField;
      },
      getScrollElement: () => scrollEl,
      getContentElement: () => scrollEl,
    },
  };

  const args: UseTranscriptScrollArgs = {
    transcriptRef: transcriptRef as any,
    items: [
      use_transcript_scroll__makeMessageItem("m1"),
      use_transcript_scroll__makeMessageItem("m2"),
    ],
    conversationId: "c1",
    hasMore: false,
    isLoadingOlder: false,
    onLoadOlder: () => {},
  };

  renderHook((next: UseTranscriptScrollArgs) => useTranscriptScroll(next), {
    initialProps: args,
  });

  // The mount pass pins on its own (conversation-switch reset); every
  // assertion below is about what a later resize does.
  calls.scrollToLatest = 0;
  calls.keepFocusedFieldVisible = 0;
  return calls;
}

/** Drag the thread away from the bottom, the way a reader taking control
 *  does: the touch closes the auto-pin window, the scroll unpins. */
function use_transcript_scroll__scrollAwayFromBottom(scrollEl: HTMLDivElement) {
  act(() => {
    scrollEl.dispatchEvent(new Event("touchmove"));
    scrollEl.scrollTop = 1000;
    scrollEl.dispatchEvent(new Event("scroll"));
  });
}

// ---------------------------------------------------------------------------

describe("useTranscriptScroll: focused in-transcript field", () => {
  beforeEach(() => {
    use_transcript_scroll__observerCallbacks = [];
    use_transcript_scroll__installFakeResizeObserver();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    cleanup();
    if (use_transcript_scroll__originalResizeObserver) {
      globalThis.ResizeObserver = use_transcript_scroll__originalResizeObserver;
    }
  });

  test("a focused field keeps the viewport instead of pinning to latest", () => {
    const scrollEl = use_transcript_scroll__createScrollElement();
    document.body.appendChild(scrollEl);

    const calls = use_transcript_scroll__mountHook(scrollEl, true);
    use_transcript_scroll__fireResize();

    expect(calls.scrollToLatest).toBe(0);
    expect(calls.keepFocusedFieldVisible).toBe(2);
  });

  test("with no focused field the resize pins to latest", () => {
    const scrollEl = use_transcript_scroll__createScrollElement();
    document.body.appendChild(scrollEl);

    const calls = use_transcript_scroll__mountHook(scrollEl, false);
    use_transcript_scroll__fireResize();

    expect(calls.scrollToLatest).toBe(2);
    expect(calls.keepFocusedFieldVisible).toBe(2);
  });

  test("a reader scrolled away is left alone, focused field or not", () => {
    const scrollEl = use_transcript_scroll__createScrollElement();
    document.body.appendChild(scrollEl);

    const calls = use_transcript_scroll__mountHook(scrollEl, true);
    use_transcript_scroll__scrollAwayFromBottom(scrollEl);
    use_transcript_scroll__fireResize();

    expect(calls.scrollToLatest).toBe(0);
    // Never consulted: neither observer would have pinned, so there is no
    // viewport decision for a focused field to win.
    expect(calls.keepFocusedFieldVisible).toBe(0);
  });
});
