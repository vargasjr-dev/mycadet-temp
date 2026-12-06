/**
 * Mark-seen effect: marks the active conversation as seen when opened,
 * and re-marks it when a new assistant message arrives while the user
 * is viewing it (Part 6 of the LUM-1907 attention-sync fix).
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { createElement } from "react";

import * as sdkGen from "@/generated/daemon/sdk.gen";
import * as conversationCache from "@/utils/conversation-cache";
import * as cacheMutations from "@/utils/conversation-cache-mutations";
import { useConversationStore } from "@/stores/conversation-store";
import { __resetForTesting } from "@/lib/event-bus";

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

// Configurable conversations list returned by useConversationListQuery.
let conversationsImpl: Array<{
  conversationId: string;
  hasUnseenLatestAssistantMessage: boolean;
  [key: string]: unknown;
}> = [];

const markConversationSeenCalls: Array<{
  assistantId: string;
  conversationId: string;
}> = [];
let markConversationSeenImpl: () => Promise<void> = async () => {};

mock.module("@/hooks/conversation-queries", () => ({
  useConversationListQuery: () => ({ conversations: conversationsImpl }),
  useBackgroundConversationListQuery: () => ({ conversations: [] }),
  useScheduledConversationListQuery: () => ({ conversations: [] }),
  useArchivedConversationListQuery: () => ({ conversations: [] }),
  useSectionConversationListQuery: () => ({ conversations: [] }),
}));

// Spread the real modules and override only what this suite drives:
// `mock.module` is process-global, so an enumerated stand-in silently
// breaks every other importer the moment the real module gains an export.
mock.module("@/utils/conversation-cache-mutations", () => ({
  ...cacheMutations,
  markConversationSeenLocal: () => {},
  refreshConversationRow: async () => {},
  prependConversation: () => {},
  removeConversation: () => {},
  resolveDraftKey: () => {},
}));

mock.module("@/utils/conversation-cache", () => ({
  ...conversationCache,
  getConversations: () => conversationsImpl,
  findConversation: () => undefined,
}));

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsSeenPost: (opts: {
    path: { assistant_id: string };
    body: { conversationId: string };
  }) => {
    markConversationSeenCalls.push({
      assistantId: opts.path.assistant_id,
      conversationId: opts.body.conversationId,
    });
    return markConversationSeenImpl().then(() => ({
      data: undefined,
      error: undefined,
      response: { ok: true },
    }));
  },
}));

mock.module("@/domains/chat/api/interactions", () => ({
  listConversationIdsWithPendingInteractions: async () => new Set<string>(),
  getPendingInteractions: async () => ({}),
}));

const { useAttentionTracking } =
  await import("@/domains/chat/hooks/use-attention-tracking");

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  __resetForTesting();
  useConversationStore.getState().reset();
  conversationsImpl = [];
  markConversationSeenCalls.length = 0;
  markConversationSeenImpl = async () => {};
});

afterEach(() => {
  cleanup();
  __resetForTesting();
  useConversationStore.getState().reset();
});

describe("useAttentionTracking — mark-seen effect", () => {
  test("marks the active conversation as seen when it has unseen messages", async () => {
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(markConversationSeenCalls).toEqual([
        { assistantId: "asst-1", conversationId: "conv-1" },
      ]);
    });
  });

  test("does not mark when conversation has no unseen messages", async () => {
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: false },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { wrapper },
    );

    // Yield microtasks to allow any async effects to settle.
    await Promise.resolve();
    await Promise.resolve();
    expect(markConversationSeenCalls).toHaveLength(0);
  });

  test("re-marks active conversation when hasUnseen flips back to true (Part 6)", async () => {
    // Start with an unseen conversation — the first mark-seen fires.
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });

    const { rerender } = renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { wrapper },
    );

    // Wait for the first mark-seen to fire.
    await waitFor(() => {
      expect(markConversationSeenCalls).toHaveLength(1);
    });

    // Simulate: mark succeeds, cache updated to seen (ref resets to null).
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: false },
    ];
    rerender();

    // Now simulate: new assistant message arrives via metadata sync tag,
    // refreshConversationRow updates cache → hasUnseen flips back to true.
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    rerender();

    // The effect should re-fire mark-seen for the same conversation.
    await waitFor(() => {
      expect(markConversationSeenCalls).toHaveLength(2);
      expect(markConversationSeenCalls[1]).toEqual({
        assistantId: "asst-1",
        conversationId: "conv-1",
      });
    });
  });

  test("resets ref on API failure so the next open retries", async () => {
    // Simulate: mark-seen API fails → user navigates away → navigates back.
    // The ref must reset on failure so the retry can fire.
    let callCount = 0;
    markConversationSeenImpl = async () => {
      callCount++;
      if (callCount === 1) {
        throw new Error("429 rate limited");
      }
    };

    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });

    const { rerender } = renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { wrapper },
    );

    // First call fires and fails.
    await waitFor(() => {
      expect(markConversationSeenCalls).toHaveLength(1);
    });

    // Simulate navigating away (different conversation or no conversation).
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
      { conversationId: "conv-2", hasUnseenLatestAssistantMessage: false },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-2");
    });
    rerender();
    await Promise.resolve();

    // Navigate back to the original unread conversation.
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });
    rerender();

    // The ref was reset on failure, so a retry fires.
    await waitFor(() => {
      expect(markConversationSeenCalls).toHaveLength(2);
      expect(markConversationSeenCalls[1]).toEqual({
        assistantId: "asst-1",
        conversationId: "conv-1",
      });
    });
  });

  test("does not fire concurrent mark-seen calls for the same conversation", async () => {
    // Use a deferred promise so we control when the first mark resolves.
    let resolveFirst: (() => void) | null = null;
    markConversationSeenImpl = () =>
      new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });

    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    act(() => {
      useConversationStore.getState().setActiveConversationId("conv-1");
    });

    const { rerender } = renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { wrapper },
    );

    // Wait for first call to fire.
    await waitFor(() => {
      expect(markConversationSeenCalls).toHaveLength(1);
    });

    // While first call is in-flight, simulate another hasUnseen flip.
    // The ref guard should prevent a second call.
    conversationsImpl = [
      { conversationId: "conv-1", hasUnseenLatestAssistantMessage: true },
    ];
    rerender();
    await Promise.resolve();
    await Promise.resolve();

    // Still only 1 call — the ref prevents concurrent marking.
    expect(markConversationSeenCalls).toHaveLength(1);

    // Now resolve the first call and let the ref reset.
    act(() => {
      resolveFirst?.();
    });
    await waitFor(() => {
      // After resolution, the ref resets to null. If hasUnseen is still
      // true, the next render would re-fire. Since we didn't change
      // conversationsImpl, the dep change from the rerender already
      // happened — so no additional call fires automatically.
      expect(markConversationSeenCalls).toHaveLength(1);
    });
  });
});

// merged from clients/web/src/domains/chat/hooks/use-attention-tracking-reconnect-sweep.test.tsx
/**
 * Post-reconnect attention sweep: when the bus-owned SSE connection
 * reopens after a transport hiccup (watchdog / error / resume), refetch
 * the bulk pending-interactions snapshot and reconcile sidebar state.
 *
 * A fresh first-open is owned by the initial-sweep effect — the
 * reconnect handler must not double-fire on `cause === "fresh"`.
 */

