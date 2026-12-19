import { useAssistantScopedSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.8.1";

export function useSupportsBookmarks(
  ownerAssistantId: string | null | undefined,
): boolean {
  return useAssistantScopedSupports(MIN_VERSION, ownerAssistantId);
}
