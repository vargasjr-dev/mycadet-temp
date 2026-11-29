import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@mycadet/design-library";

import {
  visibleProfilesForPicker,
  type ProfilePickerEntry,
} from "@/assistant/profile-pickers";
import { useStickyProfiles } from "@/assistant/use-sticky-profiles";

import {
  composerProfiles,
  favoriteModes,
  serializeComposerWrite,
} from "@/domains/chat/utils/composer-configuration";
import {
  composerSettingsGetOptions,
  composerSettingsGetQueryKey,
  configGetOptions,
  configGetQueryKey,
  conversationsByIdGetOptions,
  conversationsByIdGetQueryKey,
} from "@/generated/daemon/@tanstack/react-query.gen";
import {
  composerSettingsPatch,
  conversationsByIdInferenceprofilePut,
} from "@/generated/daemon/sdk.gen";
import type {
  ComposerSettingsGetResponse,
  ConfigGetResponse,
} from "@/generated/daemon/types.gen";
import {
  assistantCapabilityOptions,
  useAssistantCapabilityQuery,
} from "@/hooks/use-assistant-capability";
import { useSupportsCompleteProfileSnapshots } from "@/lib/backwards-compat/complete-profile-snapshots";
import { useTranslation } from "@/i18n";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { badRequestMessage } from "@/utils/api-errors";
import { findConversation } from "@/utils/conversation-cache";

const DEFAULT_PREFERENCES: ComposerSettingsGetResponse["preferences"] = {
  favoriteModeIds: [],
  lastModeId: null,
  lastAutonomy: null,
};

/**
 * use-mode-selection — the composer's mode picker: the current mode plus the
 * write that changes it (optimistically, then parked as a draft's pending
 * profile or serialized as the row's inference profile, with the choice
 * recorded as `lastModeId` + favorites last). The autonomy hook's mode twin —
 * the settings menu is its only call site, and the selection state lives here
 * rather than in the composer configuration context. The in-flight write
 * counts against the composer store's `selectionSaving` so the composer's
 * send gate keeps holding sends during a mode change.
 */
/**
 * The mode picker's selection surface — what the settings menu renders from.
 */
export type ModeSelection = ReturnType<typeof useModeSelection>;

