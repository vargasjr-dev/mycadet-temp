import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type { HistoryPaginationResult } from "@/domains/chat/transcript/use-history-pagination";
import type { BackgroundTaskEntry } from "@/domains/chat/background-task-store";
import { useBackgroundTaskStore } from "@/domains/chat/background-task-store";
import { useChatSessionStore } from "@/domains/chat/chat-session-store";

import { spyOn } from "bun:test";




import {
  type HistoryCache,
  type HistoryPaginationResult,
} from "@/domains/chat/transcript/use-history-pagination";

// ---------------------------------------------------------------------------
// Module mocks.
//
// `use-history-pagination` is stubbed so the test drives the post-load
// (data-apply) effect directly: `isSuccess: true` + a non-zero `dataUpdatedAt`
// runs it once, and `backgroundToolCompletions` carries the persisted-history
// payload under test. The interactions API is stubbed to `{}` so the effect's
// async pending-interaction restore makes no network call and stays a no-op —
// the synchronous background-task seed is all this test asserts on.
// ---------------------------------------------------------------------------
const realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");

let currentCompletions: BackgroundTaskEntry[] | undefined;

function paginationStub(): HistoryPaginationResult {
  return {
    messages: [],
    latestPage: undefined,
    subagentNotifications: undefined,
    backgroundToolCompletions: currentCompletions,
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: async () => {},
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    dataUpdatedAt: 1,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...realPaginationModule,
  useHistoryPagination: paginationStub,
}));

mock.module("@/domains/chat/api/interactions", () => ({
  getPendingInteractions: async () => ({}),
}));

const { useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

const queryClient = new QueryClient();

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function renderHistory() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    { wrapper: Wrapper },
  );
}

function terminalEntry(id: string): BackgroundTaskEntry {
  return {
    id,
    toolName: "bash",
    conversationId: "conv-A",
    command: "echo hi",
    startedAt: 1,
    status: "completed",
    exitCode: 0,
    output: "hi",
    completedAt: 2,
  };
}

function runningEntry(id: string): BackgroundTaskEntry {
  return {
    id,
    toolName: "bash",
    conversationId: "conv-A",
    command: "sleep 99",
    startedAt: 1,
    status: "running",
  };
}

beforeEach(() => {
  currentCompletions = undefined;
  useBackgroundTaskStore.getState().reset();
});

afterEach(() => {
  cleanup();
  useBackgroundTaskStore.getState().reset();
  useChatSessionStore.setState({ snapshot: null, optimisticSends: [] });
});

