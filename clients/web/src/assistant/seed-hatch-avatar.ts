import type { QueryClient } from "@tanstack/react-query";

import {
  fetchCharacterTraits,
  saveCharacterTraits,
} from "@/assistant/avatar-api";
import { captureError } from "@/lib/error-reporting/capture-error";
import { avatarQueryKey } from "@/hooks/use-assistant-avatar";
import type { CharacterTraits } from "@/types/avatar";

export async function seedHatchAvatar(
  assistantId: string,
  traits: CharacterTraits,
  queryClient: QueryClient,
): Promise<void> {
  try {
    const existing = await fetchCharacterTraits(assistantId);
    if (!existing) {
      await saveCharacterTraits(assistantId, traits);
    }
    void queryClient.invalidateQueries({
      queryKey: avatarQueryKey(assistantId),
    });
  } catch (err) {
    captureError(err, { context: "onboarding_avatar_sync" });
  }
}
