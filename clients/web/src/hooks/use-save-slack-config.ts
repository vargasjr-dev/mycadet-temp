import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { removeSlackWorkspaceQueries } from "@/utils/slack-workspace-cache";
import { channelsReadinessGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { integrationsSlackChannelConfigPost } from "@/generated/daemon/sdk.gen";

interface UseSaveSlackConfigOptions {
  assistantId: string;
  onSuccess?: () => void;
}

export function useSaveSlackConfig({
  assistantId,
  onSuccess,
}: UseSaveSlackConfigOptions) {
  const queryClient = useQueryClient();
  const readinessQueryKey = useMemo(
    () => channelsReadinessGetQueryKey({ path: { assistant_id: assistantId } }),
    [assistantId],
  );

  return useMutation({
    mutationFn: ({
      botToken,
      appToken,
    }: {
      botToken: string;
      appToken: string;
    }) => {
      if (!appToken.trim()) {
        throw new Error(
          "App token is required. Copy the xapp- token from Slack's install screen.",
        );
      }
      if (!botToken.trim()) {
        throw new Error("Bot token is required.");
      }
      return integrationsSlackChannelConfigPost({
        path: { assistant_id: assistantId },
        body: { botToken: botToken.trim(), appToken: appToken.trim() },
        throwOnError: true,
      });
    },
    onSuccess,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: readinessQueryKey });
      removeSlackWorkspaceQueries(queryClient, assistantId);
    },
  });
}