describe("useConversationHistory — seed background tasks from history", () => {
  test("seeds a terminal card from persisted history", () => {
    /**
     * The daemon's in-memory completed ring is gone after a restart, so a
     * completed bash card must be reconstructed from the durable history
     * aggregate on conversation load.
     */
    // GIVEN history carries one terminal background-task completion
    currentCompletions = [terminalEntry("bg-done")];

    // WHEN the conversation loads
    renderHistory();

    // THEN the store holds a terminal entry keyed by that bg id
    const entry = useBackgroundTaskStore.getState().byId["bg-done"];
    expect(entry?.status).toBe("completed");
    expect(useBackgroundTaskStore.getState().orderedIds).toContain("bg-done");
  });

  test("upgrades a live running entry to terminal without duplicating it", () => {
    /**
     * A live `running` entry and its persisted terminal share the same bg id;
     * the idempotent terminal-wins merge must fold the history metadata in
     * rather than appending a second row.
     */
    // GIVEN a live running task is already in the store for the same id
    useBackgroundTaskStore.setState({
      byId: { "bg-done": runningEntry("bg-done") },
      orderedIds: ["bg-done"],
    });
    // AND history carries the terminal completion for that id
    currentCompletions = [terminalEntry("bg-done")];

    // WHEN the conversation loads
    renderHistory();

    // THEN the entry is upgraded in place (terminal status + filled metadata)
    const entry = useBackgroundTaskStore.getState().byId["bg-done"];
    expect(entry?.status).toBe("completed");
    expect(entry?.exitCode).toBe(0);
    expect(entry?.completedAt).toBe(2);
    // AND it is not duplicated in the order list
    expect(useBackgroundTaskStore.getState().orderedIds).toEqual(["bg-done"]);
  });

  test("leaves a live running entry absent from history untouched", () => {
    /**
     * Seeding must not retire or regress a still-running task that history
     * doesn't mention — `retireMissing` stays owned by the live rehydration
     * hook, which skips terminal entries.
     */
    // GIVEN a live running task with no matching history completion
    useBackgroundTaskStore.setState({
      byId: { "bg-live": runningEntry("bg-live") },
      orderedIds: ["bg-live"],
    });
    // AND history carries a terminal completion for a different id
    currentCompletions = [terminalEntry("bg-done")];

    // WHEN the conversation loads
    renderHistory();

    // THEN the unrelated running task is left running
    expect(useBackgroundTaskStore.getState().byId["bg-live"]?.status).toBe(
      "running",
    );
    // AND the history completion is still seeded alongside it
    expect(useBackgroundTaskStore.getState().byId["bg-done"]?.status).toBe(
      "completed",
    );
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-history-reconnect-refetch.test.tsx
// ---------------------------------------------------------------------------
// Module mock — `@/domains/chat/transcript/use-history-pagination`.
//
// Stub the TanStack Query layer so the test exercises only the reconnect →
// refetch wiring. `invalidate` is the spy under test; `isSuccess: false`
// keeps the data-apply effect (and its downstream interaction/surface
// fetches) dormant.
// ---------------------------------------------------------------------------
const use_conversation_history_reconnect_refetch__realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");

let use_conversation_history_reconnect_refetch__invalidateSpy = mock(
  async () => {},
);

function use_conversation_history_reconnect_refetch__paginationStub(): HistoryPaginationResult {
  return {
    messages: [],
    latestPage: undefined,
    subagentNotifications: undefined,
    backgroundToolCompletions: undefined,
    isLoading: false,
    isSuccess: false,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: use_conversation_history_reconnect_refetch__invalidateSpy,
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    dataUpdatedAt: 0,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...use_conversation_history_reconnect_refetch__realPaginationModule,
  useHistoryPagination:
    use_conversation_history_reconnect_refetch__paginationStub,
}));

// real gate reads auth/lifecycle/org stores that are out of scope here.

const { useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

// The hook reads `useQueryClient()` (for surface cache writes and the
// turn-end history reseed), so it must render inside a provider.
const use_conversation_history_reconnect_refetch__queryClient =
  new QueryClient();

function use_conversation_history_reconnect_refetch__Wrapper({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <QueryClientProvider
      client={use_conversation_history_reconnect_refetch__queryClient}
    >
      {children}
    </QueryClientProvider>
  );
}

function use_conversation_history_reconnect_refetch__renderHistory(
  activeConversationId: string | null = "conv-A",
) {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId,
      }),
    { wrapper: use_conversation_history_reconnect_refetch__Wrapper },
  );
}

const use_conversation_history_reconnect_refetch__invalidateQueriesSpy = spyOn(
  use_conversation_history_reconnect_refetch__queryClient,
  "invalidateQueries",
);

beforeEach(() => {
  __resetForTesting();
  use_conversation_history_reconnect_refetch__invalidateSpy = mock(
    async () => {},
  );
  use_conversation_history_reconnect_refetch__invalidateQueriesSpy.mockClear();
  useChatSessionStore.setState({
    snapshot: null,
    optimisticSends: [],
    previousConversationId: null,
    previousAssistantId: null,
    draftConversationIdResolution: false,
  });
  useComposerStore.getState().fullReset();
  useComposerStore.getState().setInput("");
});

afterEach(() => {
  cleanup();
  __resetForTesting();
  useChatSessionStore.setState({
    snapshot: null,
    optimisticSends: [],
    previousConversationId: null,
    previousAssistantId: null,
    draftConversationIdResolution: false,
  });
  useComposerStore.getState().fullReset();
  useComposerStore.getState().setInput("");
  useConversationStore.getState().removeProcessingConversationId("conv-A");
  useConversationStore.getState().removeProcessingConversationId("conv-B");
  useTurnStore.setState({ phase: "idle" });
});

describe("useConversationHistory — refetch on SSE reopen", () => {
  test("keeps composer state when the same history consumer becomes active again", () => {
    useChatSessionStore.setState({
      previousAssistantId: "asst-1",
      previousConversationId: "conv-A",
      draftConversationIdResolution: false,
    });
    useComposerStore.getState().setInput("Unsent draft");
    useComposerStore.getState().addPathReferences(["/example/project-notes"]);

    const { rerender } = renderHook(
      () =>
        useConversationHistory({
          assistantId: "asst-1",
          activeConversationId: "conv-A",
        }),
      {
        wrapper: use_conversation_history_reconnect_refetch__Wrapper,
      },
    );

    rerender({});

    expect(useComposerStore.getState().input).toBe("Unsent draft");
    expect(useComposerStore.getState().attachments).toMatchObject([
      {
        kind: "path-reference",
        path: "/example/project-notes",
      },
    ]);
    expect(useChatSessionStore.getState().previousAssistantId).toBe("asst-1");
    expect(useChatSessionStore.getState().previousConversationId).toBe(
      "conv-A",
    );
  });

  test("refetches history when the connection reopens after a resume", () => {
    /**
     * A resume reopen (return-from-background) past the daemon's 30s replay
     * ring must refetch `/messages` so an idle conversation's persisted tail
     * appears without a manual refresh.
     */
    // GIVEN an active conversation with a mounted history hook
    use_conversation_history_reconnect_refetch__renderHistory("conv-A");

    // WHEN the bus reopens its SSE connection with a resume cause
    publish("sse.opened", { assistantId: "asst-1", cause: "resume" });

    // THEN the history query is invalidated to pull the latest snapshot
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).toHaveBeenCalledTimes(1);
  });

  test.each([["error"], ["watchdog"], ["debug"]] as const)(
    "refetches history on a '%s' reconnect",
    (cause) => {
      /**
       * Every non-initial reopen is a catch-up opportunity: the connection
       * was previously established, so the snapshot may have advanced while
       * it was down.
       */
      // GIVEN an active conversation with a mounted history hook
      use_conversation_history_reconnect_refetch__renderHistory("conv-A");

      // WHEN the bus reopens with a transport-recovery / debug cause
      publish("sse.opened", { assistantId: "asst-1", cause });

      // THEN the history query is invalidated
      expect(
        use_conversation_history_reconnect_refetch__invalidateSpy,
      ).toHaveBeenCalledTimes(1);
    },
  );

  test("does not refetch on the first 'fresh' open", () => {
    /**
     * The initial connect's `refetchOnMount` already loaded the snapshot, so
     * a fresh open must not trigger a redundant second fetch.
     */
    // GIVEN an active conversation with a mounted history hook
    use_conversation_history_reconnect_refetch__renderHistory("conv-A");

    // WHEN the bus reports the first fresh open
    publish("sse.opened", { assistantId: "asst-1", cause: "fresh" });

    // THEN no extra history refetch is issued
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).not.toHaveBeenCalled();
  });

  test("does not refetch on a cold-start 'anchor' reopen", () => {
    /**
     * The anchor bounce fires immediately after the fresh load with the ring
     * still warm, so the ring replay — not a refetch — is the catch-up.
     */
    // GIVEN an active conversation with a mounted history hook
    use_conversation_history_reconnect_refetch__renderHistory("conv-A");

    // WHEN the bus reopens for the cold-start anchor replay
    publish("sse.opened", { assistantId: "asst-1", cause: "anchor" });

    // THEN no history refetch is issued
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).not.toHaveBeenCalled();
  });

  test("ignores reopens for a different assistant", () => {
    /**
     * The bus is assistant-global; a reopen for another assistant must not
     * refetch the active assistant's conversation.
     */
    // GIVEN an active conversation for asst-1
    use_conversation_history_reconnect_refetch__renderHistory("conv-A");

    // WHEN a reopen arrives for a different assistant
    publish("sse.opened", { assistantId: "asst-other", cause: "resume" });

    // THEN the active assistant's history is not refetched
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).not.toHaveBeenCalled();
  });

  test("does not refetch when there is no active conversation", () => {
    /**
     * With no conversation selected there is nothing to reconcile, so a
     * reopen must be a no-op.
     */
    // GIVEN no active conversation
    use_conversation_history_reconnect_refetch__renderHistory(null);

    // WHEN the bus reopens after a resume
    publish("sse.opened", { assistantId: "asst-1", cause: "resume" });

    // THEN no history refetch is issued
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).not.toHaveBeenCalled();
  });

  test("reseeds history from the server on a passively-observed processing→idle edge", () => {
    /**
     * Channel turns (phone, Slack, Telegram) and other-client sends stream in
     * without a local `useSendMessage`, so `turnPhase` never enters a sending
     * state. They still toggle the conversation's processing flag, so on the
     * processing→idle edge the materialized snapshot must be reseeded from the
     * authoritative server copy — pulled by invalidating the history query. The
     * monotonic seq baseline makes the reseed a no-op when nothing new landed.
     */
    // GIVEN an active conversation marked processing (a server-driven turn
    // streaming in)
    use_conversation_history_reconnect_refetch__renderHistory("conv-A");
    act(() => {
      useConversationStore.getState().markConversationProcessing("conv-A");
    });
    // No reseed while the turn is still in progress.
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).not.toHaveBeenCalled();

    // WHEN the turn finishes and the processing flag clears
    act(() => {
      useConversationStore.getState().removeProcessingConversationId("conv-A");
    });

    // THEN the history query is invalidated so the snapshot reseeds.
    expect(
      use_conversation_history_reconnect_refetch__invalidateSpy,
    ).toHaveBeenCalledTimes(1);
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-history-seed-processing.test.tsx
// ---------------------------------------------------------------------------
// Module mocks.
//
// `use-history-pagination` is stubbed so the test drives the post-load
// (data-apply) effect directly; `latestPage.processing` carries the daemon's
// authoritative flag under test. The interactions API is stubbed to `{}` so
// the effect's async pending-interaction restore makes no network call — the
// synchronous `seedSnapshot` is all this test asserts on.
// ---------------------------------------------------------------------------
const use_conversation_history_seed_processing__realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");

let use_conversation_history_seed_processing__currentProcessing:
  | boolean
  | undefined;

function use_conversation_history_seed_processing__latestPageStub(): PaginatedHistoryResult {
  return {
    messages: [],
    hasMore: false,
    oldestTimestamp: null,
    oldestMessageId: null,
    seq: 10,
    processing: use_conversation_history_seed_processing__currentProcessing,
    backgroundToolCompletions: [],
  };
}

function use_conversation_history_seed_processing__paginationStub(): HistoryPaginationResult {
  return {
    messages: [],
    latestPage: use_conversation_history_seed_processing__latestPageStub(),
    subagentNotifications: undefined,
    backgroundToolCompletions: undefined,
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: async () => {},
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    dataUpdatedAt: 1,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...use_conversation_history_seed_processing__realPaginationModule,
  useHistoryPagination:
    use_conversation_history_seed_processing__paginationStub,
}));

