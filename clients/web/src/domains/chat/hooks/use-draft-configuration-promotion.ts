import { useEffect, useRef } from "react";
import { toast } from "@mycadet/design-library";
import { useQueryClient } from "@tanstack/react-query";

import { conversationsByIdGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { conversationsByIdInferenceprofilePut } from "@/generated/daemon/sdk.gen";
import {
  setConversationOverride,
  type GlobalThresholds,
} from "@/lib/threshold-api";
import {
  AutonomySchema,
  serializeComposerWrite,
} from "@/domains/chat/utils/composer-configuration";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useTranslation } from "@/i18n";

/**
 * use-draft-configuration-promotion — lands a draft's pending configuration
 * (model profile + autonomy) on the conversation row once the row exists.
 *
 * A selection made on a draft (no row yet) parks in the conversation store as
 * `pendingDraftProfiles` / `pendingDraftAutonomy`. The send that creates the
 * row races the selection write, so the pending choice usually survives the
 * send and must be promoted onto the row after the fact. This runs from the
 * composer configuration provider — mounted wherever the composer is, menu
 * open or closed — because the selection hooks are menu-scoped and would
 * otherwise miss the draft→row transition in every session where the settings
 * menu never opens.
 *
 * The effect is the deliberate seam: "the draft became a row" is only
 * observable reactively here (the send path has no hook into these writes),
 * and the guards make it safe — one promotion per selection kind per session,
 * the session generation check discards stale sessions, and the pending
 * entry is cleared only when it still holds the promoted value, so a newer
 * pending re-promotes.
 */
export function useDraftConfigurationPromotion(assistantId: string): void {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const sessionGeneration = useComposerStore.use.sessionGeneration();
  const draftConversationIds = useConversationStore.use.draftConversationIds();
  const pendingProfiles = useConversationStore.use.pendingDraftProfiles();
  const pendingAutonomy = useConversationStore.use.pendingDraftAutonomy();
  const activeConversationId = useConversationStore.use.activeConversationId();
  const promoting = useRef(new Set<string>());

  useEffect(() => {
    const target = activeConversationId;
    if (!target || draftConversationIds.has(target)) {
      return;
    }
    const profile = pendingProfiles.get(target);
    const autonomy = pendingAutonomy.get(target);
    if (profile === undefined && autonomy === undefined) {
      return;
    }

    const persistProfile = async (value: string): Promise<void> => {
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await conversationsByIdInferenceprofilePut({
        path: { assistant_id: assistantId, id: target },
        body: { profile: value },
        throwOnError: true,
      });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await queryClient.invalidateQueries({
        queryKey: conversationsByIdGetQueryKey({
          path: { assistant_id: assistantId, id: target },
        }),
      });
    };

    const persistAutonomy = async (
      value: GlobalThresholds["interactive"],
    ): Promise<void> => {
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await setConversationOverride(assistantId, target, value);
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await queryClient.invalidateQueries({
        queryKey: ["conversationThresholdOverride", assistantId, target],
      });
    };

    const promoteLeg = (
      kind: "profile" | "autonomy",
      value: string,
      persist: () => Promise<void>,
    ): void => {
      const promotionKey = `${sessionGeneration}:${assistantId}:${target}:${kind}`;
      if (promoting.current.has(promotionKey)) {
        return;
      }
      promoting.current.add(promotionKey);
      void serializeComposerWrite(`${assistantId}:${target}:${kind}`, persist)
        .catch(() => {
          if (
            useComposerStore.getState().sessionGeneration === sessionGeneration
          ) {
            toast.error(t("composerConfiguration.saveFailed"));
          }
        })
        .finally(() => {
          promoting.current.delete(promotionKey);
          if (
            useComposerStore.getState().sessionGeneration !== sessionGeneration
          ) {
            return;
          }
          const store = useConversationStore.getState();
          const pendingValue =
            kind === "profile"
              ? store.pendingDraftProfiles.get(target)
              : store.pendingDraftAutonomy.get(target);
          if (pendingValue === value) {
            if (kind === "profile") {
              store.clearPendingDraftProfile(target);
            } else {
              store.clearPendingDraftAutonomy(target);
            }
          } else if (pendingValue !== undefined) {
            // A newer choice landed while the write was in flight — promote
            // it too; the row must end on the newest pending.
            const nextPersist =
              kind === "profile"
                ? () => persistProfile(pendingValue)
                : () => persistAutonomy(AutonomySchema.parse(pendingValue));
            promoteLeg(kind, pendingValue, nextPersist);
          }
        });
    };

    if (profile !== undefined) {
      promoteLeg("profile", profile, () => persistProfile(profile));
    }
    if (autonomy !== undefined) {
      promoteLeg("autonomy", autonomy, () => persistAutonomy(autonomy));
    }
  }, [
    activeConversationId,
    assistantId,
    draftConversationIds,
    pendingAutonomy,
    pendingProfiles,
    sessionGeneration,
    t,
    queryClient,
  ]);
}
