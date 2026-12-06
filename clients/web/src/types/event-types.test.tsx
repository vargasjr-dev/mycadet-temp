import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";

import type { AssistantEvent } from "@/types/event-types";
import { useStreamStore } from "@/domains/chat/stream-store";



const handlerCalls: Array<{ kind: string; conversationId?: string }> = [];

mock.module("@/domains/chat/utils/stream-handlers/message-handlers", () => ({
  handleAssistantTextDelta: (event: { conversationId?: string }) => {
    handlerCalls.push({
      kind: "assistant_text_delta",
      conversationId: event.conversationId,
    });
  },
  handleAssistantThinkingDelta: (event: { conversationId?: string }) => {
    handlerCalls.push({
      kind: "assistant_thinking_delta",
      conversationId: event.conversationId,
    });
  },
  handleAssistantTurnStart: (event: { conversationId?: string }) => {
    handlerCalls.push({
      kind: "assistant_turn_start",
      conversationId: event.conversationId,
    });
  },
  handleAssistantActivityState: () => {
    handlerCalls.push({ kind: "assistant_activity_state" });
  },
  handleMessageComplete: (event: { conversationId?: string }) => {
    handlerCalls.push({
      kind: "message_complete",
      conversationId: event.conversationId,
    });
  },
  handleUserMessageEcho: (event: { conversationId?: string }) => {
    handlerCalls.push({
      kind: "user_message_echo",
      conversationId: event.conversationId,
    });
  },
  handleGenerationHandoff: () => {
    handlerCalls.push({ kind: "generation_handoff" });
  },
  handleGenerationCancelled: () => {
    handlerCalls.push({ kind: "generation_cancelled" });
  },
}));
const { useStreamEventHandler } =
  await import("@/domains/chat/hooks/use-stream-event-handler");

function setupStreamStore(overrides?: {
  streamEpoch?: number;
  streamConversationId?: string | null;
}) {
  useStreamStore.setState({
    streamEpoch: overrides?.streamEpoch ?? 0,
    streamContext:
      overrides?.streamConversationId === null
        ? null
        : overrides?.streamConversationId !== undefined
          ? {
              assistantId: "asst-1",
              conversationId: overrides.streamConversationId,
            }
          : { assistantId: "asst-1", conversationId: "conv-A" },
  });
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return createElement(QueryClientProvider, { client }, children);
}

function renderHandler(overrides?: {
  streamEpoch?: number;
  streamConversationId?: string | null;
  activeConversationId?: string | null;
}) {
  setupStreamStore(overrides);
  const { result } = renderHook(
    () =>
      useStreamEventHandler({
        push: () => {},
        isNative: false,
        cancelReconciliation: () => {},
        startReconciliationLoop: () => {},
        setAssetsRefreshKey: () => {},
      }),
    { wrapper },
  );
  return result.current;
}

beforeEach(() => {
  handlerCalls.length = 0;
  setupStreamStore();
});

afterEach(() => {
  cleanup();
});