mock.module("@/domains/chat/api/interactions", () => ({
  getPendingInteractions: async () => ({}),
}));

const { useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

const use_conversation_history_seed_processing__queryClient = new QueryClient();

function use_conversation_history_seed_processing__Wrapper({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <QueryClientProvider
      client={use_conversation_history_seed_processing__queryClient}
    >
      {children}
    </QueryClientProvider>
  );
}

function use_conversation_history_seed_processing__renderHistory() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    { wrapper: use_conversation_history_seed_processing__Wrapper },
  );
}

beforeEach(() => {
  use_conversation_history_seed_processing__currentProcessing = undefined;
  useChatSessionStore.setState({ snapshot: null, optimisticSends: [] });
});

afterEach(() => {
  cleanup();
  useChatSessionStore.setState({ snapshot: null, optimisticSends: [] });
});

describe("useConversationHistory — seed carries the authoritative processing flag", () => {
  test("plants processing:false from the fetched page onto the snapshot", () => {
    /**
     * The `snapshotProcessing === false` close-gate and the stream reducer
     * (`nextProcessingState`) can only work from a defined flag, and only the
     * seed can plant one — a snapshot seeded without it is pinned to the
     * `undefined` sentinel for its whole life, leaving a stuck "Thinking…"
     * indicator unrecoverable without a page refresh.
     */
    use_conversation_history_seed_processing__currentProcessing = false;

    use_conversation_history_seed_processing__renderHistory();

    expect(useChatSessionStore.getState().snapshot?.processing).toBe(false);
  });

  test("plants processing:true so a later terminal fold can clear it", () => {
    use_conversation_history_seed_processing__currentProcessing = true;

    use_conversation_history_seed_processing__renderHistory();

    expect(useChatSessionStore.getState().snapshot?.processing).toBe(true);
  });

  test("keeps the undefined sentinel for pages from older daemons", () => {
    use_conversation_history_seed_processing__currentProcessing = undefined;

    use_conversation_history_seed_processing__renderHistory();

    const snapshot = useChatSessionStore.getState().snapshot;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.processing).toBeUndefined();
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-history-processing-revalidate.test.tsx
/**
 * Tests for the server-processing revalidation in `useConversationHistory`.
 *
 * `isAssistantBusy` treats the daemon's snapshot `processing: true` as
 * authoritative, so when nothing local agrees with it (idle phase, conversation
 * not flagged processing) that flag alone renders the busy affordances and no
 * local signal is left to fall. This timer is the only exit from that state.
 *
 * bun:test ships no fake-timer API, so `setInterval` is stubbed to capture the
 * armed timer and its delay instead of waiting one out.
 */

const use_conversation_history_processing_revalidate__realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");

let use_conversation_history_processing_revalidate__currentProcessing:
  | boolean
  | undefined;
let use_conversation_history_processing_revalidate__invalidateCalls = 0;

function use_conversation_history_processing_revalidate__latestPageStub(): PaginatedHistoryResult {
  return {
    messages: [],
    hasMore: false,
    oldestTimestamp: null,
    oldestMessageId: null,
    seq: 10,
    processing:
      use_conversation_history_processing_revalidate__currentProcessing,
    backgroundToolCompletions: [],
  };
}

function use_conversation_history_processing_revalidate__paginationStub(): HistoryPaginationResult {
  return {
    messages: [],
    latestPage:
      use_conversation_history_processing_revalidate__latestPageStub(),
    subagentNotifications: undefined,
    backgroundToolCompletions: undefined,
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: async () => {
      use_conversation_history_processing_revalidate__invalidateCalls += 1;
    },
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    dataUpdatedAt: 1,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...use_conversation_history_processing_revalidate__realPaginationModule,
  useHistoryPagination:
    use_conversation_history_processing_revalidate__paginationStub,
}));

mock.module("@/domains/chat/api/interactions", () => ({
  getPendingInteractions: async () => ({}),
}));

const { SERVER_PROCESSING_REVALIDATE_MS, useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

// --- setInterval capture ----------------------------------------------------

interface ArmedTimer {
  handler: () => void;
  delay: number;
  cleared: boolean;
}

let use_conversation_history_processing_revalidate__armedTimers: ArmedTimer[] =
  [];
const use_conversation_history_processing_revalidate__realSetInterval =
  globalThis.setInterval;
const use_conversation_history_processing_revalidate__realClearInterval =
  globalThis.clearInterval;

function use_conversation_history_processing_revalidate__revalidateTimers(): ArmedTimer[] {
  return use_conversation_history_processing_revalidate__armedTimers.filter(
    (timer) => timer.delay === SERVER_PROCESSING_REVALIDATE_MS,
  );
}

const use_conversation_history_processing_revalidate__queryClient =
  new QueryClient();

function use_conversation_history_processing_revalidate__Wrapper({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <QueryClientProvider
      client={use_conversation_history_processing_revalidate__queryClient}
    >
      {children}
    </QueryClientProvider>
  );
}

function use_conversation_history_processing_revalidate__renderHistory() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    { wrapper: use_conversation_history_processing_revalidate__Wrapper },
  );
}

beforeEach(() => {
  use_conversation_history_processing_revalidate__currentProcessing = undefined;
  use_conversation_history_processing_revalidate__invalidateCalls = 0;
  use_conversation_history_processing_revalidate__armedTimers = [];
  useTurnStore.setState({ ...INITIAL_TURN_STATE });
  useConversationStore.setState({ processingConversationIds: new Set() });
  useChatSessionStore.setState({ snapshot: null, optimisticSends: [] });

  globalThis.setInterval = ((handler: () => void, delay: number) => {
    const timer: ArmedTimer = { handler, delay, cleared: false };
    use_conversation_history_processing_revalidate__armedTimers.push(timer);
    return use_conversation_history_processing_revalidate__armedTimers.length as unknown as ReturnType<
      typeof setInterval
    >;
  }) as typeof globalThis.setInterval;
  globalThis.clearInterval = ((id: number) => {
    const timer =
      use_conversation_history_processing_revalidate__armedTimers[id - 1];
    if (timer) {
      timer.cleared = true;
    }
  }) as typeof globalThis.clearInterval;
});

afterEach(() => {
  globalThis.setInterval =
    use_conversation_history_processing_revalidate__realSetInterval;
  globalThis.clearInterval =
    use_conversation_history_processing_revalidate__realClearInterval;
  cleanup();
  useTurnStore.setState({ ...INITIAL_TURN_STATE });
  useConversationStore.setState({ processingConversationIds: new Set() });
  useChatSessionStore.setState({ snapshot: null, optimisticSends: [] });
});

describe("useConversationHistory: server-processing revalidation", () => {
  test("polls while the daemon flag is the only thing holding the UI busy", () => {
    use_conversation_history_processing_revalidate__currentProcessing = true;

    use_conversation_history_processing_revalidate__renderHistory();

    const timers =
      use_conversation_history_processing_revalidate__revalidateTimers();
    expect(timers.length).toBe(1);

    act(() => {
      timers[0]?.handler();
    });
    expect(
      use_conversation_history_processing_revalidate__invalidateCalls,
    ).toBe(1);
  });

  test("stops polling once a local turn takes over the busy state", () => {
    // The turn store is reset by the conversation switch this hook performs,
    // so the local turn has to start after the first render.
    use_conversation_history_processing_revalidate__currentProcessing = true;

    use_conversation_history_processing_revalidate__renderHistory();
    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().length,
    ).toBe(1);

    act(() => {
      useTurnStore.getState().requestSend("turn-1");
    });

    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().every(
        (timer) => timer.cleared,
      ),
    ).toBe(true);
  });

  test("stops polling while the conversation is flagged processing", () => {
    // The falling edge of `processingConversationIds` already reseeds, so a
    // passively-observed external-channel turn needs no timer.
    use_conversation_history_processing_revalidate__currentProcessing = true;

    use_conversation_history_processing_revalidate__renderHistory();
    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().length,
    ).toBe(1);

    act(() => {
      useConversationStore.setState({
        processingConversationIds: new Set(["conv-A"]),
      });
    });

    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().every(
        (timer) => timer.cleared,
      ),
    ).toBe(true);
  });

  test("does not poll once the daemon reports the conversation idle", () => {
    use_conversation_history_processing_revalidate__currentProcessing = false;

    use_conversation_history_processing_revalidate__renderHistory();

    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().length,
    ).toBe(0);
  });

  test("stops polling as soon as a reseed reports the conversation idle", () => {
    use_conversation_history_processing_revalidate__currentProcessing = true;

    use_conversation_history_processing_revalidate__renderHistory();
    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().length,
    ).toBe(1);

    act(() => {
      useChatSessionStore.setState((state) => ({
        snapshot: state.snapshot
          ? { ...state.snapshot, processing: false }
          : state.snapshot,
      }));
    });

    expect(
      use_conversation_history_processing_revalidate__revalidateTimers()[0]
        ?.cleared,
    ).toBe(true);
    expect(
      use_conversation_history_processing_revalidate__revalidateTimers().length,
    ).toBe(1);
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-history-acp-connect.test.tsx
/**
 * Hook-level restore of the inline Connect Claude Code card from a committed
 * history snapshot.
 *
 * Ordinary missing-token markers wait for a connected-status check before the
 * interaction store is touched. `auth_required` raises without that check. A
 * superseded snapshot or a newer live prompt cannot be overwritten by an
 * older in-flight check.
 */

const use_conversation_history_acp_connect__realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");
const use_conversation_history_acp_connect__realInteractionsModule =
  await import("@/domains/chat/api/interactions");

function use_conversation_history_acp_connect__messagesWithAcpMarker(
  errorCode: string,
  toolUseId = "toolu-acp-1",
): DisplayMessage[] {
  return [
    {
      id: "msg-1",
      role: "assistant",
      toolCalls: [
        {
          id: toolUseId,
          name: "acp_spawn",
          input: { agent: "claude" },
          isError: true,
          errorCode,
        },
      ],
    },
  ];
}

let use_conversation_history_acp_connect__currentMessages: DisplayMessage[] =
  [];
let use_conversation_history_acp_connect__dataUpdatedAt = 1;

function use_conversation_history_acp_connect__paginationStub(): HistoryPaginationResult {
  return {
    messages: use_conversation_history_acp_connect__currentMessages,
    latestPage: undefined,
    subagentNotifications: undefined,
    backgroundToolCompletions: undefined,
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: async () => {},
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    use_conversation_history_acp_connect__dataUpdatedAt,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...use_conversation_history_acp_connect__realPaginationModule,
  useHistoryPagination: use_conversation_history_acp_connect__paginationStub,
}));

