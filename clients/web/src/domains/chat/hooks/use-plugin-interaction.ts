import { useQueryClient } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { plugininteractionresponsePost } from "@/generated/daemon/sdk.gen";
import type { PlugininteractionresponsePostData } from "@/generated/daemon/types.gen";
import {
  pendingInteractionsQuery,
  usePendingInteractions,
} from "./use-pending-interactions";

export type PluginDecision =
  PlugininteractionresponsePostData["body"]["decision"];

export function usePluginInteraction(conversationId: string) {
  const assistantId = useActiveAssistantId();
  const queryClient = useQueryClient();
  const { data: pending, refetch } = usePendingInteractions(
    assistantId,
    conversationId,
  );
  const data = pending?.pendingPlugin;
  if (!data) {
    return null;
  }
  async function submit(requestId: string, decision: PluginDecision) {
    const { response } = await plugininteractionresponsePost({
      path: { assistant_id: assistantId },
      body: { requestId, conversationId, decision },
      throwOnError: false,
    });
    if (!response?.ok && response?.status !== 404) {
      throw new Error("Plugin response failed");
    }
    // The event may arrive before the POST returns. Only repair a
    // still-visible card, sharing any refetch the event already started.
    const { queryKey } = pendingInteractionsQuery(assistantId, conversationId);
    if (
      queryClient.getQueryData(queryKey)?.pendingPlugin?.requestId === requestId
    ) {
      await refetch({ cancelRefetch: false });
    }
  }
  return {
    prompt: data,
    submit: (decision: PluginDecision) => submit(data.requestId, decision),
  };
}
