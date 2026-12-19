import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  composerGlobalThresholdOptions,
  initializeDraftComposerConfiguration,
} from "@/domains/chat/utils/draft-composer-configuration";
import {
  composerSettingsGetOptions,
  configGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import type { ComposerSettingsGetResponse } from "@/generated/daemon/types.gen";
import { useAssistantCapabilityQuery } from "@/hooks/use-assistant-capability";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";

type ComposerPreferences = ComposerSettingsGetResponse["preferences"];
const DEFAULT_PREFERENCES: ComposerPreferences = {
  favoriteModeIds: [],
  lastModeId: null,
  lastAutonomy: null,
};

export function useComposerConfiguration(
  assistantId: string,
  conversationId: string | undefined,
) {
  const sessionGeneration = useComposerStore.use.sessionGeneration();
  const capability = useAssistantCapabilityQuery("composerSettings");
  const capabilityKnown = capability.data !== undefined;
  const supportsPreferences = capability.data === true;
  const activeId = useConversationStore.use.activeConversationId();
  const draftIds = useConversationStore.use.draftConversationIds();
  const initializedDrafts =
    useConversationStore.use.initializedDraftComposerIds();
  const selectionSaving = useComposerStore.use.selectionSaving();
  const id = conversationId ?? activeId;
  const scope = `${sessionGeneration}:${assistantId}:${id ?? ""}`;
  const isDraft = !!id && draftIds.has(id);
  const config = useQuery({
    ...configGetOptions({ path: { assistant_id: assistantId } }),
    staleTime: 30_000,
  });
  const globalThreshold = useQuery({
    ...composerGlobalThresholdOptions(assistantId),
  });
  const settings = useQuery({
    ...composerSettingsGetOptions({ path: { assistant_id: assistantId } }),
    enabled: supportsPreferences,
  });
  const preferences = settings.data?.preferences ?? DEFAULT_PREFERENCES;
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [scope]);

  // Capture defaults once per real draft. Existing unloaded conversations never inherit them.
  useEffect(() => {
    if (
      !id ||
      !isDraft ||
      initializedDrafts.has(id) ||
      !config.isSuccess ||
      !globalThreshold.isSuccess ||
      !capabilityKnown ||
      (supportsPreferences && !settings.isSuccess)
    ) {
      return;
    }
    initializeDraftComposerConfiguration(
      id,
      config.data.llm,
      globalThreshold.data.interactive,
      supportsPreferences ? preferences : undefined,
    );
  }, [
    id,
    isDraft,
    initializedDrafts,
    config.isSuccess,
    config.data,
    globalThreshold.isSuccess,
    globalThreshold.data,
    capabilityKnown,
    supportsPreferences,
    settings.isSuccess,
    preferences,
  ]);

  return {
    open,
    setOpen,
    readyForDraft:
      !(selectionSaving[scope] ?? 0) &&
      (!isDraft ||
        initializedDrafts.has(id!) ||
        (capabilityKnown &&
          (config.isError || globalThreshold.isError || settings.isError))),
  };
}
export type ComposerConfiguration = ReturnType<typeof useComposerConfiguration>;