mock.module("@/domains/chat/api/interactions", () => ({
  ...use_conversation_history_acp_connect__realInteractionsModule,
  getPendingInteractions: async () => ({
    pendingSecret: null,
    pendingConfirmation: null,
    pendingQuestion: null,
  }),
}));

let use_conversation_history_acp_connect__connectedResult: boolean | "throw" =
  false;
let use_conversation_history_acp_connect__deferredConnect: Array<
  (value: boolean) => void
> | null = null;
let use_conversation_history_acp_connect__connectCalls = 0;

mock.module("@/hooks/connect-claude-api", () => ({
  isClaudeConnected: async () => {
    use_conversation_history_acp_connect__connectCalls += 1;
    if (use_conversation_history_acp_connect__deferredConnect) {
      return new Promise<boolean>((resolve) => {
        use_conversation_history_acp_connect__deferredConnect?.push(resolve);
      });
    }
    if (use_conversation_history_acp_connect__connectedResult === "throw") {
      throw new Error("route unavailable");
    }
    return use_conversation_history_acp_connect__connectedResult;
  },
  startConnectClaude: async () => ({
    mode: "manual",
    authorize_url: "https://example.com/oauth",
    state: "state-1",
  }),
  pollConnectClaudeStatus: async () => ({ status: "pending" }),
  exchangeConnectClaude: async () => {},
}));

const { useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

let use_conversation_history_acp_connect__queryClient: QueryClient;

function use_conversation_history_acp_connect__Wrapper({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <QueryClientProvider
      client={use_conversation_history_acp_connect__queryClient}
    >
      {children}
    </QueryClientProvider>
  );
}

function use_conversation_history_acp_connect__renderHistory() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    { wrapper: use_conversation_history_acp_connect__Wrapper },
  );
}

function use_conversation_history_acp_connect__resetAcpStore() {
  useInteractionStore.getState().resetAll();
  useInteractionStore.setState({
    pendingAcpConnect: null,
    dismissedAcpConnectToolUseIds: new Set<string>(),
  });
}

beforeEach(() => {
  use_conversation_history_acp_connect__queryClient = new QueryClient();
  use_conversation_history_acp_connect__currentMessages =
    use_conversation_history_acp_connect__messagesWithAcpMarker(
      ACP_CLAUDE_OAUTH_MISSING_CODE,
    );
  use_conversation_history_acp_connect__dataUpdatedAt = 1;
  use_conversation_history_acp_connect__connectedResult = false;
  use_conversation_history_acp_connect__deferredConnect = null;
  use_conversation_history_acp_connect__connectCalls = 0;
  useChatSessionStore.setState({
    previousAssistantId: null,
    previousConversationId: null,
    draftConversationIdResolution: false,
    confirmationToolCallMap: new Map(),
  });
  use_conversation_history_acp_connect__resetAcpStore();
  useConversationStore.setState({
    activeConversationId: "conv-A",
    attentionConversationIds: new Set<string>(),
  });
});

afterEach(() => {
  cleanup();
  use_conversation_history_acp_connect__resetAcpStore();
  localStorage.clear();
  clearUserScopedOverrides();
});

