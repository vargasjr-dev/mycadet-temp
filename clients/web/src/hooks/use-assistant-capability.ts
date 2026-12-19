import { queryOptions, useQuery } from "@tanstack/react-query";

import { getAssistantHealthz } from "@/lib/assistant-status-api";
import type { HealthzGetResponse } from "@/generated/daemon/types.gen";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";

type AssistantCapability = keyof NonNullable<
  HealthzGetResponse["capabilities"]
>;

export function useAssistantCapabilityQuery(capability: AssistantCapability) {
  const assistantId = useActiveAssistantId();
  return useQuery({
    ...assistantCapabilityOptions(capability, assistantId),
    enabled: assistantId != null,
  });
}

export function assistantCapabilityOptions(
  capability: AssistantCapability,
  assistantId: string | null,
) {
  return queryOptions({
    queryKey: ["assistant-capability", capability, assistantId],
    queryFn: async () => {
      if (!assistantId) {
        return false;
      }
      const result = await getAssistantHealthz(assistantId);
      if (!result.ok) {
        throw new Error("Unable to load assistant capabilities", {
          cause: result.error,
        });
      }
      return result.data.capabilities?.[capability] === true;
    },
    retry: false,
    // Capabilities are static per daemon process; they only change across a
    // restart/upgrade, so a long stale window avoids re-pinging healthz on
    // every mount.
    staleTime: 60_000,
  });
}

export function useAssistantCapability(
  capability: AssistantCapability,
): boolean {
  const query = useAssistantCapabilityQuery(capability);
  return !query.isError && query.data === true;
}