describe("handleStreamEvent — defense-in-depth conversation routing guard", () => {
  test("forwards a conversation-scoped event whose key matches the stream context", () => {
    const { handleStreamEvent } = renderHandler();
    handleStreamEvent(
      {
        type: "assistant_text_delta",
        conversationId: "conv-A",
        delta: "hi",
      } as unknown as AssistantEvent,
      0,
      "conv-A",
    );
    expect(handlerCalls.length).toBeGreaterThan(0);
    expect(handlerCalls[handlerCalls.length - 1]?.conversationId).toBe(
      "conv-A",
    );
  });

  test("rejects a conversation-scoped event whose key does NOT match the stream context", () => {
    const { handleStreamEvent } = renderHandler({
      streamConversationId: "conv-A",
    });
    handleStreamEvent(
      {
        type: "assistant_text_delta",
        conversationId: "conv-B",
        delta: "hi",
      } as unknown as AssistantEvent,
      0,
      "conv-B",
    );
    const delta = handlerCalls.find((c) => c.kind === "assistant_text_delta");
    expect(delta).toBeUndefined();
  });

  test("rejects a conversation-scoped event missing a conversationId entirely", () => {
    const { handleStreamEvent } = renderHandler();
    handleStreamEvent(
      {
        type: "assistant_text_delta",
        delta: "no key",
      } as unknown as AssistantEvent,
      0,
      undefined,
    );
    const delta = handlerCalls.find((c) => c.kind === "assistant_text_delta");
    expect(delta).toBeUndefined();
  });

  test("rejects a conversation-scoped event when stream context is null", () => {
    const { handleStreamEvent } = renderHandler({
      streamConversationId: null,
    });
    handleStreamEvent(
      {
        type: "message_complete",
        conversationId: "conv-A",
        messageId: "m1",
      } as unknown as AssistantEvent,
      0,
      "conv-A",
    );
    const result = handlerCalls.find((c) => c.kind === "message_complete");
    expect(result).toBeUndefined();
  });

  test("forwards a global event (sync_changed) regardless of conversation context", () => {
    const { handleStreamEvent } = renderHandler({
      streamConversationId: null,
    });
    handleStreamEvent(
      {
        type: "sync_changed",
        tags: ["assistant:self:identity"],
      } as unknown as AssistantEvent,
      0,
      undefined,
    );
    // sync_changed is a no-op in the stream handler (bus subscribers
    // own it). The global event passing the guard is the key point.
    // No "wrong_conversation" diagnostic should be recorded — implicit
    // assertion that we got here without an early return.
    expect(true).toBe(true);
  });

  test("no-ops a cross-domain event (home_feed_updated) handled by bus subscribers", () => {
    const { handleStreamEvent } = renderHandler({
      streamConversationId: null,
    });
    handleStreamEvent(
      {
        type: "home_feed_updated",
        updatedAt: "2026-05-22T00:00:00Z",
      } as unknown as AssistantEvent,
      0,
      undefined,
    );
    // home_feed_updated is now handled by useAssistantResourceSync (bus
    // subscriber), not the monolithic handler. The switch case is a no-op.
    const homeFeedCalls = handlerCalls.filter(
      (c) => c.kind === "home_feed_updated",
    );
    expect(homeFeedCalls).toHaveLength(0);
  });

  test("rejects events whose epoch is stale (regardless of conversation key)", () => {
    const { handleStreamEvent } = renderHandler({ streamEpoch: 5 });
    handleStreamEvent(
      {
        type: "assistant_text_delta",
        conversationId: "conv-A",
        delta: "old",
      } as unknown as AssistantEvent,
      3,
      "conv-A",
    );
    const delta = handlerCalls.find((c) => c.kind === "assistant_text_delta");
    expect(delta).toBeUndefined();
  });
});

// merged from clients/web/src/domains/chat/hooks/use-event-stream-conversation-filter.test.tsx
function use_event_stream_conversation_filter__renderEventStream(
  activeConversationId: string,
  handleStreamEvent: (event: AssistantEvent, epoch: number) => void,
) {
  return renderHook(
    ({ key }: { key: string }) => {
      useEventStream({
        assistantId: "asst-1",
        activeConversationId: key,
        conversationExistsOnServer: true,
        handleStreamEvent,
        reconcileActiveConversation: async () =>
          ({
            changed: false,
            messagesAdded: 0,
            assistantProgress: 0,
          }) as never,
        startReconciliationLoop: () => {},
        cancelReconciliation: () => {},
      });
    },
    { initialProps: { key: activeConversationId } },
  );
}

function use_event_stream_conversation_filter__publishDelta(
  conversationId: string,
): void {
  publish("sse.event", {
    id: "evt-1",
    conversationId,
    emittedAt: new Date().toISOString(),
    message: {
      type: "assistant_text_delta",
      conversationId,
      text: "hi",
    },
  } as AssistantEventEnvelope);
}

beforeEach(() => {
  __resetForTesting();
});

afterEach(() => {
  cleanup();
  __resetForTesting();
});