describe("ACP Connect restore on a committed snapshot", () => {
  test("does not raise a connected missing-token marker", async () => {
    use_conversation_history_acp_connect__connectedResult = true;

    use_conversation_history_acp_connect__renderHistory();

    await waitFor(() => {
      expect(
        use_conversation_history_acp_connect__connectCalls,
      ).toBeGreaterThan(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useInteractionStore.getState().pendingAcpConnect).toBeNull();
    expect(
      useInteractionStore.getState().dismissedAcpConnectToolUseIds.size,
    ).toBe(0);
  });

  test("raises a disconnected missing-token marker", async () => {
    use_conversation_history_acp_connect__connectedResult = false;

    use_conversation_history_acp_connect__renderHistory();

    await waitFor(() => {
      expect(useInteractionStore.getState().pendingAcpConnect).toEqual({
        toolUseId: "toolu-acp-1",
        conversationId: "conv-A",
      });
    });
  });

  test("raises auth_required without checking connected status", async () => {
    use_conversation_history_acp_connect__currentMessages =
      use_conversation_history_acp_connect__messagesWithAcpMarker(
        ACP_CLAUDE_AUTH_REQUIRED_CODE,
      );

    use_conversation_history_acp_connect__renderHistory();

    await waitFor(() => {
      expect(useInteractionStore.getState().pendingAcpConnect).toEqual({
        toolUseId: "toolu-acp-1",
        reason: "auth_required",
        conversationId: "conv-A",
      });
    });
    expect(use_conversation_history_acp_connect__connectCalls).toBe(0);
  });

  test("a superseded snapshot cannot raise after its check resolves", async () => {
    use_conversation_history_acp_connect__deferredConnect = [];
    const { rerender } = use_conversation_history_acp_connect__renderHistory();
    await waitFor(() => {
      expect(
        use_conversation_history_acp_connect__deferredConnect?.length,
      ).toBe(1);
    });

    use_conversation_history_acp_connect__currentMessages = [];
    use_conversation_history_acp_connect__dataUpdatedAt = 2;
    rerender();

    const queued = [
      ...(use_conversation_history_acp_connect__deferredConnect ?? []),
    ];
    for (const resolve of queued) {
      resolve(false);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useInteractionStore.getState().pendingAcpConnect).toBeNull();
  });

  test("an in-flight missing check does not overwrite a live prompt", async () => {
    use_conversation_history_acp_connect__deferredConnect = [];
    use_conversation_history_acp_connect__renderHistory();
    await waitFor(() => {
      expect(
        use_conversation_history_acp_connect__deferredConnect?.length,
      ).toBe(1);
    });

    useInteractionStore.getState().showAcpConnect({
      toolUseId: "toolu-live",
      reason: "auth_required",
      conversationId: "conv-A",
    });

    use_conversation_history_acp_connect__deferredConnect[0]?.(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useInteractionStore.getState().pendingAcpConnect).toEqual({
      toolUseId: "toolu-live",
      reason: "auth_required",
      conversationId: "conv-A",
    });
  });
});

// merged from clients/web/src/domains/chat/hooks/use-conversation-history-pending-question.test.tsx
/**
 * Tests for restoring (and retiring) the ask_question card on a committed
 * history snapshot.
 *
 * The snapshot the hook is handed here is the one TanStack serves from cache
 * when a conversation is reopened: it still carries the `pendingQuestion`
 * marker the daemon stamped while the prompt was live, because nothing removes
 * that marker from a cached page once the prompt resolves. What decides the
 * card is the pending-interactions read, which reports the registry as it is
 * now.
 */

const use_conversation_history_pending_question__realPaginationModule =
  await import("@/domains/chat/transcript/use-history-pagination");
const use_conversation_history_pending_question__realInteractionsModule =
  await import("@/domains/chat/api/interactions");

const use_conversation_history_pending_question__ENTRIES: QuestionEntry[] = [
  {
    id: "q1",
    question: "Which draft should I send?",
    options: [
      { id: "a", label: "The short one" },
      { id: "b", label: "The long one" },
    ],
  },
];

/** A committed page still carrying the marker for `req-1`. */
function use_conversation_history_pending_question__messagesWithMarker(): DisplayMessage[] {
  return [
    {
      id: "msg-1",
      role: "assistant",
      toolCalls: [
        {
          id: "tool-1",
          name: "ask_question",
          input: {},
          pendingQuestion: {
            requestId: "req-1",
            entries: use_conversation_history_pending_question__ENTRIES,
          },
        },
      ],
    } satisfies DisplayMessage,
  ];
}

function use_conversation_history_pending_question__messagesWithConfirmationMarkers(
  requestIds: string[],
): DisplayMessage[] {
  return [
    {
      id: "confirmation-message",
      role: "assistant",
      toolCalls: requestIds.map((requestId, index) => ({
        id: `confirmation-tool-${index}`,
        name: "bash",
        input: {},
        pendingConfirmation: { requestId },
      })),
    } satisfies DisplayMessage,
  ];
}

function use_conversation_history_pending_question__confirmationRequestIds(
  messages: DisplayMessage[],
): string[] {
  return messages.flatMap(
    (message) =>
      message.toolCalls?.flatMap((toolCall) =>
        toolCall.pendingConfirmation
          ? [toolCall.pendingConfirmation.requestId]
          : [],
      ) ?? [],
  );
}

let use_conversation_history_pending_question__currentMessages: DisplayMessage[] =
  [];
/**
 * Bumped to commit a second snapshot. Mounting is not enough to test a retire:
 * the hook's first effect runs `switchToConversation`, which calls
 * `resetAll()` on the interaction store, so a card seeded before render is
 * wiped before the reconcile ever sees it. A card only coexists with a
 * committed snapshot the way it does in production: raised while the
 * conversation is already open, then a later snapshot commits.
 */
let use_conversation_history_pending_question__dataUpdatedAt = 1;

function use_conversation_history_pending_question__paginationStub(): HistoryPaginationResult {
  return {
    messages: use_conversation_history_pending_question__currentMessages,
    latestPage: undefined,
    subagentNotifications: undefined,
    backgroundToolCompletions: undefined,
    isLoading: false,
    isSuccess: true,
    isError: false,
    error: null,
    hasMore: false,
    isFetchingOlderPages: false,
    isFetching: false,
    fetchOlderPage: () => {},
    invalidate: async () => {},
    removeCache: () => {},
    latestPageOldestTimestamp: null,
    oldestLoadedTimestamp: null,
    use_conversation_history_pending_question__dataUpdatedAt,
  };
}

mock.module("@/domains/chat/transcript/use-history-pagination", () => ({
  ...use_conversation_history_pending_question__realPaginationModule,
  useHistoryPagination:
    use_conversation_history_pending_question__paginationStub,
}));

/**
 * What the daemon reports for the conversation. The three values are the three
 * cases under test: an outstanding prompt, a positive "nothing outstanding",
 * and an assistant too old to have an opinion.
 */
let use_conversation_history_pending_question__reportedInteractions: Record<
  string,
  unknown
> = {};
/** Held open by the in-flight test so a live event can land mid-read. */
let use_conversation_history_pending_question__gate: Promise<void> | null =
  null;
let use_conversation_history_pending_question__openGate: (() => void) | null =
  null;

/** When set, the read rejects instead of answering (a 5xx or a dropped network). */
let use_conversation_history_pending_question__readFailure: Error | null = null;
/**
 * When set, each call parks and is answered by the test in whatever order it
 * chooses, so two reads can be in flight and land out of order.
 */
let use_conversation_history_pending_question__deferredCalls: Array<
  (value: Record<string, unknown>) => void
> | null = null;

mock.module("@/domains/chat/api/interactions", () => ({
  ...use_conversation_history_pending_question__realInteractionsModule,
  getPendingInteractions: async () => {
    if (use_conversation_history_pending_question__deferredCalls) {
      return new Promise((resolve) => {
        use_conversation_history_pending_question__deferredCalls?.push(
          resolve as (v: Record<string, unknown>) => void,
        );
      });
    }
    if (use_conversation_history_pending_question__gate) {
      await use_conversation_history_pending_question__gate;
    }
    if (use_conversation_history_pending_question__readFailure) {
      throw use_conversation_history_pending_question__readFailure;
    }
    return use_conversation_history_pending_question__reportedInteractions;
  },
}));

const { useConversationHistory } =
  await import("@/domains/chat/hooks/use-conversation-history");

let use_conversation_history_pending_question__queryClient: QueryClient;

function use_conversation_history_pending_question__Wrapper({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <QueryClientProvider
      client={use_conversation_history_pending_question__queryClient}
    >
      {children}
    </QueryClientProvider>
  );
}

function use_conversation_history_pending_question__seedHistoryCache(
  messages: DisplayMessage[],
): void {
  use_conversation_history_pending_question__queryClient.setQueryData<HistoryCache>(
    conversationHistoryQueryKey("asst-1", "conv-A"),
    {
      pages: [
        {
          messages,
          hasMore: false,
          oldestTimestamp: null,
          oldestMessageId: null,
        },
      ],
      pageParams: [null],
    },
  );
}

function use_conversation_history_pending_question__cachedMessages(): DisplayMessage[] {
  return (
    use_conversation_history_pending_question__queryClient.getQueryData<HistoryCache>(
      conversationHistoryQueryKey("asst-1", "conv-A"),
    )?.pages[0]?.messages ?? []
  );
}

function use_conversation_history_pending_question__renderHistory() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    { wrapper: use_conversation_history_pending_question__Wrapper },
  );
}