// Stub the conversation-list query and the mark-seen endpoint so the
// hook does not try to hit a real backend during renderHook.
mock.module("@/hooks/conversation-queries", () => ({
  useConversationListQuery: () => ({ conversations: [] }),
  useBackgroundConversationListQuery: () => ({ conversations: [] }),
  useScheduledConversationListQuery: () => ({ conversations: [] }),
  useArchivedConversationListQuery: () => ({ conversations: [] }),
  useSectionConversationListQuery: () => ({ conversations: [] }),
}));

// Spread the real modules and override only what this suite drives:
// `mock.module` is process-global, so an enumerated stand-in silently
// breaks every other importer the moment the real module gains an export.
mock.module("@/utils/conversation-cache-mutations", () => ({
  ...cacheMutations,
  markConversationSeenLocal: () => {},
  refreshConversationRow: async () => {},
  prependConversation: () => {},
  removeConversation: () => {},
  resolveDraftKey: () => {},
}));

mock.module("@/utils/conversation-cache", () => ({
  ...conversationCache,
  getConversations: () => [],
  findConversation: () => undefined,
}));

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsSeenPost: async () => ({
    data: undefined,
    error: undefined,
    response: { ok: true },
  }),
}));

// Per-test override slot for the bulk fetch. `mock.module` calls in bun
// pollute every other test file that imports the same module, so we must
// re-declare every export from `@/domains/chat/api/interactions.js`
// (not just the one we drive). The non-driven exports throw a pointer
// back to this file so cross-suite leakage is loud and easy to diagnose.
type BulkFetchImpl = (assistantId: string) => Promise<Set<string>>;
const use_attention_tracking_reconnect_sweep__bulkFetch: {
  current: BulkFetchImpl;
} = {
  current: async () => new Set<string>(),
};

