import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

export function useActiveAssistantId(): string {
  return useResolvedAssistantStore.use.assistantId();
}
