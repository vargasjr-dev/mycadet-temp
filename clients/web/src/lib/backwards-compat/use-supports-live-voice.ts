import {
  assistantScopedSupports,
  useAssistantScopedSupports,
} from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.10.12";

export function useSupportsLiveVoice(
  ownerAssistantId: string | null | undefined,
): boolean {
  return useAssistantScopedSupports(MIN_VERSION, ownerAssistantId);
}

export function supportsLiveVoice(
  ownerAssistantId: string | null | undefined,
): ownerAssistantId is string {
  return assistantScopedSupports(MIN_VERSION, ownerAssistantId);
}
