import {
  slackChannelsGetOptions,
  slackChannelsGetQueryKey,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type { SlackChannelsGetResponse } from "@/generated/daemon/types.gen";

export type SlackChannel = SlackChannelsGetResponse["channels"][number];

function memberChannelsRequestOptions(assistantId: string) {
  return {
    path: { assistant_id: assistantId },
    // Member-only is the product contract for the presence list (no toggle).
    query: { memberOnly: "true" } as const,
  };
}

export function memberSlackChannelsOptions(assistantId: string) {
  return slackChannelsGetOptions(memberChannelsRequestOptions(assistantId));
}

export function memberSlackChannelsQueryKey(assistantId: string) {
  return slackChannelsGetQueryKey(memberChannelsRequestOptions(assistantId));
}
