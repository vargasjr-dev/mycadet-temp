import type { QueryClient } from "@tanstack/react-query";

import { memberSlackChannelsQueryKey } from "@/domains/channels/slack-channels-query";
import { slackRosterQueryKey } from "@/domains/contacts/slack-users-query";

export function removeSlackWorkspaceQueries(
  queryClient: QueryClient,
  assistantId: string,
): void {
  queryClient.removeQueries({
    queryKey: memberSlackChannelsQueryKey(assistantId),
  });
  queryClient.removeQueries({ queryKey: slackRosterQueryKey(assistantId) });
}
