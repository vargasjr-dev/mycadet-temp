import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { AgentsControl } from "@/domains/chat/components/agents-control";
import { useConversationActivity } from "@/domains/chat/hooks/use-conversation-activity";
import { useTranslation } from "@/i18n";
import { routes } from "@/utils/routes";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import {
  useToolActivity,
  type ToolActivityFilter,
} from "@/domains/settings/activity/use-tool-activity";
import { ToolActivityView } from "@/domains/settings/activity/tool-activity-view";

/** Settings → Monitoring: every tool call the assistant made. */
export function MonitoringPage() {
  const assistantId = useActiveAssistantId();
  if (!assistantId) {
    return null;
  }
  return <ActivityContent key={assistantId} assistantId={assistantId} />;
}

function ActivityContent({ assistantId }: { assistantId: string }) {
  const [filter, setFilter] = useState<ToolActivityFilter>({});
  const [params] = useSearchParams();
  const conversationId = params.get("conversationId") || undefined;
  const { t } = useTranslation("settings");
  const agents = useConversationActivity(conversationId ?? null);
  const activity = useToolActivity(assistantId, { ...filter, conversationId });
  const title = activity.invocations[0]?.conversationTitle;
  return (
    <>
      {conversationId && (
        <div className="mb-4 flex items-center gap-3">
          <Link
            to={routes.settings.monitoring}
            className="shrink-0 text-body-small-default underline"
          >
            {t("activity.allConversations")}
          </Link>
          <span aria-hidden>/</span>
          <Link
            className="truncate text-body-medium-default"
            to={routes.conversation(conversationId)}
          >
            {title || t("activity.openConversation")}
          </Link>
          {agents.total > 0 && <AgentsControl activity={agents} />}
        </div>
      )}
      <ToolActivityView
        invocations={activity.invocations}
        toolNames={activity.toolNames}
        filter={{ ...filter, conversationId }}
        onFilterChange={setFilter}
        isPending={activity.isPending}
        isError={activity.isError}
        hasNextPage={activity.hasNextPage}
        isFetchingNextPage={activity.isFetchingNextPage}
        onLoadMore={activity.fetchNextPage}
        onRetry={activity.refetch}
      />
    </>
  );
}
