import { useAssistantSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.10.8";

export function useSupportsCompleteProfileSnapshots(): boolean {
  return useAssistantSupports(MIN_VERSION);
}
