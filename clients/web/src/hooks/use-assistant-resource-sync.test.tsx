import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  hashKey,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";

import type { AssistantEventEnvelope } from "@mycadet/assistant-api";
import { memoryGraphOptions } from "@/domains/intelligence/memory-graph/get-memory-graph";
import { memoryStatsOptions } from "@/domains/intelligence/memory-graph/get-memory-stats";
import { mcpQueryKeys } from "@/domains/settings/mcp/mcp-query-keys";
import {
  appsGetQueryKey,
  configGetQueryKey,
  composerSettingsGetQueryKey,
  documentsGetQueryKey,
  homeFeedGetQueryKey,
  homeStateGetQueryKey,
  configLlmCallsitesGetQueryKey,
  inferenceProfilesGetQueryKey,
  pluginsGetQueryKey,
  pluginsSearchGetQueryKey,
  schedulesGetQueryKey,
  soundsConfigGetQueryKey,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type { AssistantEvent } from "@/types/event-types";
import { useAssistantResourceSync } from "@/hooks/use-assistant-resource-sync";
import { assistantIdentityQueryKey } from "@/hooks/use-assistant-identity-init";
import { avatarQueryKey } from "@/hooks/use-assistant-avatar";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { SYNC_TAGS } from "@/lib/sync/types";
import type { SyncChangedEvent } from "@/lib/sync/types";
import { __resetForTesting, publish } from "@/lib/event-bus";
import { getClientId } from "@/lib/client-identity";

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

function freshQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

type QueryPredicate = (query: { queryKey: readonly unknown[] }) => boolean;

/**
 * Swaps `invalidateQueries` for a capture that records every predicate handed
 * to it, so a test can ask which query keys the hook claimed.
 */
function capturePredicates(queryClient: QueryClient): QueryPredicate[] {
  const predicates: QueryPredicate[] = [];
  queryClient.invalidateQueries = ((arg: unknown) => {
    const predicate = (arg as { predicate?: QueryPredicate }).predicate;
    if (predicate) {
      predicates.push(predicate);
    }
    return Promise.resolve();
  }) as never;
  return predicates;
}

/** The shape `domains/library/use-library-data.ts` reads documents under. */
const LIBRARY_DOCUMENTS_KEY = documentsGetQueryKey({
  path: { assistant_id: "asst-1" },
});

/** The shape `domains/chat/components/conversation-assets-pill.tsx` reads under. */
const CONVERSATION_DOCUMENTS_KEY = documentsGetQueryKey({
  path: { assistant_id: "asst-1" },
  query: { conversationId: "convo-1" },
});

function syncEvent(tags: string[]): SyncChangedEvent {
  return { type: "sync_changed", tags };
}

function emit(event: AssistantEvent): void {
  publish("sse.event", {
    id: "evt-1",
    emittedAt: new Date().toISOString(),
    message: event,
  } as AssistantEventEnvelope);
}

/** Stable identity for a query key, so predicate-only calls compare as absent. */
function keyId(queryKey: readonly unknown[] | undefined): string | undefined {
  return queryKey === undefined ? undefined : hashKey(queryKey);
}

type InvalidateCall = {
  queryKey?: readonly unknown[];
  refetchType?: string;
};

/** Stand-in for `queryClient.invalidateQueries` that records every call. */
function recordInvalidations(sink: InvalidateCall[]) {
  return (arg: unknown) => {
    sink.push(arg as InvalidateCall);
    return Promise.resolve();
  };
}

/** The recorded invalidations that targeted one exact query key. */
function invalidationsFor(
  calls: InvalidateCall[],
  queryKey: readonly unknown[],
): InvalidateCall[] {
  return calls.filter((call) => keyId(call.queryKey) === keyId(queryKey));
}

beforeEach(() => {
  __resetForTesting();
  useResolvedAssistantStore.getState().setAssistantId("asst-1");
});

afterEach(() => {
  cleanup();
  useResolvedAssistantStore.getState().resetAssistant();
  __resetForTesting();
});

describe("useAssistantResourceSync", () => {
  test("composer preferences refresh settings and conversation autonomy", async () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({
      type: "sync_changed",
      tags: [SYNC_TAGS.assistantComposerPreferences],
    });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({
        queryKey: composerSettingsGetQueryKey({
          path: { assistant_id: "asst-1" },
        }),
      });
      expect(spy).toHaveBeenCalledWith({
        queryKey: ["conversationThresholdOverride", "asst-1"],
      });
    });
  });
  test("does not fire before an assistant resolves", () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    useResolvedAssistantStore.getState().resetAssistant();
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(syncEvent([SYNC_TAGS.assistantAvatar]));
    expect(spy).not.toHaveBeenCalled();
  });

  test("invalidates avatar query on assistant:self:avatar sync tag", async () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(syncEvent([SYNC_TAGS.assistantAvatar]));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({
        queryKey: avatarQueryKey("asst-1"),
      });
    });
  });

  test("invalidates identity query on assistant:self:identity sync tag", async () => {
    const queryClient = freshQueryClient();
    const calls: unknown[] = [];
    queryClient.invalidateQueries = ((arg: unknown) => {
      calls.push(arg);
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(syncEvent([SYNC_TAGS.assistantIdentity]));
    await waitFor(() => {
      const queryKeys = calls.map(
        (arg) => (arg as { queryKey: readonly unknown[] }).queryKey,
      );
      expect(queryKeys).toEqual(
        expect.arrayContaining([assistantIdentityQueryKey("asst-1")]) as never,
      );
    });
  });

  test("invalidates config / sounds / schedules queries on their sync tags", async () => {
    const queryClient = freshQueryClient();
    const calls: unknown[][] = [];
    queryClient.invalidateQueries = ((arg: unknown) => {
      calls.push([arg]);
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(
      syncEvent([
        SYNC_TAGS.assistantConfig,
        SYNC_TAGS.assistantSounds,
        SYNC_TAGS.assistantSchedules,
      ]),
    );
    await waitFor(() => {
      const queryKeys = calls.map(
        ([arg]) => (arg as { queryKey: readonly unknown[] }).queryKey,
      );
      const pathOpts = { path: { assistant_id: "asst-1" } };
      expect(queryKeys).toEqual(
        expect.arrayContaining([
          configGetQueryKey(pathOpts),
          inferenceProfilesGetQueryKey(pathOpts),
          configLlmCallsitesGetQueryKey(pathOpts),
          mcpQueryKeys.list("asst-1"),
          mcpQueryKeys.details("asst-1"),
          soundsConfigGetQueryKey(pathOpts),
          schedulesGetQueryKey(pathOpts),
          [
            {
              _id: "schedulesUsagesummaryGet",
              path: { assistant_id: "asst-1" },
            },
          ],
        ]) as never,
      );
    });
  });

  test("invalidates MCP queries on the mcp:list sync tag", async () => {
    const queryClient = freshQueryClient();
    const calls: InvalidateCall[] = [];
    queryClient.invalidateQueries = recordInvalidations(calls) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });

    emit(syncEvent([SYNC_TAGS.mcpList]));

    await waitFor(() => {
      expect(invalidationsFor(calls, mcpQueryKeys.list("asst-1"))).toHaveLength(1);
      expect(invalidationsFor(calls, mcpQueryKeys.details("asst-1"))).toHaveLength(1);
    });
  });

  // Memory availability is derived from config, so the config tag has to reach
  // the two memory reads as well. They use hand-rolled query keys, so the
  // generated config invalidation never touches them on its own.
  test("invalidates memory graph / stats queries on the config sync tag", async () => {
    const queryClient = freshQueryClient();
    const calls: unknown[][] = [];
    queryClient.invalidateQueries = ((arg: unknown) => {
      calls.push([arg]);
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(syncEvent([SYNC_TAGS.assistantConfig]));
    await waitFor(() => {
      const queryKeys = calls.map(
        ([arg]) => (arg as { queryKey: readonly unknown[] }).queryKey,
      );
      expect(queryKeys).toEqual(
        expect.arrayContaining([
          memoryGraphOptions("asst-1").queryKey,
          memoryStatsOptions("asst-1").queryKey,
        ]) as never,
      );
    });
  });

  test("invalidates app list queries on apps:list sync tag", async () => {
    const queryClient = freshQueryClient();
    let predicate:
      | ((query: { queryKey: readonly unknown[] }) => boolean)
      | undefined;
    queryClient.invalidateQueries = ((arg: unknown) => {
      predicate = (
        arg as {
          predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
        }
      ).predicate;
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });

    emit(syncEvent([SYNC_TAGS.appsList]));

    await waitFor(() => {
      expect(predicate).toBeDefined();
    });
    expect(
      predicate!({
        queryKey: appsGetQueryKey({ path: { assistant_id: "asst-1" } }),
      }),
    ).toBe(true);
    expect(predicate!({ queryKey: avatarQueryKey("asst-1") })).toBe(false);
  });

  // The Library keys the documents read by assistant alone while the
  // conversation assets pill adds `query.conversationId`. Covering only the
  // conversation-scoped key leaves the Library serving a pre-edit list.
  test("invalidates both documents key shapes on documents:list sync tag", async () => {
    const queryClient = freshQueryClient();
    const predicates = capturePredicates(queryClient);
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });

    emit(syncEvent([SYNC_TAGS.documentsList]));

    const claims = (queryKey: readonly unknown[]) =>
      predicates.some((p) => p({ queryKey }));
    await waitFor(() => {
      expect(claims(LIBRARY_DOCUMENTS_KEY)).toBe(true);
    });
    expect(claims(CONVERSATION_DOCUMENTS_KEY)).toBe(true);
    expect(claims(appsGetQueryKey({ path: { assistant_id: "asst-1" } }))).toBe(
      false,
    );
  });

  test("invalidates plugin list / catalog / open-detail queries on plugins:list sync tag", async () => {
    const queryClient = freshQueryClient();
    const calls: unknown[] = [];
    queryClient.invalidateQueries = ((arg: unknown) => {
      calls.push(arg);
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit(syncEvent([SYNC_TAGS.pluginsList]));
    await waitFor(() => {
      const queryKeys = calls.map(
        (arg) => (arg as { queryKey: readonly unknown[] }).queryKey,
      );
      const pathOpts = { path: { assistant_id: "asst-1" } };
      expect(queryKeys).toEqual(
        expect.arrayContaining([
          pluginsGetQueryKey(pathOpts),
          pluginsSearchGetQueryKey(pathOpts),
          mcpQueryKeys.list("asst-1"),
          mcpQueryKeys.details("asst-1"),
          // The broad sync carries no name, so every open plugin detail + drift
          // inspect is invalidated via partial key (see invalidatePluginQueries).
          [{ _id: "pluginsByNameGet", path: { assistant_id: "asst-1" } }],
          [
            {
              _id: "pluginsByNameInspectGet",
              path: { assistant_id: "asst-1" },
            },
          ],
        ]) as never,
      );
    });
  });

  test.each([false, true])(
    "rechecks capabilities immediately after process replacement (previous support: %s)",
    async (previousSupport) => {
      const queryClient = freshQueryClient();
      const queryKey = ["assistant-capability", "composerSettings", "asst-1"];
      const otherKey = ["assistant-capability", "composerSettings", "asst-2"];
      queryClient.setQueryData(queryKey, previousSupport);
      queryClient.setQueryData(otherKey, previousSupport);
      let finishHealth: (value: boolean) => void = () => {};
      const queryFn = mock(
        () =>
          new Promise<boolean>((resolve) => {
            finishHealth = resolve;
          }),
      );
      const options = { queryKey, queryFn, staleTime: 60_000 };
      const observer = new QueryObserver(queryClient, options);
      const unsubscribe = observer.subscribe(() => {});
      renderHook(() => useAssistantResourceSync(), {
        wrapper: createWrapper(queryClient),
      });
      expect(queryFn).not.toHaveBeenCalled();
      publish("sse.opened", {
        assistantId: "asst-1",
        cause: previousSupport ? "error" : "fresh",
      });
      expect(queryClient.getQueryData<boolean>(queryKey)).toBeUndefined();
      expect(observer.getCurrentResult().isPending).toBe(true);
      expect(queryClient.getQueryData<boolean>(otherKey)).toBe(previousSupport);
      const firstSend = queryClient.fetchQuery(options);
      finishHealth(!previousSupport);
      expect(await firstSend).toBe(!previousSupport);
      expect(observer.getCurrentResult().data).toBe(!previousSupport);
      expect(queryFn).toHaveBeenCalledTimes(1);
      unsubscribe();
      queryClient.clear();
    },
  );

  test("a disconnect clears unobserved capabilities before another draft opens", async () => {
    const queryClient = freshQueryClient();
    const queryKey = ["assistant-capability", "composerSettings", "asst-1"];
    queryClient.setQueryData(queryKey, false);
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    publish("sse.closed", { reason: "connection lost" });
    expect(queryClient.getQueryData<boolean>(queryKey)).toBeUndefined();
    const queryFn = mock(async () => true);
    expect(
      await queryClient.fetchQuery<boolean>({
        queryKey,
        queryFn,
        staleTime: 60_000,
      }),
    ).toBe(true);
    expect(queryFn).toHaveBeenCalledTimes(1);
    queryClient.clear();
  });

  test("a failed reconnect probe does not restore the previous process capability", async () => {
    const queryClient = freshQueryClient();
    const queryKey = ["assistant-capability", "composerSettings", "asst-1"];
    queryClient.setQueryData(queryKey, true);
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => {
        throw new Error("Unavailable");
      },
      staleTime: 60_000,
    });
    const unsubscribe = observer.subscribe(() => {});
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    publish("sse.opened", { assistantId: "asst-1", cause: "error" });
    await waitFor(() => expect(observer.getCurrentResult().isError).toBe(true));
    expect(queryClient.getQueryData<boolean>(queryKey)).toBeUndefined();
    unsubscribe();
    queryClient.clear();
  });

  test("an event from another assistant leaves capabilities intact", () => {
    const queryClient = freshQueryClient();
    const queryKey = ["assistant-capability", "composerSettings", "asst-1"];
    queryClient.setQueryData(queryKey, true);
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    publish("sse.opened", { assistantId: "asst-2", cause: "error" });
    expect(queryClient.getQueryData<boolean>(queryKey)).toBe(true);
    queryClient.clear();
  });

  test("does not invalidate unrelated resources on reconnect", async () => {
    const queryClient = freshQueryClient();
    const invalidate = mock(() => Promise.resolve());
    queryClient.invalidateQueries = invalidate;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });

    publish("sse.opened", { assistantId: "asst-1", cause: "error" });

    // Let the former 500 ms reconnect debounce window pass.
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(invalidate).not.toHaveBeenCalled();
  });

  test("invalidates home-feed query on home_feed_updated", async () => {
    const queryClient = freshQueryClient();
    let predicate:
      | ((query: { queryKey: readonly unknown[] }) => boolean)
      | undefined;
    queryClient.invalidateQueries = ((arg: unknown) => {
      predicate = (
        arg as {
          predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
        }
      ).predicate;
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({
      type: "home_feed_updated",
      updatedAt: "2026-05-21T00:00:00Z",
      newItemCount: 1,
    } as unknown as AssistantEvent);
    await waitFor(() => {
      expect(predicate).toBeDefined();
    });
    expect(
      predicate!({
        queryKey: homeFeedGetQueryKey({
          path: { assistant_id: "asst-1" },
          query: { timeAwaySeconds: 0 },
        }),
      }),
    ).toBe(true);
    expect(predicate!({ queryKey: avatarQueryKey("asst-1") })).toBe(false);
  });

  test("invalidates the home feed on relationship_state_updated", async () => {
    const queryClient = freshQueryClient();
    const predicates: Array<
      (query: { queryKey: readonly unknown[] }) => boolean
    > = [];
    queryClient.invalidateQueries = ((arg: unknown) => {
      const pred = (
        arg as {
          predicate?: (query: { queryKey: readonly unknown[] }) => boolean;
        }
      ).predicate;
      if (pred) {
        predicates.push(pred);
      }
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({
      type: "relationship_state_updated",
      updatedAt: "2026-05-21T00:00:00Z",
    } as unknown as AssistantEvent);
    await waitFor(() => {
      expect(predicates.length).toBe(1);
    });
    const feedKey = homeFeedGetQueryKey({
      path: { assistant_id: "asst-1" },
      query: { timeAwaySeconds: 0 },
    });
    expect(predicates.some((p) => p({ queryKey: feedKey }))).toBe(true);
    expect(
      predicates.every((p) => !p({ queryKey: avatarQueryKey("asst-1") })),
    ).toBe(true);
  });

  test("invalidates the home state on relationship_state_updated", async () => {
    const queryClient = freshQueryClient();
    const calls: InvalidateCall[] = [];
    queryClient.invalidateQueries = ((arg: InvalidateCall) => {
      calls.push(arg);
      return Promise.resolve();
    }) as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({
      type: "relationship_state_updated",
      updatedAt: "2026-05-21T00:00:00Z",
    } as unknown as AssistantEvent);
    const homeStateKey = keyId(
      homeStateGetQueryKey({ path: { assistant_id: "asst-1" } }),
    );
    await waitFor(() => {
      expect(calls.some((call) => keyId(call.queryKey) === homeStateKey)).toBe(
        true,
      );
    });
  });

  test("invalidates identity query on identity_changed event", async () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({ type: "identity_changed" } as unknown as AssistantEvent);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({
        queryKey: assistantIdentityQueryKey("asst-1"),
      });
    });
  });

  test("invalidates avatar query on avatar_updated event", async () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({ type: "avatar_updated" } as unknown as AssistantEvent);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({
        queryKey: avatarQueryKey("asst-1"),
      });
    });
  });

  test("ignores conversation-scoped events (text deltas, tool calls, etc.)", () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    emit({
      type: "assistant_text_delta",
      conversationId: "convo-1",
      delta: "hi",
    } as unknown as AssistantEvent);
    expect(spy).not.toHaveBeenCalled();
  });

  test("self-echo suppression: ignores sync_changed from same client", () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    const selfEvent = {
      ...syncEvent([SYNC_TAGS.assistantAvatar]),
      originClientId: getClientId(),
    };
    emit(selfEvent);
    expect(spy).not.toHaveBeenCalled();
  });

  test("self-echo suppression: processes sync_changed from different client", async () => {
    const queryClient = freshQueryClient();
    const spy = mock(() => Promise.resolve());
    queryClient.invalidateQueries = spy as never;
    renderHook(() => useAssistantResourceSync(), {
      wrapper: createWrapper(queryClient),
    });
    const otherEvent = {
      ...syncEvent([SYNC_TAGS.assistantAvatar]),
      originClientId: "other-client-id",
    };
    emit(otherEvent);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith({
        queryKey: avatarQueryKey("asst-1"),
      });
    });
  });
});
