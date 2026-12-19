import { useQuery } from "@tanstack/react-query";

import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import { configGetOptions } from "@/generated/daemon/@tanstack/react-query.gen";

export function useInspectAvailable(): boolean {
  const assistantId = useActiveAssistantId();
  const { data: config } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 60_000,
  });
  return config?.llmRequestLogs?.enabled === true;
}
