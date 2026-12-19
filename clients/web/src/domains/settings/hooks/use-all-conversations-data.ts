import { useMemo, useState } from "react";

import { useTranslation } from "@/i18n";
import { displayConversationTitle } from "@/utils/conversation-title";

import {
  type ConversationFilter,
  bucketSources,
  filterBySearch,
  filterByState,
  isBucketLoading,
  isFatalError,
  mergeConversations,
} from "@/domains/settings/hooks/use-all-conversations-data.helpers";
import {
  useArchivedConversationListQuery,
  useBackgroundConversationListQuery,
  useConversationListQuery,
  useScheduledConversationListQuery,
} from "@/hooks/conversation-queries";

export function useAllConversationsData(
  assistantId: string,
  initialFilter: ConversationFilter = "all",
) {
  const [searchText, setSearchText] = useState("");
  const [filter, setFilter] = useState<ConversationFilter>(initialFilter);
  const { t } = useTranslation();

  const { needsActive, needsArchived } = bucketSources(filter);

  const {
    conversations: active,
    isLoading: activeListLoading,
    isError: activeListError,
    refetch: refetchForeground,
  } = useConversationListQuery(assistantId, needsActive);

  const {
    conversations: background,
    isLoading: backgroundLoading,
    isError: backgroundError,
    refetch: refetchBackground,
  } = useBackgroundConversationListQuery(assistantId, needsActive);

  const {
    conversations: scheduled,
    isLoading: scheduledLoading,
    isError: scheduledError,
    refetch: refetchScheduled,
  } = useScheduledConversationListQuery(assistantId, needsActive);

  const {
    conversations: archived,
    isLoading: archivedLoading,
    isError: archivedError,
    refetch: refetchArchived,
  } = useArchivedConversationListQuery(assistantId, needsArchived);

  // The active bucket is the union of three lists, so it is only as healthy as
  // its weakest one: any of them failing drops rows the view claims to show.
  const activeLoading =
    activeListLoading || backgroundLoading || scheduledLoading;
  const activeError = activeListError || backgroundError || scheduledError;

  const refetchActive = () => {
    refetchForeground();
    refetchBackground();
    refetchScheduled();
  };

  const merged = useMemo(
    () => mergeConversations([active, background, scheduled], archived),
    [active, background, scheduled, archived],
  );

  const stateFiltered = useMemo(
    () => filterByState(merged, filter),
    [merged, filter],
  );

  const rows = useMemo(
    () =>
      filterBySearch(stateFiltered, searchText, (title) =>
        displayConversationTitle(title, t),
      ),
    [stateFiltered, searchText, t],
  );

  const loading = isBucketLoading(filter, { activeLoading, archivedLoading });
  const error = isFatalError(filter, { activeError, archivedError });

  const refetch = () => {
    if (needsActive) {
      refetchActive();
    }
    if (needsArchived) {
      refetchArchived();
    }
  };

  return {
    merged,
    rows,
    searchText,
    setSearchText,
    filter,
    setFilter,
    loading,
    error,
    refetch,
  };
}
