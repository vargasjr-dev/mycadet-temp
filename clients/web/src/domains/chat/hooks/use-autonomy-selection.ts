import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "@mycadet/design-library";

import {
  assistantCapabilityOptions,
  useAssistantCapabilityQuery,
} from "@/hooks/use-assistant-capability";
import { composerSettingsPatch } from "@/generated/daemon/sdk.gen";
import { composerSettingsGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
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
import {
  AutonomySchema,
  serializeComposerWrite,
  type Autonomy,
} from "@/domains/chat/utils/composer-configuration";
import { composerGlobalThresholdOptions } from "@/domains/chat/utils/draft-composer-configuration";

/**
 * use-autonomy-selection — the composer's autonomy dial: the current level
 * plus the write that changes it (optimistically, then parked as a draft's
 * pending autonomy or serialized as the row's override, with the choice
 * recorded as `lastAutonomy` last).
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
  const [optimistic, setOptimistic] = useState<{
    scope: string;
    autonomy?: Autonomy;
  }>({ scope: "" });
  const revision = useRef(0);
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
  const local = optimistic.scope === scope ? optimistic : undefined;
  const rawAutonomy =
    local?.autonomy ??
    (id ? pendingAutonomy.get(id) : undefined) ??
    (hasRow && !threshold.isSuccess
      ? undefined
      : (threshold.data ?? globalThreshold.data?.interactive));
  const autonomy = AutonomySchema.safeParse(rawAutonomy).data ?? null;
  const autonomyReady = !!autonomy && !!id && (hasRow || supportsPreferences);

  // A draft's pending autonomy survived a send (the send raced the write) —
  // promote it onto the row now that the row exists, clearing the pending
  // only when the row carries the same choice (a newer pending re-promotes).
  const promoting = useRef(new Set<string>());
  useEffect(() => {
    if (!id || !hasRow) {
      return;
    }
    const key = `${assistantId}:${id}:autonomy`;
    const promote = (value: Autonomy | undefined) => {
      const promotionKey = `${sessionGeneration}:${key}`;
      if (value === undefined || promoting.current.has(promotionKey)) {
        return;
      }
      promoting.current.add(promotionKey);
      void serializeComposerWrite(key, async () => {
        if (
          useComposerStore.getState().sessionGeneration !== sessionGeneration
        ) {
          throw new Error("Composer context changed");
        }
        await setConversationOverride(assistantId, id, value);
        if (
          useComposerStore.getState().sessionGeneration !== sessionGeneration
        ) {
          throw new Error("Composer context changed");
        }
        await queryClient.invalidateQueries({
          queryKey: ["conversationThresholdOverride", assistantId, id],
        });
      })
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
          const pendingValue = store.pendingDraftAutonomy.get(id);
          if (pendingValue === value) {
            store.clearPendingDraftAutonomy(id);
          } else {
            promote(pendingValue);
          }
        });
    };
    promote(pendingAutonomy.get(id));
  }, [
    id,
    assistantId,
    hasRow,
    pendingAutonomy,
    sessionGeneration,
    t,
    queryClient,
  ]);

  // All hooks have run — a conversation-less composer short-circuits here.
  if (!id) {
    return { autonomy: null, autonomyReady: false, selectAutonomy: noop };
  }

  const selectAutonomy = async (value: Autonomy): Promise<boolean> => {
    if (!autonomy || (!hasRow && !supportsPreferences)) {
      return false;
    }
    const version = ++revision.current;
    setOptimistic({ scope, autonomy: value });
    try {
      const runSelection = async (): Promise<void> => {
        if (!hasRow) {
          useConversationStore.getState().setPendingDraftAutonomy(id, value);
        } else {
          await serializeComposerWrite(
            `${assistantId}:${id}:autonomy`,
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
      };
      const selection = runSelection();
      // The preferences leg queues behind the selection in the write
      // serializer at selection time, so two chats' settling selections
      // record `lastAutonomy` in selection order — the latest choice wins.
      const preferencesSaved = saveLastAutonomy(selection, value).catch(() => {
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
    }
  };

  return { autonomy, autonomyReady, selectAutonomy };

  /**
   * The preferences leg of a selection: waits for the write to settle, then
   * records the choice as `lastAutonomy` in the composer settings — only
   * when the assistant supports preferences and the session that started
   * the selection is still the one on screen.
   */
  async function saveLastAutonomy(
    selection: Promise<void>,
    picked: Autonomy,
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
      await queryClient.cancelQueries({ queryKey: key });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        return;
      }
      const result = await composerSettingsPatch({
        path: { assistant_id: assistantId },
        body: { lastAutonomy: picked },
        throwOnError: true,
      });
      if (useComposerStore.getState().sessionGeneration !== sessionGeneration) {
        return;
      }
      queryClient.setQueryData(key, result.data);
    });
  }
}

function noop(): Promise<boolean> {
  return Promise.resolve(false);
}
