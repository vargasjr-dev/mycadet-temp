import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

export function useSetupLocalAssistant(assistantId: string): string {
  useResolvedAssistantStore.getState().setAssistantId(assistantId);
  return assistantId;
}
