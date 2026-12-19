import { useAssistantIdentityStore } from "@/stores/assistant-identity-store";

import { assistantSupports, whenAssistantVersionKnown } from "./utils";

const MIN_VERSION = "0.10.12";

export async function assistantSupportsCadetProviderProfiles(
  ownerAssistantId?: string | null,
  versionWaitTimeoutMs?: number,
): Promise<boolean> {
  await whenAssistantVersionKnown(versionWaitTimeoutMs);
  const hydratedAssistantId = useAssistantIdentityStore.getState().assistantId;
  if (ownerAssistantId != null && hydratedAssistantId !== ownerAssistantId) {
    return false;
  }
  return assistantSupports(MIN_VERSION);
}
