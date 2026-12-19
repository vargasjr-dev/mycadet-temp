import { useCallback, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  homeFeedByIdActionsByActionIdPost,
  homeFeedByIdPatch,
  homeFeedGet,
  homeFeedMarkallPost,
} from "@/generated/daemon/sdk.gen";
import {
  homeFeedGetQueryKey,
  homeFeedGetSetQueryData,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type {
  HomeFeedGetResponse,
  HomeFeedByIdPatchData,
  HomeFeedMarkallPostData,
} from "@/generated/daemon/types.gen";
import { useBusSubscription } from "@/hooks/use-bus-subscription";

type FeedItemStatus = HomeFeedMarkallPostData["body"]["to"];

function useHomeFeedOptions(assistantId: string | null) {
  return useMemo(
    () => ({
      path: { assistant_id: assistantId ?? "" },
      // Older daemons require this parameter even when fetching notifications.
      query: { timeAwaySeconds: 0 },
    }),
    [assistantId],
  );
}

/**
 * Ask for the feed to be refetched, for a surface that changes what the feed
 * projects without going through the feed's own mutations (a guardian
 * decision, whose receipt the daemon writes back into the feed item). A
 * no-op until the active assistant has resolved.
 */
export function useInvalidateHomeFeed(assistantId: string | null) {
  const queryClient = useQueryClient();
  const feedOpts = useHomeFeedOptions(assistantId);
  const feedQueryKey = useMemo(() => homeFeedGetQueryKey(feedOpts), [feedOpts]);
  return useCallback(() => {
    if (!assistantId) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: feedQueryKey });
  }, [assistantId, queryClient, feedQueryKey]);
}

export function useHomeFeedQuery(assistantId: string | null) {
  const queryClient = useQueryClient();

  const feedOpts = useHomeFeedOptions(assistantId);
  const feedQueryKey = useMemo(() => homeFeedGetQueryKey(feedOpts), [feedOpts]);

  useBusSubscription("app.resume", () => {
    if (assistantId) {
      void queryClient.invalidateQueries({ queryKey: feedQueryKey });
    }
  });

  const query = useQuery({
    queryKey: feedQueryKey,
    queryFn: async ({ signal }) => {
      const { data } = await homeFeedGet({
        ...feedOpts,
        signal,
        throwOnError: true,
      });
      return data;
    },
    enabled: Boolean(assistantId),
    staleTime: 30_000,
  });

  const updateStatus = useMutation({
    mutationFn: async ({
      itemId,
      status,
    }: {
      itemId: string;
      status: HomeFeedByIdPatchData["body"]["status"];
    }) => {
      const { data } = await homeFeedByIdPatch({
        path: { assistant_id: assistantId!, id: itemId },
        body: { status },
        throwOnError: true,
      });
      return data;
    },

    onMutate: async ({ itemId, status }) => {
      await queryClient.cancelQueries({ queryKey: feedQueryKey });

      const previous =
        queryClient.getQueryData<HomeFeedGetResponse>(feedQueryKey);

      homeFeedGetSetQueryData(queryClient, feedOpts, (old) => {
        if (!old) {
          return old;
        }
        return {
          ...old,
          items: old.items.map((item) =>
            item.id === itemId ? { ...item, status } : item,
          ),
        };
      });

      return { previous };
    },

    onError: (_err, _vars, context) => {
      if (context?.previous) {
        homeFeedGetSetQueryData(queryClient, feedOpts, context.previous);
      }
    },

    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: feedQueryKey });
    },
  });

  const triggerAction = useMutation({
    mutationFn: async ({
      itemId,
      actionId,
    }: {
      itemId: string;
      actionId: string;
    }) => {
      const { data } = await homeFeedByIdActionsByActionIdPost({
        path: {
          assistant_id: assistantId!,
          id: itemId,
          actionId,
        },
        throwOnError: true,
      });
      return data;
    },

    onMutate: async ({ itemId }) => {
      await queryClient.cancelQueries({ queryKey: feedQueryKey });

      const previous =
        queryClient.getQueryData<HomeFeedGetResponse>(feedQueryKey);

      homeFeedGetSetQueryData(queryClient, feedOpts, (old) => {
        if (!old) {
          return old;
        }
        return {
          ...old,
          items: old.items.map((item) =>
            item.id === itemId
              ? { ...item, status: "acted_on" as const }
              : item,
          ),
        };
      });

      return { previous };
    },

    onError: (_err, _vars, context) => {
      if (context?.previous) {
        homeFeedGetSetQueryData(queryClient, feedOpts, context.previous);
      }
    },

    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: feedQueryKey });
    },
  });

  const markAll = useMutation({
    mutationFn: async ({
      from,
      to,
      ids,
    }: {
      from: HomeFeedMarkallPostData["body"]["from"];
      to: FeedItemStatus;
      ids?: string[];
    }) => {
      const { data } = await homeFeedMarkallPost({
        path: { assistant_id: assistantId! },
        body: { from, to, ids },
        throwOnError: true,
      });
      return data;
    },

    onMutate: async ({ from, to, ids }) => {
      await queryClient.cancelQueries({ queryKey: feedQueryKey });

      const previous =
        queryClient.getQueryData<HomeFeedGetResponse>(feedQueryKey);

      const fromSet = new Set<FeedItemStatus>(from);
      const idSet = ids ? new Set(ids) : null;
      homeFeedGetSetQueryData(queryClient, feedOpts, (old) => {
        if (!old) {
          return old;
        }
        const items = old.items.map((item) =>
          fromSet.has(item.status) &&
          item.status !== to &&
          (!idSet || idSet.has(item.id))
            ? { ...item, status: to }
            : item,
        );
        return {
          ...old,
          items,
        };
      });

      return { previous };
    },

    onError: (_err, _vars, context) => {
      if (context?.previous) {
        homeFeedGetSetQueryData(queryClient, feedOpts, context.previous);
      }
    },

    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: feedQueryKey });
    },
  });

  const invalidate = useCallback(() => {
    if (!assistantId) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: feedQueryKey });
  }, [assistantId, queryClient, feedQueryKey]);

  return {
    ...query,
    updateStatus,
    triggerAction,
    markAll,
    invalidate,
  };
}