const use_attention_tracking_reconnect_sweep__stubFromOtherTest =
  (name: string) => () => {
    throw new Error(
      `[reconnect-sweep test] ${name} called via a leaked mock.module — ` +
        "another test file is sharing this stub. Re-mock it in the test " +
        "that needs it (see clients/web/src/domains/conversations/" +
        "use-attention-tracking-reconnect-sweep.test.tsx).",
    );
  };

mock.module("@/domains/chat/api/interactions", () => ({
  listConversationIdsWithPendingInteractions: (assistantId: string) =>
    use_attention_tracking_reconnect_sweep__bulkFetch.current(assistantId),
  // Other exports of the module — stubbed loudly so a stale leak surfaces.
  getPendingInteractions: async () => ({ pendingQuestion: null }),
  submitSecretResponse:
    use_attention_tracking_reconnect_sweep__stubFromOtherTest(
      "submitSecretResponse",
    ),
  submitConfirmation:
    use_attention_tracking_reconnect_sweep__stubFromOtherTest(
      "submitConfirmation",
    ),
  submitContactPrompt:
    use_attention_tracking_reconnect_sweep__stubFromOtherTest(
      "submitContactPrompt",
    ),
  submitQuestionResponse:
    use_attention_tracking_reconnect_sweep__stubFromOtherTest(
      "submitQuestionResponse",
    ),
}));

const { useAttentionTracking } =
  await import("@/domains/chat/hooks/use-attention-tracking");

