import { useCallback, useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  homeFeedByIdActionsByActionIdPost,
  homeFeedByIdPatch,
  homeFeedGet,
  notificationsInboxGet,
  notificationsInboxByIdPatch,
  notificationsInboxByIdActionsByActionIdPost,
  notificationsInboxMarkallPost,
  homeFeedMarkallPost,
} from "@/generated/daemon/sdk.gen";
import {
  notificationsInboxGetQueryKey,
  notificationsInboxGetSetQueryData,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type {
  NotificationsInboxGetResponse,
  NotificationsInboxByIdPatchData,
  NotificationsInboxMarkallPostData,
} from "@/generated/daemon/types.gen";
import { useBusSubscription } from "@/hooks/use-bus-subscription";

type FeedItemStatus = NotificationsInboxMarkallPostData["body"]["to"];

function useInboxOptions(assistantId: string | null) {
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
export function useInvalidateNotificationInbox(assistantId: string | null) {
  const queryClient = useQueryClient();
  const feedOpts = useInboxOptions(assistantId);
  const feedQueryKey = useMemo(
    () => notificationsInboxGetQueryKey(feedOpts),
    [feedOpts],
  );
  return useCallback(() => {
    if (!assistantId) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: feedQueryKey });
  }, [assistantId, queryClient, feedQueryKey]);
}

export function useNotificationInboxQuery(assistantId: string | null) {
  const queryClient = useQueryClient();

  const feedOpts = useInboxOptions(assistantId);
  const feedQueryKey = useMemo(
    () => notificationsInboxGetQueryKey(feedOpts),
    [feedOpts],
  );

  useBusSubscription("app.resume", () => {
    if (assistantId) {
      void queryClient.invalidateQueries({ queryKey: feedQueryKey });
    }
  });

  const query = useQuery({
    queryKey: feedQueryKey,
    queryFn: async ({ signal }) => {
      const result = await notificationsInboxGet({
        ...feedOpts,
        signal,
        throwOnError: false,
      });
      // Probe only with a read. Never replay a mutation (especially an action
      // that creates a conversation) on a different route after an error.
      if (result.response?.status === 404) {
        const { data } = await homeFeedGet({
          ...feedOpts,
          signal,
          throwOnError: true,
        });
        return { ...data, legacy: true };
      }
      if (!result.data) {
        throw result.error;
      }
      return { ...result.data, legacy: false };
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
      status: NotificationsInboxByIdPatchData["body"]["status"];
    }) => {
      const { data } = await (
        query.data?.legacy ? homeFeedByIdPatch : notificationsInboxByIdPatch
      )({
        path: { assistant_id: assistantId!, id: itemId },
        body: { status },
        throwOnError: true,
      });
      return data;
    },

    onMutate: async ({ itemId, status }) => {
      await queryClient.cancelQueries({ queryKey: feedQueryKey });

      const previous =
        queryClient.getQueryData<NotificationsInboxGetResponse>(feedQueryKey);

      notificationsInboxGetSetQueryData(queryClient, feedOpts, (old) => {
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
        notificationsInboxGetSetQueryData(
          queryClient,
          feedOpts,
          context.previous,
        );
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
      const { data } = await (
        query.data?.legacy
          ? homeFeedByIdActionsByActionIdPost
          : notificationsInboxByIdActionsByActionIdPost
      )({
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
        queryClient.getQueryData<NotificationsInboxGetResponse>(feedQueryKey);

      notificationsInboxGetSetQueryData(queryClient, feedOpts, (old) => {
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
        notificationsInboxGetSetQueryData(
          queryClient,
          feedOpts,
          context.previous,
        );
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
      from: NotificationsInboxMarkallPostData["body"]["from"];
      to: FeedItemStatus;
      ids?: string[];
    }) => {
      const { data } = await (
        query.data?.legacy ? homeFeedMarkallPost : notificationsInboxMarkallPost
      )({
        path: { assistant_id: assistantId! },
        body: { from, to, ids },
        throwOnError: true,
      });
      return data;
    },

    onMutate: async ({ from, to, ids }) => {
      await queryClient.cancelQueries({ queryKey: feedQueryKey });

      const previous =
        queryClient.getQueryData<NotificationsInboxGetResponse>(feedQueryKey);

      const fromSet = new Set<FeedItemStatus>(from);
      const idSet = ids ? new Set(ids) : null;
      notificationsInboxGetSetQueryData(queryClient, feedOpts, (old) => {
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
        notificationsInboxGetSetQueryData(
          queryClient,
          feedOpts,
          context.previous,
        );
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