export function useModeSelection() {
  const assistantId = useResolvedAssistantStore.use.assistantId();
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const sessionGeneration = useComposerStore.use.sessionGeneration();
  const capability = useAssistantCapabilityQuery("composerSettings");
  const supportsPreferences = capability.data === true;
  const draftIds = useConversationStore.use.draftConversationIds();
  const pendingProfiles = useConversationStore.use.pendingDraftProfiles();
  const id = useConversationStore.use.activeConversationId();
  const scope = `${sessionGeneration}:${assistantId}:${id ?? ""}`;
  const isDraft = !!id && draftIds.has(id);
  const hasRow =
    !!id && !isDraft && !findConversation(queryClient, assistantId, id)?.draft;
  const config = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 30_000,
  });
  const conversation = useQuery({
    ...conversationsByIdGetOptions({
      path: { assistant_id: assistantId, id: id ?? "" },
    }),
    enabled: hasRow,
  });
  const settings = useQuery({
    ...composerSettingsGetOptions({ path: { assistant_id: assistantId } }),
    enabled: supportsPreferences,
  });
  const preferences = settings.data?.preferences ?? DEFAULT_PREFERENCES;
  const { profiles, profileOrder } = useStickyProfiles(
    config.data?.llm,
    assistantId,
  );
  const allProfiles = useMemo<ProfilePickerEntry[]>(
    () => composerProfiles(profiles, profileOrder),
    [profiles, profileOrder],
  );
  const requireOwnProviderAndModel = useSupportsCompleteProfileSnapshots();
  const [optimistic, setOptimistic] = useState<{
    scope: string;
    mode?: string;
  }>({ scope: "" });
  const local = optimistic.scope === scope ? optimistic : undefined;
  const mode =
    local?.mode ??
    (id ? pendingProfiles.get(id) : undefined) ??
    conversation.data?.conversation.inferenceProfile ??
    config.data?.llm?.activeProfile ??
    null;
  const visibleProfiles = visibleProfilesForPicker(allProfiles, [mode], {
    requireOwnProviderAndModel,
  });
  const favorites = favoriteModes(
    preferences.favoriteModeIds,
    visibleProfiles,
    mode,
  );
  const revision = useRef(0);
  const promoting = useRef(new Set<string>());

  // A draft's pending profile survived a send (the send raced the write) —
  // promote it onto the row now that the row exists, clearing the pending
  // only when the row carries the same choice (a newer pending re-promotes).
  useEffect(() => {
    if (!id || !hasRow) {
      return;
    }
    const target = id;
    const key = `${assistantId}:${target}:mode`;

    async function persistMode(value: string, rowId: string): Promise<void> {
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await conversationsByIdInferenceprofilePut({
        path: { assistant_id: assistantId, id: rowId },
        body: { profile: value },
        throwOnError: true,
      });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        throw new Error("Composer context changed");
      }
      await queryClient.invalidateQueries({
        queryKey: conversationsByIdGetQueryKey({
          path: { assistant_id: assistantId, id: rowId },
        }),
      });
    }

    function promote(value: string | undefined): void {
      const promotionKey = `${sessionGeneration}:${key}`;
      if (value === undefined || promoting.current.has(promotionKey)) {
        return;
      }
      promoting.current.add(promotionKey);
      void serializeComposerWrite(key, () => persistMode(value, target))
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
          const pendingValue = store.pendingDraftProfiles.get(target);
          if (pendingValue === value) {
            store.clearPendingDraftProfile(target);
          } else {
            promote(pendingValue);
          }
        });
    }
    promote(pendingProfiles.get(target));
  }, [id, assistantId, hasRow, pendingProfiles, sessionGeneration, t]);

  const selectMode = async (value: string): Promise<boolean> => {
    if (!id || !config.isSuccess) {
      return false;
    }
    const target = id;
    useComposerStore.getState().bumpSelectionSaving(scope, 1);
    const version = ++revision.current;
    setOptimistic({ scope, mode: value });
    try {
      const selection = (async () => {
        if (!hasRow) {
          useConversationStore.getState().setPendingDraftProfile(target, value);
        } else {
          await serializeComposerWrite(
            `${assistantId}:${target}:mode`,
            async () => {
              if (
                useComposerStore.getState().sessionGeneration !==
                sessionGeneration
              ) {
                throw new Error("Composer context changed");
              }
              await conversationsByIdInferenceprofilePut({
                path: { assistant_id: assistantId, id: target },
                body: { profile: value },
                throwOnError: true,
              });
              if (
                useComposerStore.getState().sessionGeneration !==
                sessionGeneration
              ) {
                throw new Error("Composer context changed");
              }
              await queryClient.invalidateQueries({
                queryKey: conversationsByIdGetQueryKey({
                  path: { assistant_id: assistantId, id: target },
                }),
              });
              useConversationStore.getState().clearPendingDraftProfile(target);
            },
          );
        }
      })();
      const preferencesSaved = saveLastMode(selection, value).catch(() => {
        if (
          useComposerStore.getState().sessionGeneration === sessionGeneration
        ) {
          toast.error(t("composerConfiguration.preferencesFailed"));
        }
      });
      await selection;
      if (
        revision.current === version &&
        useComposerStore.getState().sessionGeneration === sessionGeneration
      ) {
        setOptimistic((current) =>
          current.scope === scope ? { scope: "" } : current,
        );
      }
      await preferencesSaved;
      return true;
    } catch (error) {
      if (
        revision.current === version &&
        useComposerStore.getState().sessionGeneration === sessionGeneration
      ) {
        setOptimistic((current) =>
          current.scope === scope ? { scope: "" } : current,
        );
        toast.error(
          badRequestMessage(error) ?? t("composerConfiguration.saveFailed"),
        );
      }
      return false;
    } finally {
      useComposerStore.getState().bumpSelectionSaving(scope, -1);
    }
  };

  return {
    mode,
    modeReady: config.isSuccess && !!id,
    selectMode,
    profiles: visibleProfiles,
    allProfiles,
    favorites,
    preferences,
    supportsPreferences,
    preferencesAvailable: settings.isSuccess,
  };

  /**
   * The preferences leg of a selection: waits for the write to settle, then
   * records the choice as `lastModeId` (+ its favorite standing) in the
   * composer settings — only when the assistant supports preferences and the
   * session that started the selection is still the one on screen. Enqueued
   * at selection time so cross-chat settling selections record `lastModeId`
   * in selection order — the latest choice wins.
   */
  async function saveLastMode(
    selection: Promise<void>,
    picked: string,
  ): Promise<void> {
    await serializeComposerWrite(`preferences:${assistantId}`, async () => {
      try {
        await selection;
      } catch {
        return;
      }
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        return;
      }
      const supported = await queryClient.fetchQuery(
        assistantCapabilityOptions("composerSettings", assistantId),
      );
      if (
        !supported ||
        useComposerStore.getState().sessionGeneration !== sessionGeneration
      ) {
        return;
      }
      const key = composerSettingsGetQueryKey({
        path: { assistant_id: assistantId },
      });
      const settings = await queryClient.ensureQueryData(
        composerSettingsGetOptions({ path: { assistant_id: assistantId } }),
      );
      await queryClient.cancelQueries({ queryKey: key });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        return;
      }
      const current =
        queryClient.getQueryData<ComposerSettingsGetResponse>(key)
          ?.preferences ?? settings.preferences;
      const llm = queryClient.getQueryData<ConfigGetResponse>(
        configGetQueryKey({ path: { assistant_id: assistantId } }),
      )?.llm;
      const catalog = llm?.profiles
        ? composerProfiles(llm.profiles, llm.profileOrder ?? [])
        : allProfiles;
      const result = await composerSettingsPatch({
        path: { assistant_id: assistantId },
        body: {
          lastModeId: picked,
          favoriteModeIds: favoriteModes(
            current.favoriteModeIds,
            catalog,
            picked,
          ).map((entry) => entry.name),
        },
        throwOnError: true,
      });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        return;
      }
      queryClient.setQueryData(key, result.data);
    });
  }
}
