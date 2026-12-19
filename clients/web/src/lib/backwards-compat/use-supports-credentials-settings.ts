import { useAssistantScopedSupports } from "./utils";

const MIN_VERSION = "0.10.8";

export function useSupportsCredentialsSettings(
  ownerAssistantId: string | null | undefined,
): boolean {
  return useAssistantScopedSupports(MIN_VERSION, ownerAssistantId);
}
