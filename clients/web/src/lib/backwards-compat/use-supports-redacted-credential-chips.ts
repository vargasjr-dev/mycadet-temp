import { useAssistantScopedSupports } from "./utils";

export const MIN_VERSION = "0.10.10";

export function useSupportsRedactedCredentialChips(
  transcriptAssistantId: string | null | undefined,
): boolean {
  return useAssistantScopedSupports(MIN_VERSION, transcriptAssistantId);
}
