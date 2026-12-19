import { useAssistantScopedSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.10.8";

/**
 * Returns `true` when the assistant that owns the Settings surface serves
 * `PUT /v1/inference/active-profile`.
 */
export function useSupportsActiveProfileRoute(
  ownerAssistantId: string | null | undefined,
): boolean {
  return useAssistantScopedSupports(MIN_VERSION, ownerAssistantId);
}
