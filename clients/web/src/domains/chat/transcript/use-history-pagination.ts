import {
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import {
  fetchLatestHistoryPage,
  fetchOlderHistoryPage,
} from "@/domains/chat/api/history";
import { shouldRetryDaemonError } from "@/utils/daemon-errors";
import type { PaginatedHistoryResult } from "@/domains/chat/transcript/types";
import { mergeAdjacentAssistantMessages } from "@/domains/chat/utils/message-merge";
import type { DisplayMessage } from "@/domains/chat/types/types";
import type { BackgroundTaskEntry } from "@/domains/chat/background-task-store";

// ---------------------------------------------------------------------------
// Query key
// ---------------------------------------------------------------------------

export const CONVERSATION_HISTORY_QUERY_KEY = "conversation-history" as const;

export function conversationHistoryQueryKey(
  assistantId: string | null,
  conversationId: string | null,
) {
  return [
    CONVERSATION_HISTORY_QUERY_KEY,
    assistantId ?? "",
    conversationId ?? "",
  ] as const;
}

export function aggregateSubagentNotifications(
  pages: readonly PaginatedHistoryResult[] | undefined,
): NonNullable<PaginatedHistoryResult["subagentNotifications"]> | undefined {
  if (!pages?.length) {
    return undefined;
  }
  const acc: NonNullable<PaginatedHistoryResult["subagentNotifications"]> = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    const ns = pages[i]?.subagentNotifications;
    if (ns?.length) {
      acc.push(...ns);
    }
  }
  return acc.length > 0 ? acc : undefined;
}

export function aggregateBackgroundToolCompletions(
  pages: readonly PaginatedHistoryResult[] | undefined,
): BackgroundTaskEntry[] | undefined {
  if (!pages?.length) {
    return undefined;
  }
  const acc: BackgroundTaskEntry[] = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    const cs = pages[i]?.backgroundToolCompletions;
    if (cs?.length) {
      acc.push(...cs);
    }
  }
  return acc.length > 0 ? acc : undefined;
}

/** The shape `useInfiniteQuery` stores under a conversation-history key. */
export type HistoryCache = InfiniteData<PaginatedHistoryResult>;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface UseHistoryPaginationParams {
  assistantId: string | null;
  conversationId: string | null;
  enabled: boolean;
}

export interface HistoryPaginationResult {
  /** Flattened messages from all loaded pages, oldest first. */
  messages: DisplayMessage[];
  /** The latest (newest) page result. */
  latestPage: PaginatedHistoryResult | undefined;
  /** Subagent notifications aggregated across all loaded pages, oldest-first. */
  subagentNotifications:
    | NonNullable<PaginatedHistoryResult["subagentNotifications"]>
    | undefined;
  /** Background-task completions aggregated across all loaded pages, oldest-first. */
  backgroundToolCompletions: BackgroundTaskEntry[] | undefined;
  /** First-time load with no cached data available. */
  isLoading: boolean;
  /** Whether the current query status is successful. */
  isSuccess: boolean;
  /** The query errored. */
  isError: boolean;
  /** The error, if any. */
  error: Error | null;
  /** Older pages are available for infinite scroll. */
  hasMore: boolean;
  /** A fetch for older pages is in progress. */
  isFetchingOlderPages: boolean;
  /** Any fetch (initial, background refetch, or older pages) is active. */
  isFetching: boolean;
  /** Load the next older page. No-op if already fetching or exhausted. */
  fetchOlderPage: () => void;
  /** Invalidate and trigger a background refetch of the latest page. */
  invalidate: () => Promise<void>;
  /** Remove cached data for this conversation (used before a destructive refresh). */
  removeCache: () => void;
  latestPageOldestTimestamp: number | null;
  oldestLoadedTimestamp: number | null;
  /** Monotonic counter that increments on each data update. */
  dataUpdatedAt: number;
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

const EMPTY_MESSAGES: DisplayMessage[] = [];

export function useHistoryPagination({
  assistantId,
  conversationId,
  enabled,
}: UseHistoryPaginationParams): HistoryPaginationResult {
  const queryClient = useQueryClient();
  const queryKey = useMemo(
    () => conversationHistoryQueryKey(assistantId, conversationId),
    [assistantId, conversationId],
  );

  const query = useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal }) => {
      if (!assistantId || !conversationId) {
        throw new Error("Missing assistantId or conversationId");
      }
      void signal; // AbortController signal available for future use
      if (pageParam != null) {
        return fetchOlderHistoryPage(assistantId, conversationId, pageParam);
      }
      return fetchLatestHistoryPage(assistantId, conversationId, undefined);
    },
    initialPageParam: null as number | null,
    getNextPageParam: (lastPage): number | undefined => {
      if (lastPage.hasMore && lastPage.oldestTimestamp != null) {
        return lastPage.oldestTimestamp;
      }
      return undefined;
    },
    enabled: enabled && !!assistantId && !!conversationId,
    staleTime: 0,
    // Keep data for unmounted queries for 5 minutes. With an average
    // of ~10 active conversations, this is the rough equivalent of the
    // old MAX_CACHED_CONVERSATIONS = 10 LRU map.
    gcTime: 5 * 60 * 1000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: shouldRetryDaemonError,
  });

  const messages = useMemo(() => {
    if (!query.data?.pages?.length) {
      return EMPTY_MESSAGES;
    }
    const { pages } = query.data;
    const flattened: DisplayMessage[] =
      pages.length === 1
        ? pages[0]!.messages
        : (() => {
            const acc: DisplayMessage[] = [];
            for (let i = pages.length - 1; i >= 0; i--) {
              acc.push(...pages[i]!.messages);
            }
            return acc;
          })();
    return mergeAdjacentAssistantMessages(flattened);
  }, [query.data]);

  const subagentNotifications = useMemo(
    () => aggregateSubagentNotifications(query.data?.pages),
    [query.data],
  );

  const backgroundToolCompletions = useMemo(
    () => aggregateBackgroundToolCompletions(query.data?.pages),
    [query.data],
  );

  const latestPage = query.data?.pages[0];
  const oldestPage = query.data?.pages[query.data.pages.length - 1];

  const invalidate = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);

  const removeCache = useCallback(() => {
    queryClient.removeQueries({ queryKey });
  }, [queryClient, queryKey]);

  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  const fetchOlderPage = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  return {
    messages,
    latestPage,
    subagentNotifications,
    backgroundToolCompletions,
    isLoading: query.isLoading,
    isSuccess: query.isSuccess,
    isError: query.isError,
    error: query.error,
    hasMore: query.hasNextPage ?? false,
    isFetchingOlderPages: query.isFetchingNextPage,
    isFetching: query.isFetching,
    fetchOlderPage,
    invalidate,
    removeCache,
    latestPageOldestTimestamp: latestPage?.oldestTimestamp ?? null,
    oldestLoadedTimestamp: oldestPage?.oldestTimestamp ?? null,
    dataUpdatedAt: query.dataUpdatedAt,
  };
}