function use_attention_tracking_reconnect_sweep__wrapper({
  children,
}: {
  children: ReactNode;
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return createElement(QueryClientProvider, { client }, children);
}

function use_attention_tracking_reconnect_sweep__publishOpened(
  cause: "fresh" | "error" | "watchdog" | "resume",
) {
  publish("sse.opened", {
    assistantId: "asst-1",
    cause,
  });
}

function use_attention_tracking_reconnect_sweep__mountHook() {
  return renderHook(
    () =>
      useAttentionTracking({
        assistantId: "asst-1",
        isTranscriptOnScreen: true,
      }),
    { use_attention_tracking_reconnect_sweep__wrapper },
  );
}

beforeEach(() => {
  __resetForTesting();
  useConversationStore.getState().reset();
  use_attention_tracking_reconnect_sweep__bulkFetch.current = async () =>
    new Set<string>();
  useDesktopPreviewStore.setState({ submittedHelpRequests: {}, session: null });
});

afterEach(() => {
  cleanup();
  __resetForTesting();
  useConversationStore.getState().reset();
});

describe("useAttentionTracking — post-reconnect sweep", () => {
  test("resuming after a missed resolution restores the desktop to read-only preview", async () => {
    use_attention_tracking_reconnect_sweep__mountHook();
    useDesktopPreviewStore
      .getState()
      .markHelpSubmitted("asst-1", "req-help", "conv-help");
    useDesktopPreviewStore.getState().openFullscreen("asst-1");
    use_attention_tracking_reconnect_sweep__publishOpened("resume");
    await waitFor(() =>
      expect(
        useDesktopPreviewStore.getState().submittedHelpRequests["asst-1"],
      ).toBeUndefined(),
    );
    expect(useDesktopPreviewStore.getState().session?.view).toBe("preview");
  });
  test("does NOT run when cause is 'fresh' (initial-sweep effect handles it)", async () => {
    let calls = 0;
    use_attention_tracking_reconnect_sweep__bulkFetch.current = async () => {
      calls += 1;
      return new Set<string>();
    };

    useConversationStore.getState().addAttentionConversationId("conv-stale");
    use_attention_tracking_reconnect_sweep__mountHook();

    // The initial-sweep effect fires once on mount with an empty
    // conversation list (see the stubbed `useConversationListQuery`)
    // and therefore short-circuits before invoking the fetch. Reset
    // the counter to isolate what the `sse.opened` handler does.
    await waitFor(() => {
      // Allow any mount microtasks to settle.
      expect(true).toBe(true);
    });
    calls = 0;

    use_attention_tracking_reconnect_sweep__publishOpened("fresh");

    // Yield twice — once for the publish microtask, once for any
    // awaited fetch that could have been scheduled.
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(0);
    // And attentionConversationIds are untouched (no reconciliation ran).
    expect(
      useConversationStore
        .getState()
        .attentionConversationIds.has("conv-stale"),
    ).toBe(true);
  });

  for (const cause of ["watchdog", "error", "resume"] as const) {
    test(`runs the sweep when cause is '${cause}' and reconciles attention/processing keys`, async () => {
      // Pre-populate sidebar state:
      //  - conv-stale: in attentionConversationIds but no longer pending → must be removed
      //  - conv-promote: in processingConversationIds AND still pending → must be promoted to attentionConversationIds
      //  - conv-new: not tracked at all but pending → must be added to attentionConversationIds
      //  - conv-active: active key — must NEVER be mutated by the sweep
      useConversationStore.getState().setActiveConversationId("conv-active");
      useConversationStore.getState().addAttentionConversationId("conv-stale");
      useConversationStore.getState().addAttentionConversationId("conv-active");
      useConversationStore
        .getState()
        .addProcessingConversationId("conv-promote");
      useConversationStore
        .getState()
        .addProcessingConversationId("conv-active");

      use_attention_tracking_reconnect_sweep__bulkFetch.current = async () =>
        new Set(["conv-promote", "conv-new", "conv-active"]);

      use_attention_tracking_reconnect_sweep__mountHook();
      use_attention_tracking_reconnect_sweep__publishOpened(cause);

      await waitFor(() => {
        expect(
          useConversationStore
            .getState()
            .attentionConversationIds.has("conv-new"),
        ).toBe(true);
      });

      const state = useConversationStore.getState();
      // Stale attention removed.
      expect(state.attentionConversationIds.has("conv-stale")).toBe(false);
      // Promoted: now in attention, removed from processing.
      expect(state.attentionConversationIds.has("conv-promote")).toBe(true);
      expect(state.processingConversationIds.has("conv-promote")).toBe(false);
      // Newly-pending conversation added to attention.
      expect(state.attentionConversationIds.has("conv-new")).toBe(true);
      // Active conversation untouched in both sets, regardless of the
      // fetch payload — the sweep must skip it.
      expect(state.attentionConversationIds.has("conv-active")).toBe(true);
      expect(state.processingConversationIds.has("conv-active")).toBe(true);
    });
  }

  test("silently no-ops when the bulk fetch throws", async () => {
    useConversationStore.getState().addAttentionConversationId("conv-stale");
    useConversationStore.getState().addProcessingConversationId("conv-promote");

    let invoked = 0;
    use_attention_tracking_reconnect_sweep__bulkFetch.current = async () => {
      invoked += 1;
      throw new Error("network down");
    };

    use_attention_tracking_reconnect_sweep__mountHook();
    use_attention_tracking_reconnect_sweep__publishOpened("watchdog");

    await waitFor(() => {
      expect(invoked).toBe(1);
    });

    // Yield one more tick so any (incorrect) follow-up dispatches would
    // have landed before we assert.
    await Promise.resolve();

    // Sidebar state untouched — keys stay until the next successful sweep.
    const state = useConversationStore.getState();
    expect(state.attentionConversationIds.has("conv-stale")).toBe(true);
    expect(state.processingConversationIds.has("conv-promote")).toBe(true);
  });
});

// merged from clients/web/src/domains/chat/hooks/use-attention-tracking-interaction-resolved.test.tsx
/**
 * Push-based attention reconciliation: an `interaction_resolved` SSE event
 * removes the resolved conversation from both `attentionConversationIds` and
 * `processingConversationIds` without any HTTP polling.
 */

// The hook fetches the conversation list and runs an initial sweep; stub
// both so renderHook does not try to hit a real backend.
mock.module("@/hooks/conversation-queries", () => ({
  useConversationListQuery: () => ({ conversations: [] }),
  useBackgroundConversationListQuery: () => ({ conversations: [] }),
  useScheduledConversationListQuery: () => ({ conversations: [] }),
  useArchivedConversationListQuery: () => ({ conversations: [] }),
  useSectionConversationListQuery: () => ({ conversations: [] }),
}));

// Spread the real modules and override only what this suite drives:
// `mock.module` is process-global, so an enumerated stand-in silently
// breaks every other importer the moment the real module gains an export.
mock.module("@/utils/conversation-cache-mutations", () => ({
  ...cacheMutations,
  markConversationSeenLocal: () => {},
  refreshConversationRow: async () => {},
  prependConversation: () => {},
  removeConversation: () => {},
  resolveDraftKey: () => {},
}));

mock.module("@/utils/conversation-cache", () => ({
  ...conversationCache,
  getConversations: () => [],
  findConversation: () => undefined,
}));

mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdkGen,
  conversationsSeenPost: async () => ({
    data: undefined,
    error: undefined,
    response: { ok: true },
  }),
}));

