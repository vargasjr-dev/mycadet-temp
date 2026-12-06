import { useQueryClient, type QueryClient } from "@tanstack/react-query";

import { invalidateMemoryQueries } from "@/domains/intelligence/memory-graph/invalidate-memory-queries";
import { invalidatePluginQueries } from "@/lib/invalidate-plugin-queries";
import { mcpQueryKeys } from "@/domains/settings/mcp/mcp-query-keys";
import {
  configGetQueryKey,
  composerSettingsGetQueryKey,
  configLlmCallsitesGetQueryKey,
  homeStateGetQueryKey,
  identityGetQueryKey,
  inferenceProfilesGetQueryKey,
  schedulesGetQueryKey,
  soundsAvailableGetQueryKey,
  soundsConfigGetQueryKey,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { avatarQueryKey } from "@/hooks/use-assistant-avatar";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { getClientId } from "@/lib/client-identity";
import { SYNC_TAGS } from "@/lib/sync/types";
import { useActiveAssistantId } from "@/assistant/use-active-assistant-id";
import z from "zod";

/**
 * Subscribes to assistant-resource sync events via the event bus.
 */
export function useAssistantResourceSync(): void {
  const queryClient = useQueryClient();
  const assistantId = useActiveAssistantId();
  const pathOpts = { path: { assistant_id: assistantId ?? "" } };

  useBusSubscription("sse.event", (envelope) => {
    if (!assistantId) {
      return;
    }
    const event = envelope.message;

    switch (event.type) {
      case "sync_changed":
        if (event.originClientId && event.originClientId === getClientId()) {
          return;
        }
        for (const tag of event.tags) {
          switch (tag) {
            case SYNC_TAGS.assistantAvatar:
              invalidateAvatarQueries(queryClient, assistantId);
              break;
            case SYNC_TAGS.assistantIdentity:
              void queryClient.invalidateQueries({
                queryKey: identityGetQueryKey(pathOpts),
              });
              break;
            case SYNC_TAGS.assistantComposerPreferences:
              void queryClient.invalidateQueries({
                queryKey: composerSettingsGetQueryKey(pathOpts),
              });
              void queryClient.invalidateQueries({
                queryKey: ["conversationThresholdOverride", assistantId],
              });
              break;
            case SYNC_TAGS.assistantConfig:
              void queryClient.invalidateQueries({
                queryKey: composerSettingsGetQueryKey(pathOpts),
              });
              void queryClient.invalidateQueries({
                queryKey: configGetQueryKey(pathOpts),
              });
              // The effective profile catalog is derived from config
              // (profiles, default provider), so a config write on any
              // client can change the Language Model card's rows.
              void queryClient.invalidateQueries({
                queryKey: inferenceProfilesGetQueryKey(pathOpts),
              });
              // The call-site catalog reports each action's winning profile,
              // resolved from config, so a config write on any client can
              // change it. Surfaces treat that winner as authoritative.
              void queryClient.invalidateQueries({
                queryKey: configLlmCallsitesGetQueryKey(pathOpts),
              });
              // Memory availability is derived from config (`memory.enabled`,
              // `memory.v3.live`), so a config write on any client can change
              // what the Memory surface must render.
              invalidateMemoryQueries(queryClient, assistantId);
              invalidateMcpQueries(queryClient, assistantId);
              break;
            case SYNC_TAGS.assistantSounds:
              void queryClient.invalidateQueries({
                queryKey: soundsConfigGetQueryKey(pathOpts),
              });
              void queryClient.invalidateQueries({
                queryKey: soundsAvailableGetQueryKey(pathOpts),
              });
              break;
            case SYNC_TAGS.assistantSchedules:
              void queryClient.invalidateQueries({
                queryKey: schedulesGetQueryKey(pathOpts),
              });
              void queryClient.invalidateQueries({
                queryKey: [
                  {
                    _id: "schedulesByIdRunsGet",
                    path: { assistant_id: assistantId },
                  },
                ],
              });
              void queryClient.invalidateQueries({
                queryKey: [
                  {
                    _id: "schedulesUsagesummaryGet",
                    path: { assistant_id: assistantId },
                  },
                ],
              });
              break;
            case SYNC_TAGS.appsList:
              void queryClient.invalidateQueries({
                predicate: (query) =>
                  isGeneratedQueryKey(query.queryKey, "appsGet"),
              });
              break;
            case SYNC_TAGS.documentsList:
              // The assets pill keys by `query.conversationId` and the Library
              // by the assistant path alone, so match on the operation id to
              // cover both key shapes.
              void queryClient.invalidateQueries({
                predicate: (query) =>
                  isGeneratedQueryKey(query.queryKey, "documentsGet"),
              });
              break;
            case SYNC_TAGS.pluginsList:
              invalidatePluginQueries(queryClient, assistantId);
              invalidateMcpQueries(queryClient, assistantId);
              break;
            case SYNC_TAGS.mcpList:
              invalidateMcpQueries(queryClient, assistantId);
              break;
          }
        }
        return;

      case "home_feed_updated":
        void queryClient.invalidateQueries({
          predicate: (query) =>
            isGeneratedQueryKey(query.queryKey, "homeFeedGet"),
        });
        return;

      // The daemon rewrites the relationship snapshot at a turn boundary,
      // which is also when the feed can have gained an item, so the feed is
      // marked stale alongside the snapshot itself.
      case "relationship_state_updated":
        void queryClient.invalidateQueries({
          predicate: (query) =>
            isGeneratedQueryKey(query.queryKey, "homeFeedGet"),
        });
        void queryClient.invalidateQueries({
          queryKey: homeStateGetQueryKey(pathOpts),
        });
        return;

      case "identity_changed":
        void queryClient.invalidateQueries({
          queryKey: identityGetQueryKey(pathOpts),
        });
        return;

      case "avatar_updated":
        invalidateAvatarQueries(queryClient, assistantId);
        return;
    }
  });

  useBusSubscription("sse.closed", () => {
    if (assistantId) {
      resetAssistantCapabilities(queryClient, assistantId);
    }
  });

  useBusSubscription("sse.opened", ({ assistantId: connectedId }) => {
    if (connectedId !== assistantId) {
      return;
    }
    // A replacement process can advertise different endpoints. Clear the
    // previous answers immediately, before drafts can capture their defaults.
    resetAssistantCapabilities(queryClient, assistantId);
  });
}

function resetAssistantCapabilities(
  queryClient: QueryClient,
  assistantId: string,
): void {
  void queryClient.resetQueries({
    queryKey: ["assistant-capability"],
    predicate: (query) => query.queryKey[2] === assistantId,
  });
}

/** The canonical avatar cache plus every chooser row variant for the same id. */
function invalidateAvatarQueries(
  queryClient: QueryClient,
  assistantId: string,
  refetchType?: "active" | "none",
): void {
  void queryClient.invalidateQueries({
    queryKey: avatarQueryKey(assistantId),
    refetchType,
  });
}

const generatedKeySchema = z.object({ _id: z.unknown() });
function isGeneratedQueryKey(
  queryKey: readonly unknown[],
  id: string,
): boolean {
  const firstKeyPart = generatedKeySchema.safeParse(queryKey[0]);
  return firstKeyPart.success && firstKeyPart.data._id === id;
}

function invalidateMcpQueries(
  queryClient: QueryClient,
  assistantId: string,
  refetchType: "active" | "none" = "active",
): void {
  void queryClient.invalidateQueries({
    queryKey: mcpQueryKeys.list(assistantId),
    refetchType,
  });
  void queryClient.invalidateQueries({
    queryKey: mcpQueryKeys.details(assistantId),
    refetchType,
  });
}
