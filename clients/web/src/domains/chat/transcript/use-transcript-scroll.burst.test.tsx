/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createRef } from "react";

import {
  useTranscriptScroll,
  type UseTranscriptScrollArgs,
} from "./use-transcript-scroll";
import type { TranscriptItem } from "./types";

// ---------------------------------------------------------------------------
// Fake scroll element
// ---------------------------------------------------------------------------
//
// A minimal element that lets the test drive `scrollTop`, `scrollHeight`,
// and `clientHeight` directly. The hook's scroll listener attaches via
// `addEventListener("scroll", ...)`, so dispatchEvent on this element
// routes through the listener exactly as a real scroll gesture would.

function createScrollElement(opts: {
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

function makeMessageItem(key: string): TranscriptItem {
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

describe("useTranscriptScroll - load-older burst regression", () => {
  beforeEach(() => {
    // Make sure each test owns a clean DOM.
    document.body.innerHTML = "";
  });

  afterEach(() => {
    cleanup();
  });

  test("burst of scroll events at the top fires onLoadOlder exactly once", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = createScrollElement({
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
      makeMessageItem("m1"),
      makeMessageItem("m2"),
      makeMessageItem("m3"),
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
    const scrollEl = createScrollElement({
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
      makeMessageItem("m1"),
      makeMessageItem("m2"),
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

    const itemsAfterPrepend: TranscriptItem[] = [
      makeMessageItem("m0"),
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
    const scrollEl = createScrollElement({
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

    const items: TranscriptItem[] = [makeMessageItem("m1")];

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
    let onLoadOlderCalls = 0;
    const scrollEl = createScrollElement({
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
      makeMessageItem("m1"),
      makeMessageItem("m2"),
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
    const scrollEl = createScrollElement({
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
      items: [makeMessageItem("m1")],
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
      rerender({ ...args, items: [makeMessageItem("m1")] });
    }
    expect(scans).toBe(initialScans);
    expect(scans).toBe(1);
    rerender({ ...args, isLoadingOlder: true });
    rerender({ ...args, items: [makeMessageItem("m0"), ...args.items] });
    expect(loads).toBe(1);
  });

  test("does not chain-load when a prepended page adds only unmounted messages", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = createScrollElement({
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
    const initialItems = [makeMessageItem("m1")];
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
      items: [makeMessageItem("hidden-old"), ...initialItems],
      conversationId: "c1",
      hasMore: true,
      isLoadingOlder: false,
      onLoadOlder,
    });

    expect(onLoadOlderCalls).toBe(1);
  });

  test("suppresses disclosure layout scroll once without starving explicit or later loads", () => {
    let onLoadOlderCalls = 0;
    const scrollEl = createScrollElement({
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
    const initialItems = [makeMessageItem("m1")];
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
      items: [makeMessageItem("m0"), ...initialItems],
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
      const scrollEl = createScrollElement({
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
      const initialItems = [makeMessageItem("m1")];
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
        items: [...initialItems, makeMessageItem("m2")],
      });
      expect(onLoadOlderCalls).toBe(1);
    } finally {
      globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
    }
  });

  test("applies the prepend correction when a saved anchor is present", () => {
    const scrollEl = createScrollElement({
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
    const initialItems = [makeMessageItem("m1")];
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
      items: [makeMessageItem("m0"), ...initialItems],
      conversationId: "c1",
      hasMore: false,
      isLoadingOlder: false,
      onLoadOlder,
    });

    expect(scrollEl.scrollTop).toBe(400);
  });
});