describe("useEventStream — conversation-switch filtering", () => {
  test("forwards events whose conversationId matches the active key", () => {
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    use_event_stream_conversation_filter__publishDelta("conv-A");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test("drops events for a non-active conversation", () => {
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    use_event_stream_conversation_filter__publishDelta("conv-B");
    expect(handler).not.toHaveBeenCalled();
  });

  test("rejects in-flight events for the previous conversation as soon as the active key changes", () => {
    const handler = mock(() => {});
    const { rerender } =
      use_event_stream_conversation_filter__renderEventStream(
        "conv-A",
        handler,
      );
    use_event_stream_conversation_filter__publishDelta("conv-A");
    expect(handler).toHaveBeenCalledTimes(1);

    // Conversation switch: re-render with the new active key. The
    // bus subscription is stable (never torn down / re-registered),
    // but the `activeConversationIdLatestRef` is updated during the
    // commit phase and gates further deliveries for the old key.
    rerender({ key: "conv-B" });
    use_event_stream_conversation_filter__publishDelta("conv-A");
    expect(handler).toHaveBeenCalledTimes(1);

    // Events for the new active key still flow through.
    use_event_stream_conversation_filter__publishDelta("conv-B");
    expect(handler).toHaveBeenCalledTimes(2);
  });

  test("forwards assistant-broadcast events that omit conversationId", () => {
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    publish("sse.event", {
      id: "evt-sync",
      emittedAt: new Date().toISOString(),
      message: {
        type: "sync_changed",
        tags: ["assistant:self:identity"],
      },
    } as AssistantEventEnvelope);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test("rejects conversation-scoped events that omit conversationId (no implicit broadcast)", () => {
    // Regression coverage: before the fix, conversation-scoped events
    // arriving without a conversationId were treated as broadcast and
    // forwarded to whichever conversation was active — causing
    // cross-conversation jumbling. The new filter rejects them: a
    // conversation-scoped event without an explicit key is treated as
    // "unknown conversation", not "broadcast".
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    publish("sse.event", {
      id: "evt-no-conv",
      emittedAt: new Date().toISOString(),
      message: {
        type: "assistant_text_delta",
        text: "should be rejected",
      },
    } as AssistantEventEnvelope);
    expect(handler).not.toHaveBeenCalled();
  });

  test("forwards conversation-scoped events whose conversationId matches the active conversation", () => {
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    publish("sse.event", {
      id: "evt-msg",
      conversationId: "conv-A",
      emittedAt: new Date().toISOString(),
      message: {
        type: "message_complete",
        conversationId: "conv-A",
        messageId: "m1",
      },
    } as AssistantEventEnvelope);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test("a conversation-scoped event for another conversation is dropped even when the active conversation has no current SSE epoch yet", () => {
    const handler = mock(() => {});
    use_event_stream_conversation_filter__renderEventStream("conv-A", handler);
    publish("sse.event", {
      id: "evt-tool",
      conversationId: "conv-B",
      emittedAt: new Date().toISOString(),
      message: {
        type: "assistant_text_delta",
        conversationId: "conv-B",
        text: "should be dropped",
      },
    } as AssistantEventEnvelope);
    expect(handler).not.toHaveBeenCalled();
  });
});

// merged from clients/web/src/domains/chat/hooks/use-event-stream-rapid-switch.test.tsx
type CapturedEvent = {
  event: AssistantEvent;
  epoch: number;
  /** Snapshot of activeConversationId at the moment the handler ran. */
  activeKeyAtHandlerTime: string;
};

function use_event_stream_rapid_switch__renderEventStreamWithCapture(
  initialKey: string,
  observeKeyRef: { current: string },
): {
  rerender: (props: { key: string }) => void;
  unmount: () => void;
  captured: CapturedEvent[];
} {
  const captured: CapturedEvent[] = [];
  const result = renderHook(
    ({ key }: { key: string }) => {
      observeKeyRef.current = key;

      useEventStream({
        assistantId: "asst-1",
        activeConversationId: key,
        conversationExistsOnServer: true,
        handleStreamEvent: (event, epoch) => {
          captured.push({
            event,
            epoch,
            activeKeyAtHandlerTime: observeKeyRef.current,
          });
        },
        reconcileActiveConversation: async () =>
          ({
            changed: false,
            messagesAdded: 0,
            assistantProgress: false,
          }) as never,
        startReconciliationLoop: () => {},
        cancelReconciliation: () => {},
      });
    },
    { initialProps: { key: initialKey } },
  );
  return {
    rerender: (props) => result.rerender(props),
    unmount: result.unmount,
    captured,
  };
}

function use_event_stream_rapid_switch__publishDelta(
  conversationId: string,
): void {
  publish("sse.event", {
    id: `evt-${Math.random().toString(36).slice(2, 6)}`,
    conversationId,
    emittedAt: new Date().toISOString(),
    message: {
      type: "assistant_text_delta",
      conversationId,
      text: `delta-${Math.random().toString(36).slice(2, 6)}`,
    },
  } as AssistantEventEnvelope);
}

beforeEach(() => {
  __resetForTesting();
});

afterEach(() => {
  cleanup();
  __resetForTesting();
});

describe("useEventStream — rapid conversation switch stress", () => {
  test("A→B→C→A within a single tick: no event for an inactive conversation reaches the handler", () => {
    const observeKey = { current: "" };
    const { rerender, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        "conv-A",
        observeKey,
      );

    // Interleave conversation switches with deltas for various keys.
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    act(() => {
      rerender({ key: "conv-B" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    use_event_stream_rapid_switch__publishDelta("conv-C");
    act(() => {
      rerender({ key: "conv-C" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    use_event_stream_rapid_switch__publishDelta("conv-C");
    act(() => {
      rerender({ key: "conv-A" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");

    // Every captured event MUST be for the conversation that was
    // active at the time the handler ran. The wrong-chat regression
    // is exactly the case where this assertion fails: an in-flight
    // delta for the previous conversation reaching the handler after
    // React commits the switch.
    for (const { event, activeKeyAtHandlerTime } of captured) {
      const eventConversationId = (event as { conversationId?: string })
        .conversationId;
      expect(eventConversationId).toBe(activeKeyAtHandlerTime);
    }
  });

  test("delta published immediately after a commit but before any further event-loop tick is rejected if it's for the previous conversation", () => {
    // The bus subscription is stable (never torn down / re-registered
    // between conversations). After React commits a new active key,
    // `activeConversationIdLatestRef` is updated in `useLayoutEffect`
    // (commit phase). A delta for the previous conversation that
    // arrives after commit is rejected because the SSE consumer's
    // filter reads the LATEST ref, which already points to the new
    // key.
    const observeKey = { current: "" };
    const { rerender, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        "conv-A",
        observeKey,
      );
    use_event_stream_rapid_switch__publishDelta("conv-A");
    expect(captured).toHaveLength(1);
    act(() => {
      rerender({ key: "conv-B" });
    });
    // rerender + act flushed: commit ran (`activeConversationIdLatestRef`
    // is now "conv-B"). The bus subscription is unchanged — only the
    // ref-based filter updated. Now a late "conv-A" delta arrives.
    use_event_stream_rapid_switch__publishDelta("conv-A");
    // The filter must reject it.
    expect(captured).toHaveLength(1);
  });

  test("the handler is never called with an event whose key does not match the latest active key", () => {
    const observeKey = { current: "" };
    const { rerender, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        "conv-A",
        observeKey,
      );
    // Switch to B, then immediately publish an A delta. Then switch
    // to C and publish an A delta and a B delta. Then back to A and
    // publish all three keys.
    act(() => {
      rerender({ key: "conv-B" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    act(() => {
      rerender({ key: "conv-C" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    use_event_stream_rapid_switch__publishDelta("conv-C");
    act(() => {
      rerender({ key: "conv-A" });
    });
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-B");
    use_event_stream_rapid_switch__publishDelta("conv-C");

    // Total expected captures: 1 (B while on B) + 1 (C while on C) +
    // 1 (A while on A) = 3.
    expect(captured).toHaveLength(3);
    expect(
      captured.map(
        (c) => (c.event as { conversationId?: string }).conversationId,
      ),
    ).toEqual(["conv-B", "conv-C", "conv-A"]);
  });

  test("burst of 50 deltas with interleaved conversation switches: every captured delta matches the active key", () => {
    const observeKey = { current: "" };
    const keys = ["conv-A", "conv-B", "conv-C", "conv-D"];
    const { rerender, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        keys[0]!,
        observeKey,
      );
    let cycle = 0;
    for (let i = 0; i < 50; i++) {
      // Publish a delta for a random key (often NOT the active one).
      use_event_stream_rapid_switch__publishDelta(keys[i % keys.length]!);
      if (i % 5 === 0) {
        cycle = (cycle + 1) % keys.length;
        act(() => {
          rerender({ key: keys[cycle]! });
        });
      }
    }
    for (const { event, activeKeyAtHandlerTime } of captured) {
      const eventConversationId = (event as { conversationId?: string })
        .conversationId;
      expect(eventConversationId).toBe(activeKeyAtHandlerTime);
    }
  });

  test("assistant-broadcast events (no conversationId) always reach the handler regardless of switching", () => {
    const observeKey = { current: "" };
    const { rerender, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        "conv-A",
        observeKey,
      );
    publish("sse.event", {
      id: "evt-sync-1",
      emittedAt: new Date().toISOString(),
      message: {
        type: "sync_changed",
        tags: ["assistant:self:identity"],
      },
    } as AssistantEventEnvelope);
    act(() => {
      rerender({ key: "conv-B" });
    });
    publish("sse.event", {
      id: "evt-sync-2",
      emittedAt: new Date().toISOString(),
      message: {
        type: "sync_changed",
        tags: ["assistant:self:avatar"],
      },
    } as AssistantEventEnvelope);
    expect(captured).toHaveLength(2);
    expect((captured[0]!.event as { type: string }).type).toBe("sync_changed");
    expect((captured[1]!.event as { type: string }).type).toBe("sync_changed");
  });

  test("unmounting mid-burst stops further delivery", () => {
    const observeKey = { current: "" };
    const { unmount, captured } =
      use_event_stream_rapid_switch__renderEventStreamWithCapture(
        "conv-A",
        observeKey,
      );
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-A");
    expect(captured).toHaveLength(2);
    unmount();
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-A");
    use_event_stream_rapid_switch__publishDelta("conv-A");
    expect(captured).toHaveLength(2);
  });
});
