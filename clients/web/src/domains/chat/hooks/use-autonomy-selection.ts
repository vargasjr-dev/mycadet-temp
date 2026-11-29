import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@mycadet/design-library";

import { composerSettingsGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { composerSettingsPatch } from "@/generated/daemon/sdk.gen";
import { assistantCapabilityOptions } from "@/hooks/use-assistant-capability";
import { useAssistantCapabilityQuery } from "@/hooks/use-assistant-capability";
import { useTranslation } from "@/i18n";
import {
  getConversationOverride,
  setConversationOverride,
} from "@/lib/threshold-api";
import { useComposerStore } from "@/domains/chat/composer-store";
import { useConversationStore } from "@/stores/conversation-store";
import { useResolvedAssistantStore } from "@/stores/resolved-assistant-store";
import { badRequestMessage } from "@/utils/api-errors";
import { findConversation } from "@/utils/conversation-cache";
import { serializeComposerWrite } from "@/domains/chat/utils/composer-configuration";
import type { Autonomy } from "@/domains/chat/utils/composer-configuration";
import { composerGlobalThresholdOptions } from "@/domains/chat/utils/draft-composer-configuration";
import {
  useComposerSelectionStore,
  type SelectionKind,
} from "@/domains/chat/composer-selection-store";

/**
 * use-autonomy-selection — the composer's autonomy selection flow, written
 * from scratch as its own hook (relocated out of `useComposerConfiguration`'s
 * `select`, whose shared machinery this replaces for autonomy).
 *
 * The flow: optimistically display the picked level (the shared selection
 * store), then either park it as the draft's pending autonomy (a draft
 * conversation, promoted when the row exists) or serialize the override write
 * against the row, and record the choice as `lastAutonomy` in the composer
 * preferences last. The menu's summary and this hook's control display the
 * same value because both call this hook.
 */
export function useAutonomySelection() {
  const assistantId = useResolvedAssistantStore.use.assistantId();
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const sessionGeneration = useComposerStore.use.sessionGeneration();
  const capability = useAssistantCapabilityQuery("composerSettings");
  const supportsPreferences = capability.data === true;
  const draftIds = useConversationStore.use.draftConversationIds();
  const pendingAutonomy = useConversationStore.use.pendingDraftAutonomy();
  const id = useConversationStore.use.activeConversationId();
  const scope = `${sessionGeneration}:${assistantId}:${id ?? ""}`;
  const isDraft = !!id && draftIds.has(id);
  const hasRow =
    !!id && !isDraft && !findConversation(queryClient, assistantId, id)?.draft;
  const globalThreshold = useQuery({
    ...composerGlobalThresholdOptions(assistantId),
  });
  const threshold = useQuery({
    queryKey: ["conversationThresholdOverride", assistantId, id],
    queryFn: () => getConversationOverride(assistantId, id!),
    enabled: hasRow,
  });
  const optimistic = useComposerSelectionStore.use.optimistic();
  const local = optimistic.scope === scope ? optimistic : undefined;
  const rawAutonomy =
    local?.autonomy ??
    (id ? pendingAutonomy.get(id) : undefined) ??
    (hasRow && !threshold.isSuccess
      ? undefined
      : (threshold.data ?? globalThreshold.data?.interactive));
  const autonomy: Autonomy | null =
    rawAutonomy === "none" ||
    rawAutonomy === "low" ||
    rawAutonomy === "medium" ||
    rawAutonomy === "high"
      ? rawAutonomy
      : null;

  const selectAutonomy = async (value: Autonomy): Promise<boolean> => {
    const kind: SelectionKind = "autonomy";
    if (!id || !autonomy || (!hasRow && !supportsPreferences)) {
      return false;
    }
    const selectionStore = useComposerSelectionStore.getState();
    const revision = selectionStore.beginSelection(scope, kind);
    selectionStore.setOptimistic(scope, { autonomy: value });
    try {
      const selection = (async () => {
        if (!hasRow) {
          useConversationStore.getState().setPendingDraftAutonomy(id, value);
        } else {
          await serializeComposerWrite(
            `${assistantId}:${id}:${kind}`,
            async () => {
              if (
                useComposerStore.getState().sessionGeneration !==
                sessionGeneration
              ) {
                throw new Error("Composer context changed");
              }
              await setConversationOverride(assistantId, id, value);
              if (
                useComposerStore.getState().sessionGeneration !==
                sessionGeneration
              ) {
                throw new Error("Composer context changed");
              }
              await queryClient.invalidateQueries({
                queryKey: ["conversationThresholdOverride", assistantId, id],
              });
              useConversationStore.getState().clearPendingDraftAutonomy(id);
            },
          );
        }
      })();
      const preferencesSaved = saveLastAutonomy({
        selection,
        value,
        assistantId,
        sessionGeneration,
        queryClient,
      }).catch(() => {
        if (
          useComposerStore.getState().sessionGeneration === sessionGeneration
        ) {
          toast.error(t("composerConfiguration.preferencesFailed"));
        }
      });
      await selection;
      useComposerSelectionStore
        .getState()
        .clearOptimistic(scope, kind, revision);
      await preferencesSaved;
      return true;
    } catch (error) {
      useComposerSelectionStore
        .getState()
        .clearOptimistic(scope, kind, revision);
      if (useComposerStore.getState().sessionGeneration === sessionGeneration) {
        toast.error(
          badRequestMessage(error) ?? t("composerConfiguration.saveFailed"),
        );
      }
      return false;
    } finally {
      useComposerSelectionStore.getState().endSelection(scope, kind);
    }
  };

  const autonomyReady = !!autonomy && !!id && (hasRow || supportsPreferences);
  return { autonomy, autonomyReady, selectAutonomy };
}

/**
 * The preferences leg of an autonomy selection: waits for the write to
 * settle, then records the choice as `lastAutonomy` in the composer settings
 * — only when the assistant supports preferences and the session that started
 * the selection is still the one on screen.
 */
async function saveLastAutonomy(args: {
  selection: Promise<void>;
  value: Autonomy;
  assistantId: string;
  sessionGeneration: number;
  queryClient: ReturnType<typeof useQueryClient>;
}): Promise<void> {
  const { selection, value, assistantId, sessionGeneration, queryClient } =
    args;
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
    await queryClient.cancelQueries({ queryKey: key });
    if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
      return;
    }
    const result = await composerSettingsPatch({
      path: { assistant_id: assistantId },
      body: { lastAutonomy: value },
      throwOnError: true,
    });
    if (useComposerStore.getState().sessionGeneration === sessionGeneration) {
      queryClient.setQueryData(key, result.data);
    }
  });
}
