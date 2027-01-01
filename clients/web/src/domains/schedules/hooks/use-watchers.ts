import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import {
  watchersListPost,
  watchersUpdatePost,
} from "@/generated/daemon/sdk.gen";
import type {
  WatchersListPostResponse,
  WatchersUpdatePostData,
  WatchersUpdatePostResponse,
} from "@/generated/daemon/types.gen";
import { useTranslation } from "@/i18n";
import { captureError } from "@/lib/error-reporting/capture-error";
import { toast } from "@mycadet/design-library/components/toast";

export type Watcher = WatchersUpdatePostResponse;
export type WatcherEvent = Extract<
  WatchersListPostResponse,
  { events: unknown }
>["events"][number];
type WatcherUpdate = Omit<WatchersUpdatePostData["body"], "watcher_id">;

const watchersQueryKey = (assistantId: string) => ["watchers", assistantId];

function watchersQueryOptions(assistantId: string) {
  return queryOptions({
    queryKey: [...watchersQueryKey(assistantId), "list"],
    queryFn: async (): Promise<Watcher[]> => {
      const { data } = await watchersListPost({
        path: { assistant_id: assistantId },
        body: {},
        throwOnError: true,
      });
      return Array.isArray(data) ? data : [];
    },
    // An assistant that predates this page refuses the request every time.
    retry: false,
    staleTime: 10_000,
  });
}

/** A watcher's most recent events, newest first. */
export function watcherEventsQueryOptions(
  assistantId: string,
  watcherId: string,
) {
  return queryOptions({
    queryKey: [...watchersQueryKey(assistantId), "events", watcherId],
    queryFn: async (): Promise<WatcherEvent[]> => {
      const { data } = await watchersListPost({
        path: { assistant_id: assistantId },
        body: { watcher_id: watcherId },
        throwOnError: true,
      });
      return Array.isArray(data) ? [] : data.events;
    },
    staleTime: 10_000,
  });
}

export function useWatchers(assistantId: string) {
  const { t } = useTranslation("schedules");
  const queryClient = useQueryClient();
  const { data } = useQuery(watchersQueryOptions(assistantId));

  const update = useMutation({
    mutationFn: ({ id, changes }: { id: string; changes: WatcherUpdate }) =>
      watchersUpdatePost({
        path: { assistant_id: assistantId },
        body: { watcher_id: id, ...changes },
        throwOnError: true,
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: watchersQueryKey(assistantId),
      }),
    onError: (error) => {
      captureError(error, { context: "watcher_update" });
      toast.error(t("watchers.updateFailed"));
    },
  });

  return { watchers: data ?? [], update };
}