mock.module("@/domains/chat/api/interactions", () => ({
  listConversationIdsWithPendingInteractions: async () => new Set<string>(),
  getPendingInteractions: async () => ({}),
}));

const { useAttentionTracking } =
  await import("@/domains/chat/hooks/use-attention-tracking");

function use_attention_tracking_interaction_resolved__wrapper({
  children,
}: {
  children: ReactNode;
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return createElement(QueryClientProvider, { client }, children);
}

function use_attention_tracking_interaction_resolved__publishInteractionResolved(payload: {
  requestId: string;
  conversationId: string;
  state: "approved" | "rejected" | "answered" | "cancelled" | "superseded";
  kind?: string;
}) {
  act(() => {
    publish("sse.event", {
      id: `evt-${payload.requestId}`,
      conversationId: payload.conversationId,
      emittedAt: new Date().toISOString(),
      message: {
        type: "interaction_resolved",
        requestId: payload.requestId,
        conversationId: payload.conversationId,
        state: payload.state,
        // Cast through the daemon-mirrored union; tests intentionally feed
        // both user-facing and host-proxy kinds.
        kind: (payload.kind ?? "confirmation") as
          | "confirmation"
          | "secret"
          | "question"
          | "acp_confirmation"
          | "host_bash"
          | "host_file"
          | "host_cu"
          | "host_browser"
          | "host_transfer",
      },
    });
  });
}

beforeEach(() => {
  __resetForTesting();
  useConversationStore.getState().reset();
});

afterEach(() => {
  cleanup();
  __resetForTesting();
  useConversationStore.getState().reset();
});

describe("useAttentionTracking — interaction_resolved subscriber", () => {
  test("a background question resolution unlocks only its assistant and exits interactive mode", () => {
    useDesktopPreviewStore
      .getState()
      .markHelpSubmitted("asst-1", "req-help", "conv-help");
    useDesktopPreviewStore
      .getState()
      .markHelpSubmitted("asst-2", "req-other", "conv-other");
    useDesktopPreviewStore.getState().openFullscreen("asst-1");
    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );
    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-help",
      conversationId: "conv-background",
      state: "answered",
      kind: "question",
    });
    expect(useDesktopPreviewStore.getState().submittedHelpRequests).toEqual({
      "asst-2": { requestId: "req-other", conversationId: "conv-other" },
    });
    expect(useDesktopPreviewStore.getState().session).toEqual({
      assistantId: "asst-1",
      view: "preview",
    });
    useDesktopPreviewStore.setState({
      submittedHelpRequests: {},
      session: null,
    });
  });
  test("removes the conversation from attentionConversationIds", () => {
    useConversationStore.getState().addAttentionConversationId("conv-1");
    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-1"),
    ).toBe(true);

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-1",
      conversationId: "conv-1",
      state: "approved",
    });

    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-1"),
    ).toBe(false);
  });

  test("removes the conversation from processingConversationIds", () => {
    useConversationStore.getState().addProcessingConversationId("conv-2");
    expect(
      useConversationStore.getState().processingConversationIds.has("conv-2"),
    ).toBe(true);

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-2",
      conversationId: "conv-2",
      state: "answered",
      kind: "secret",
    });

    expect(
      useConversationStore.getState().processingConversationIds.has("conv-2"),
    ).toBe(false);
  });

  test("does not touch the active conversation", () => {
    useConversationStore.getState().setActiveConversationId("conv-active");
    useConversationStore.getState().addAttentionConversationId("conv-active");

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-3",
      conversationId: "conv-active",
      state: "approved",
    });

    // Active conversation keeps its attention badge — the open chat view
    // owns the bubble lifecycle directly.
    expect(
      useConversationStore
        .getState()
        .attentionConversationIds.has("conv-active"),
    ).toBe(true);
  });

  test("ignores events with an empty conversationId", () => {
    useConversationStore.getState().addAttentionConversationId("conv-7");

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-7",
      conversationId: "",
      state: "cancelled",
    });

    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-7"),
    ).toBe(true);
  });

  test("superseded state also clears attention", () => {
    useConversationStore.getState().addAttentionConversationId("conv-super");

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-super",
      conversationId: "conv-super",
      state: "superseded",
    });

    expect(
      useConversationStore
        .getState()
        .attentionConversationIds.has("conv-super"),
    ).toBe(false);
  });

  test("only clears state for kinds in the user-facing allowlist (host-proxy and unknown future kinds are ignored)", () => {
    useConversationStore.getState().addProcessingConversationId("conv-host");
    expect(
      useConversationStore
        .getState()
        .processingConversationIds.has("conv-host"),
    ).toBe(true);

    renderHook(
      () =>
        useAttentionTracking({
          assistantId: "asst-1",
          isTranscriptOnScreen: true,
        }),
      { use_attention_tracking_interaction_resolved__wrapper },
    );

    // Host-proxy kinds resolve as intermediate tool steps mid-turn and
    // must not clear the processing indicator. A hypothetical future
    // intermediate kind without a `host_` prefix must also be ignored —
    // the subscriber filters by an explicit allowlist, not by name shape.
    for (const kind of [
      "host_bash",
      "host_file",
      "host_cu",
      "host_browser",
      "host_transfer",
      "future_intermediate_step",
    ]) {
      use_attention_tracking_interaction_resolved__publishInteractionResolved({
        requestId: `req-${kind}`,
        conversationId: "conv-host",
        state: "answered",
        kind,
      });
    }

    expect(
      useConversationStore
        .getState()
        .processingConversationIds.has("conv-host"),
    ).toBe(true);
  });

  test("unsubscribes when assistantId becomes null", () => {
    useConversationStore.getState().addAttentionConversationId("conv-detach");

    const { rerender } = renderHook(
      ({ id }: { id: string | null }) =>
        useAttentionTracking({
          assistantId: id,
          isTranscriptOnScreen: true,
        }),
      {
        use_attention_tracking_interaction_resolved__wrapper,
        initialProps: { id: "asst-1" } as { id: string | null },
      },
    );

    rerender({ id: null });

    // After unsubscribe, the event-resolved subscriber must not fire.
    use_attention_tracking_interaction_resolved__publishInteractionResolved({
      requestId: "req-detach",
      conversationId: "conv-detach",
      state: "approved",
    });

    expect(
      useConversationStore
        .getState()
        .attentionConversationIds.has("conv-detach"),
    ).toBe(true);
  });
});
