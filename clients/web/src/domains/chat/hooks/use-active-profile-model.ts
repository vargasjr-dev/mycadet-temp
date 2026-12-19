import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  configGetOptions,
  conversationsByIdGetOptions,
  inferenceProfilesGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type { InferenceProfileSummary } from "@/generated/daemon/types.gen";

export interface ActiveProfileModel {
  provider: string;
  model: string;
  supportsVision?: boolean;
}

/**
 * @param pendingProfile Profile stashed in the composer for a conversation
 *   whose row hasn't loaded yet (a draft, or one opened by URL mid-load) - see
 *   `pendingDraftProfiles` in `conversation-store`. It's the effective profile
 *   until the row materializes, so capability gating (e.g. image attachments)
 *   should reflect it. A loaded per-conversation override still wins.
 */
export function useActiveProfileModel(
  assistantId: string | null,
  conversationId: string | undefined,
  pendingProfile?: string | null,
): ActiveProfileModel | null {
  const { data: config } = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId ?? "" } }),
    enabled: !!assistantId,
    staleTime: 30_000,
  });

  const { data: convData } = useQuery({
    ...conversationsByIdGetOptions({
      path: { assistant_id: assistantId ?? "", id: conversationId ?? "" },
    }),
    enabled: !!assistantId && !!conversationId,
  });

  const { data: profilesData } = useQuery({
    ...inferenceProfilesGetOptions({
      path: { assistant_id: assistantId ?? "" },
    }),
    enabled: !!assistantId,
    staleTime: 30_000,
  });

  return useMemo(() => {
    const globalActive = config?.llm?.activeProfile ?? null;
    const convOverride = convData?.conversation.inferenceProfile ?? null;
    const effective = convOverride ?? pendingProfile ?? globalActive;

    if (!effective) {
      return null;
    }
    const summary: InferenceProfileSummary | undefined =
      profilesData?.profiles.find((profile) => profile.name === effective);
    if (!summary?.provider || !summary.model) {
      return null;
    }
    return {
      provider: summary.provider,
      model: summary.model,
      ...(typeof summary.supportsVision === "boolean"
        ? { supportsVision: summary.supportsVision }
        : {}),
    };
  }, [config, convData, profilesData, pendingProfile]);
}
