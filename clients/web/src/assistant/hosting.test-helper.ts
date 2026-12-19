import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";

export function setResolvedAssistant(assistantId = "asst-local"): void {
  useResolvedAssistantStore.getState().setAssistantId(assistantId);
}
