import { useState } from "react";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import {
  useToolActivity,
  type ToolActivityFilter,
} from "@/domains/settings/activity/use-tool-activity";
import { ToolActivityView } from "@/domains/settings/activity/tool-activity-view";

/** Settings → Activity: every tool call the assistant made. */
export function ActivityPage() {
  const assistantId = useActiveAssistantId();
  if (!assistantId) {
    return null;
  }
  return <ActivityContent key={assistantId} assistantId={assistantId} />;
}

function ActivityContent({ assistantId }: { assistantId: string }) {
  const [filter, setFilter] = useState<ToolActivityFilter>({});
  const activity = useToolActivity(assistantId, filter);
  return (
    <ToolActivityView
      invocations={activity.invocations}
      toolNames={activity.toolNames}
      filter={filter}
      onFilterChange={setFilter}
      isPending={activity.isPending}
      isError={activity.isError}
      hasNextPage={activity.hasNextPage}
      isFetchingNextPage={activity.isFetchingNextPage}
      onLoadMore={activity.fetchNextPage}
      onRetry={activity.refetch}
    />
  );
}