function use_conversation_history_pending_question__renderHistoryAcrossLifecycle() {
  return renderHook(
    () =>
      useConversationHistory({
        assistantId: "asst-1",
        activeConversationId: "conv-A",
      }),
    {
      wrapper: use_conversation_history_pending_question__Wrapper,
    },
  );
}

beforeEach(() => {
  use_conversation_history_pending_question__queryClient = new QueryClient();
  use_conversation_history_pending_question__currentMessages =
    use_conversation_history_pending_question__messagesWithMarker();
  use_conversation_history_pending_question__reportedInteractions = {};
  use_conversation_history_pending_question__gate = null;
  use_conversation_history_pending_question__openGate = null;
  use_conversation_history_pending_question__readFailure = null;
  use_conversation_history_pending_question__deferredCalls = null;
  use_conversation_history_pending_question__dataUpdatedAt = 1;
  useChatSessionStore.setState({
    previousAssistantId: null,
    previousConversationId: null,
    draftConversationIdResolution: false,
    confirmationToolCallMap: new Map(),
  });
  useInteractionStore.getState().resetAll();
  useConversationStore.setState({
    activeConversationId: "conv-A",
    attentionConversationIds: new Set<string>(),
  });
});

afterEach(() => {
  cleanup();
  useInteractionStore.getState().resetAll();
});

describe("secret and confirmation recovery", () => {
  test.each(["secret", "confirmation"] as const)(
    "retires a stale %s after same-session loading recovery",
    async (kind) => {
      use_conversation_history_pending_question__currentMessages = [];
      use_conversation_history_pending_question__reportedInteractions = {
        pendingSecret: null,
        pendingConfirmation: null,
        pendingQuestion: null,
      };
      useChatSessionStore.setState({
        previousAssistantId: "asst-1",
        previousConversationId: "conv-A",
      });
      useConversationStore.getState().addAttentionConversationId("conv-A");
      if (kind === "secret") {
        useInteractionStore
          .getState()
          .showSecret({ requestId: "secret-stale" });
      } else {
        useInteractionStore
          .getState()
          .showConfirmation({ requestId: "confirmation-stale" });
      }
      const { rerender } =
        use_conversation_history_pending_question__renderHistoryAcrossLifecycle();

      rerender({});

      await waitFor(() => {
        expect(
          kind === "secret"
            ? useInteractionStore.getState().pendingSecret
            : useInteractionStore.getState().pendingConfirmation,
        ).toBeNull();
      });
    },
  );

  test.each(["secret", "confirmation"] as const)(
    "does not retire a newer %s that arrives during the registry read",
    async (kind) => {
      use_conversation_history_pending_question__currentMessages =
        kind === "confirmation"
          ? use_conversation_history_pending_question__messagesWithConfirmationMarkers(
              ["confirmation-old"],
            )
          : [];
      if (kind === "confirmation") {
        use_conversation_history_pending_question__seedHistoryCache(
          use_conversation_history_pending_question__currentMessages,
        );
      }
      use_conversation_history_pending_question__deferredCalls = [];
      useChatSessionStore.setState({
        previousAssistantId: "asst-1",
        previousConversationId: "conv-A",
      });
      useConversationStore.getState().addAttentionConversationId("conv-A");
      if (kind === "secret") {
        useInteractionStore.getState().showSecret({ requestId: "secret-old" });
      } else {
        useInteractionStore
          .getState()
          .showConfirmation({ requestId: "confirmation-old" });
      }
      use_conversation_history_pending_question__renderHistory();
      await waitFor(() => {
        expect(
          use_conversation_history_pending_question__deferredCalls?.length,
        ).toBe(1);
      });

      if (kind === "secret") {
        useInteractionStore.getState().showSecret({ requestId: "secret-new" });
      } else {
        useInteractionStore
          .getState()
          .showConfirmation({ requestId: "confirmation-new" });
      }
      use_conversation_history_pending_question__deferredCalls?.[0]?.({
        pendingSecret: null,
        pendingConfirmation: null,
        pendingQuestion: null,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        kind === "secret"
          ? useInteractionStore.getState().pendingSecret?.requestId
          : useInteractionStore.getState().pendingConfirmation?.requestId,
      ).toBe(`${kind}-new`);
      expect(
        useConversationStore.getState().attentionConversationIds.has("conv-A"),
      ).toBe(true);
      if (kind === "confirmation") {
        expect(
          use_conversation_history_pending_question__confirmationRequestIds(
            useChatSessionStore.getState().snapshot?.messages ?? [],
          ),
        ).toEqual(["confirmation-old"]);
        expect(
          use_conversation_history_pending_question__confirmationRequestIds(
            use_conversation_history_pending_question__cachedMessages(),
          ),
        ).toEqual(["confirmation-old"]);
      }
    },
  );

  test("replaces a stale confirmation with the request reported by the registry", async () => {
    use_conversation_history_pending_question__currentMessages =
      use_conversation_history_pending_question__messagesWithConfirmationMarkers(
        ["confirmation-old", "confirmation-new", "confirmation-unrelated"],
      );
    use_conversation_history_pending_question__seedHistoryCache(
      use_conversation_history_pending_question__currentMessages,
    );
    use_conversation_history_pending_question__reportedInteractions = {
      pendingSecret: null,
      pendingConfirmation: {
        requestId: "confirmation-new",
        title: "New confirmation",
      },
      pendingQuestion: null,
    };
    useChatSessionStore.setState({
      previousAssistantId: "asst-1",
      previousConversationId: "conv-A",
    });
    useChatSessionStore
      .getState()
      .setConfirmationToolCall("confirmation-old", "tool-call-old");
    useConversationStore.getState().addAttentionConversationId("conv-A");
    useInteractionStore.getState().showConfirmation({
      requestId: "confirmation-old",
      title: "Old confirmation",
      toolUseId: "tool-call-old",
    });
    useInteractionStore
      .getState()
      .setInlineConfirmationToolCallId("tool-call-old");

    use_conversation_history_pending_question__renderHistory();

    await waitFor(() => {
      expect(useInteractionStore.getState().pendingConfirmation).toMatchObject({
        requestId: "confirmation-new",
        title: "New confirmation",
      });
    });
    expect(
      useChatSessionStore
        .getState()
        .confirmationToolCallMap.has("confirmation-old"),
    ).toBe(false);
    expect(
      useInteractionStore.getState().inlineConfirmationToolCallId,
    ).toBeNull();
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        useChatSessionStore.getState().snapshot?.messages ?? [],
      ),
    ).toEqual(["confirmation-new", "confirmation-unrelated"]);
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        use_conversation_history_pending_question__cachedMessages(),
      ),
    ).toEqual(["confirmation-new", "confirmation-unrelated"]);
    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-A"),
    ).toBe(true);
  });

  test("removes a resolved confirmation from the transcript and history cache", async () => {
    use_conversation_history_pending_question__currentMessages =
      use_conversation_history_pending_question__messagesWithConfirmationMarkers(
        ["confirmation-stale", "confirmation-unrelated"],
      );
    use_conversation_history_pending_question__seedHistoryCache(
      use_conversation_history_pending_question__currentMessages,
    );
    use_conversation_history_pending_question__reportedInteractions = {
      pendingSecret: null,
      pendingConfirmation: null,
      pendingQuestion: null,
    };
    useChatSessionStore.setState({
      previousAssistantId: "asst-1",
      previousConversationId: "conv-A",
    });
    useInteractionStore
      .getState()
      .showConfirmation({ requestId: "confirmation-stale" });
    useConversationStore.getState().addAttentionConversationId("conv-A");

    use_conversation_history_pending_question__renderHistory();

    await waitFor(() => {
      expect(useInteractionStore.getState().pendingConfirmation).toBeNull();
    });
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        useChatSessionStore.getState().snapshot?.messages ?? [],
      ),
    ).toEqual(["confirmation-unrelated"]);
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        use_conversation_history_pending_question__cachedMessages(),
      ),
    ).toEqual(["confirmation-unrelated"]);
    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-A"),
    ).toBe(false);
  });

  test("refreshes a confirmation payload without dropping its request mapping", async () => {
    use_conversation_history_pending_question__currentMessages =
      use_conversation_history_pending_question__messagesWithConfirmationMarkers(
        ["confirmation-1"],
      );
    use_conversation_history_pending_question__seedHistoryCache(
      use_conversation_history_pending_question__currentMessages,
    );
    use_conversation_history_pending_question__reportedInteractions = {
      pendingSecret: null,
      pendingConfirmation: {
        requestId: "confirmation-1",
        title: "Updated confirmation",
      },
      pendingQuestion: null,
    };
    useChatSessionStore.setState({
      previousAssistantId: "asst-1",
      previousConversationId: "conv-A",
    });
    useChatSessionStore
      .getState()
      .setConfirmationToolCall("confirmation-1", "tool-call-1");
    useInteractionStore.getState().showConfirmation({
      requestId: "confirmation-1",
      title: "Old confirmation",
      toolUseId: "tool-call-1",
    });

    use_conversation_history_pending_question__renderHistory();

    await waitFor(() => {
      expect(useInteractionStore.getState().pendingConfirmation).toMatchObject({
        requestId: "confirmation-1",
        title: "Updated confirmation",
      });
    });
    expect(
      useChatSessionStore
        .getState()
        .confirmationToolCallMap.get("confirmation-1"),
    ).toBe("tool-call-1");
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        useChatSessionStore.getState().snapshot?.messages ?? [],
      ),
    ).toEqual(["confirmation-1"]);
    expect(
      use_conversation_history_pending_question__confirmationRequestIds(
        use_conversation_history_pending_question__cachedMessages(),
      ),
    ).toEqual(["confirmation-1"]);
  });

  test.each(["secret", "confirmation"] as const)(
    "does not retire a changed %s request after the registry read starts",
    async (kind) => {
      use_conversation_history_pending_question__currentMessages = [];
      use_conversation_history_pending_question__deferredCalls = [];
      useChatSessionStore.setState({
        previousAssistantId: "asst-1",
        previousConversationId: "conv-A",
      });
      if (kind === "secret") {
        useInteractionStore.getState().showSecret({ requestId: "request-1" });
      } else {
        useInteractionStore
          .getState()
          .showConfirmation({ requestId: "request-1" });
      }
      use_conversation_history_pending_question__renderHistory();
      await waitFor(() => {
        expect(
          use_conversation_history_pending_question__deferredCalls?.length,
        ).toBe(1);
      });

      if (kind === "secret") {
        useInteractionStore
          .getState()
          .updateSecret("request-1", { label: "Updated secret" });
      } else {
        useInteractionStore
          .getState()
          .updateConfirmation("request-1", { title: "Updated confirmation" });
      }
      use_conversation_history_pending_question__deferredCalls?.[0]?.({
        pendingSecret: null,
        pendingConfirmation: null,
        pendingQuestion: null,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        kind === "secret"
          ? useInteractionStore.getState().pendingSecret?.label
          : useInteractionStore.getState().pendingConfirmation?.title,
      ).toBe(kind === "secret" ? "Updated secret" : "Updated confirmation");
    },
  );

  test.each(["secret", "confirmation"] as const)(
    "keeps a %s when the registry read fails",
    async (kind) => {
      use_conversation_history_pending_question__currentMessages = [];
      use_conversation_history_pending_question__readFailure = new Error(
        "network unavailable",
      );
      useChatSessionStore.setState({
        previousAssistantId: "asst-1",
        previousConversationId: "conv-A",
      });
      if (kind === "secret") {
        useInteractionStore.getState().showSecret({ requestId: "secret-live" });
      } else {
        useInteractionStore
          .getState()
          .showConfirmation({ requestId: "confirmation-live" });
      }

      use_conversation_history_pending_question__renderHistory();

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        kind === "secret"
          ? useInteractionStore.getState().pendingSecret?.requestId
          : useInteractionStore.getState().pendingConfirmation?.requestId,
      ).toBe(`${kind}-live`);
    },
  );
});

