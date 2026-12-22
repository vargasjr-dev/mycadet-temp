import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { toast } from "@mycadet/design-library";

import {
  visibleProfilesForPicker,
  type ProfilePickerEntry,
} from "@/assistant/profile-pickers";
import { useStickyProfiles } from "@/assistant/use-sticky-profiles";

import {
  composerProfileCatalogOptions,
  modelProfiles,
  favoriteModelProfiles,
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
import { useSupportsInferenceProfiles } from "@/lib/backwards-compat/use-supports-inference-profiles";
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

export type ModelProfileSelection = ReturnType<typeof useModelProfileSelection>;

export function useModelProfileSelection() {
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
  const supportsCatalog = useSupportsInferenceProfiles();
  const catalogOptions = composerProfileCatalogOptions(assistantId);
  const { data: catalog } = useQuery({
    ...catalogOptions,
    enabled: supportsCatalog,
  });
  const allProfiles = useMemo<ProfilePickerEntry[]>(
    () => modelProfiles(profiles, profileOrder, catalog?.profiles),
    [profiles, profileOrder, catalog],
  );
  const requireOwnProviderAndModel = useSupportsCompleteProfileSnapshots();
  const [optimistic, setOptimistic] = useState<{
    scope: string;
    modelProfile?: string;
  }>({ scope: "" });
  const local = optimistic.scope === scope ? optimistic : undefined;
  const modelProfile =
    local?.modelProfile ??
    (id ? pendingProfiles.get(id) : undefined) ??
    conversation.data?.conversation.inferenceProfile ??
    config.data?.llm?.activeProfile ??
    null;
  const visibleProfiles = visibleProfilesForPicker(
    allProfiles,
    [modelProfile],
    {
      requireOwnProviderAndModel,
    },
  );
  const favorites = favoriteModelProfiles(
    preferences.favoriteModeIds,
    visibleProfiles,
    modelProfile,
  );
  const revision = useRef(0);

  const selectModelProfile = async (value: string): Promise<boolean> => {
    if (!id || !config.isSuccess) {
      return false;
    }
    const target = id;
    useComposerStore.getState().bumpSelectionSaving(scope, 1);
    const version = ++revision.current;
    setOptimistic({ scope, modelProfile: value });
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
      const preferencesSaved = saveLastModelProfile(selection, value).catch(
        () => {
          if (
            useComposerStore.getState().sessionGeneration === sessionGeneration
          ) {
            toast.error(t("composerConfiguration.preferencesFailed"));
          }
        },
      );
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
    modelProfile,
    modelProfileReady: config.isSuccess,
    selectModelProfile,
    profiles: visibleProfiles,
    allProfiles,
    favorites,
    supportsPreferences,
    preferencesAvailable: settings.isSuccess,
  };

  async function saveLastModelProfile(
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
      const effective = queryClient.getQueryData(catalogOptions.queryKey);
      const catalog =
        effective || llm?.profiles
          ? modelProfiles(
              llm?.profiles ?? {},
              llm?.profileOrder ?? [],
              effective?.profiles,
            )
          : allProfiles;
      const result = await composerSettingsPatch({
        path: { assistant_id: assistantId },
        body: {
          lastModeId: picked,
          favoriteModeIds: favoriteModelProfiles(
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
