import { useAssistantSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.8.4";

export function useSupportsQueueSteering(): boolean {
  return useAssistantSupports(MIN_VERSION);
}
