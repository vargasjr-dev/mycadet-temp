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

/**
 * use-composer-configuration — the composer configuration CONTEXT's chrome:
 * the menu's open state and the send gate. The mode picker's selection
 * machinery lives in use-mode-selection (the settings menu's call site) and
 * the autonomy dial in use-autonomy-selection (the autonomy group's); this
 * hook owns only what the composer itself needs — the open state shared by
 * the attachment pickers, and `readyForDraft`, which holds sends while a
 * selection write is still settling or a draft's configuration hasn't
 * initialized.
 */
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