describe("ask_question restore on a committed snapshot", () => {
  test("does not raise a card for a prompt the registry has resolved", async () => {
    // GIVEN a cached page that still carries the marker for `req-1`, and a
    // daemon reporting that nothing is outstanding. This is the reported bug:
    // the user answered, switched chats, and came back.
    use_conversation_history_pending_question__reportedInteractions = {
      pendingQuestion: null,
    };

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN no card is ever raised from the stale marker
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion).toBeNull();
    });
    // Held across a few more ticks so a late raise would still be caught.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useInteractionStore.getState().pendingQuestion).toBeNull();
  });

  test("retires a card that is already on screen", async () => {
    // GIVEN an open conversation whose first snapshot has already settled
    use_conversation_history_pending_question__reportedInteractions = {
      pendingQuestion: null,
    };
    const { rerender } =
      use_conversation_history_pending_question__renderHistory();
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion).toBeNull();
    });

    // AND a card raised live afterwards (a `question_request` this session),
    // whose prompt is then answered from another surface
    useInteractionStore.getState().showQuestion({
      requestId: "req-live",
      entries: use_conversation_history_pending_question__ENTRIES,
    });
    expect(useInteractionStore.getState().pendingQuestion).not.toBeNull();

    // WHEN a later snapshot commits and the registry reports nothing
    use_conversation_history_pending_question__dataUpdatedAt = 2;
    rerender();

    // THEN the card comes down instead of waiting for the user to answer it
    // into a 404
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion).toBeNull();
    });
  });

  test("raises the card the registry reports as outstanding", async () => {
    // GIVEN a prompt genuinely awaiting an answer, whose `question_request`
    // this client never saw (broadcast while it was disconnected)
    use_conversation_history_pending_question__reportedInteractions = {
      pendingQuestion: {
        requestId: "req-live",
        entries: use_conversation_history_pending_question__ENTRIES,
      },
    };

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN the card is restored from the registry, not from the marker
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion?.requestId).toBe(
        "req-live",
      );
    });
  });

  test("falls back to the history marker when the assistant has no opinion", async () => {
    // GIVEN an assistant that predates `pendingQuestion` on the response, so
    // the key is absent rather than null
    use_conversation_history_pending_question__reportedInteractions = {
      pendingConfirmation: null,
      pendingSecret: null,
    };

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN the marker still restores the card, so older assistants keep the
    // recovery behavior they have today
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion?.requestId).toBe(
        "req-1",
      );
    });
  });

  test("still restores from the marker when the read fails", async () => {
    // GIVEN a snapshot carrying a live prompt's marker and a registry read that
    // rejects (a transient 5xx, or the network dropping). `getPendingInteractions`
    // throws on both.
    use_conversation_history_pending_question__readFailure = new Error(
      "getPendingInteractions failed: 503",
    );

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN the card is still restored. A failed read carries no opinion, and on
    // an assistant that predates the field the marker is the only recovery path
    // there is, so swallowing it would hide a prompt the turn is blocked on.
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion?.requestId).toBe(
        "req-1",
      );
    });
  });

  test("does not retire a card when the read fails", async () => {
    // GIVEN an open conversation carrying no marker, settled, with a card
    // raised live afterwards
    use_conversation_history_pending_question__currentMessages = [];
    use_conversation_history_pending_question__reportedInteractions = {
      pendingQuestion: null,
    };
    const { rerender } =
      use_conversation_history_pending_question__renderHistory();
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion).toBeNull();
    });
    useInteractionStore.getState().showQuestion({
      requestId: "req-live",
      entries: use_conversation_history_pending_question__ENTRIES,
    });

    // WHEN a later snapshot commits but the registry read rejects
    use_conversation_history_pending_question__readFailure = new Error(
      "network down",
    );
    use_conversation_history_pending_question__dataUpdatedAt = 2;
    rerender();

    // THEN the card stays: only a read that actually answered may retire one
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useInteractionStore.getState().pendingQuestion?.requestId).toBe(
      "req-live",
    );
  });

  test("keeps the conversation marked while a question is outstanding", async () => {
    // GIVEN a conversation carrying an attention key and a question the
    // registry still reports as awaiting an answer
    useConversationStore.getState().addAttentionConversationId("conv-A");
    use_conversation_history_pending_question__reportedInteractions = {
      pendingSecret: null,
      pendingConfirmation: null,
      pendingQuestion: {
        requestId: "req-live",
        entries: use_conversation_history_pending_question__ENTRIES,
      },
    };

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN the key survives. A question parks the turn on the user the same way
    // a secret or confirmation does, and the sweep that sets the key counts
    // questions, so clearing it here just made the badge flap.
    await waitFor(() => {
      expect(useInteractionStore.getState().pendingQuestion).not.toBeNull();
    });
    expect(
      useConversationStore.getState().attentionConversationIds.has("conv-A"),
    ).toBe(true);
  });

  test("releases the conversation once nothing is outstanding", async () => {
    // GIVEN an attention key and a registry reporting all three kinds clear
    useConversationStore.getState().addAttentionConversationId("conv-A");
    use_conversation_history_pending_question__reportedInteractions = {
      pendingSecret: null,
      pendingConfirmation: null,
      pendingQuestion: null,
    };

    // WHEN the snapshot commits
    use_conversation_history_pending_question__renderHistory();

    // THEN the key is released, so adding the question term did not strand it
    await waitFor(() => {
      expect(
        useConversationStore.getState().attentionConversationIds.has("conv-A"),
      ).toBe(false);
    });
  });

  test("ignores a read whose prompt arrived and settled while it was in flight", async () => {
    // GIVEN a reconcile whose read is still in flight, started while no card
    // was on screen
    use_conversation_history_pending_question__currentMessages = [];
    use_conversation_history_pending_question__deferredCalls = [];
    use_conversation_history_pending_question__renderHistory();
    await waitFor(() => {
      expect(
        use_conversation_history_pending_question__deferredCalls?.length,
      ).toBe(1);
    });

    // WHEN a prompt arrives and is then resolved inside that same window (the
    // live `question_request` followed by its `interaction_resolved`, or a fast
    // answer), returning the slot to the null it started from
    useInteractionStore.getState().showQuestion({
      requestId: "req-fleeting",
      entries: use_conversation_history_pending_question__ENTRIES,
    });
    useInteractionStore.getState().dismissQuestionIfMatches("req-fleeting");
    expect(useInteractionStore.getState().pendingQuestion).toBeNull();

    // AND the read lands, still carrying the prompt it saw mid-flight
    use_conversation_history_pending_question__deferredCalls?.[0]?.({
      pendingQuestion: {
        requestId: "req-fleeting",
        entries: use_conversation_history_pending_question__ENTRIES,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // THEN the settled prompt is not put back on screen. Comparing the card
    // rather than a revision cannot catch this: the slot ends on the same
    // `null` it began on, so the response looks like it landed on an untouched
    // store.
    expect(useInteractionStore.getState().pendingQuestion).toBeNull();
  });

  test("does not re-raise from the marker when the slot moved mid-read", async () => {
    // GIVEN a legacy assistant (no `pendingQuestion` key, so the marker is the
    // only source) and a snapshot still carrying the marker for `req-1`
    use_conversation_history_pending_question__deferredCalls = [];
    use_conversation_history_pending_question__renderHistory();
    await waitFor(() => {
      expect(
        use_conversation_history_pending_question__deferredCalls?.length,
      ).toBe(1);
    });

    // WHEN that prompt arrives and settles while the read is in flight
    useInteractionStore.getState().showQuestion({
      requestId: "req-1",
      entries: use_conversation_history_pending_question__ENTRIES,
    });
    useInteractionStore.getState().dismissQuestionIfMatches("req-1");

    // AND the read lands with no opinion, sending the marker fallback down its
    // own branch
    use_conversation_history_pending_question__deferredCalls?.[0]?.({
      pendingConfirmation: null,
      pendingSecret: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // THEN the settled prompt is not restored from the marker either. The
    // ordering rule holds for every branch, not only the registry's answer.
    expect(useInteractionStore.getState().pendingQuestion).toBeNull();
  });

  test("ignores a read that a newer one has already overtaken", async () => {
    // GIVEN two reconciles whose reads are both in flight, which happens when
    // two snapshots commit close together (a turn-end reseed landing on top of
    // the processing revalidate).
    use_conversation_history_pending_question__currentMessages = [];
    use_conversation_history_pending_question__deferredCalls = [];
    const { rerender } =
      use_conversation_history_pending_question__renderHistory();
    await waitFor(() => {
      expect(
        use_conversation_history_pending_question__deferredCalls?.length,
      ).toBe(1);
    });
    use_conversation_history_pending_question__dataUpdatedAt = 2;
    rerender();
    await waitFor(() => {
      expect(
        use_conversation_history_pending_question__deferredCalls?.length,
      ).toBe(2);
    });

    // WHEN the newer read answers first, reporting the prompt as resolved
    use_conversation_history_pending_question__deferredCalls?.[1]?.({
      pendingQuestion: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    // AND the older read lands afterwards, still carrying the prompt it saw
    // before the answer
    use_conversation_history_pending_question__deferredCalls?.[0]?.({
      pendingQuestion: {
        requestId: "req-answered",
        entries: use_conversation_history_pending_question__ENTRIES,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // THEN the stale response raises nothing. Both reads captured the same
    // empty card state, so the identity guard alone would have let this one
    // through and put the answered prompt back on screen.
    expect(useInteractionStore.getState().pendingQuestion).toBeNull();
  });

  test("leaves a prompt that arrived while the read was in flight", async () => {
    // GIVEN a read that has not come back yet
    use_conversation_history_pending_question__gate = new Promise<void>(
      (resolve) => {
        use_conversation_history_pending_question__openGate = resolve;
      },
    );
    use_conversation_history_pending_question__reportedInteractions = {
      pendingQuestion: null,
    };
    use_conversation_history_pending_question__renderHistory();

    // WHEN a live `question_request` raises a newer card mid-flight
    useInteractionStore.getState().showQuestion({
      requestId: "req-newer",
      entries: use_conversation_history_pending_question__ENTRIES,
    });
    // AND the now-stale read resolves, reporting nothing outstanding
    use_conversation_history_pending_question__openGate?.();

    // THEN the newer card survives: the response describes the registry as it
    // was before that prompt existed
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useInteractionStore.getState().pendingQuestion?.requestId).toBe(
      "req-newer",
    );
  });
});
