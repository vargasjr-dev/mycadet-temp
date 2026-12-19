import { useEffect } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";

import { toast } from "@mycadet/design-library/components/toast";

import { t } from "@/i18n";

import { workspaceThemeGet } from "@/generated/daemon/sdk.gen";
import { workspaceThemeGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import { useBusSubscription } from "@/hooks/use-bus-subscription";
import { SYNC_TAGS } from "@/lib/sync/types";
import { getClientId } from "@/lib/client-identity";
import { toApiError } from "@/utils/api-errors";
import {
  applyWorkspaceThemeTokens,
  type WorkspaceTheme,
} from "@/domains/settings/utils/workspace-theme-tokens";

export async function fetchWorkspaceTheme(
  assistantId: string,
  signal?: AbortSignal,
): Promise<WorkspaceTheme | null> {
  const { data, error, response } = await workspaceThemeGet({
    path: { assistant_id: assistantId },
    throwOnError: false,
    signal,
  });
  if (!response || !response.ok) {
    if (response?.status === 404) {
      return null;
    }
    if (response) {
      throw toApiError(error, response);
    }
    throw error ?? new Error("Failed to fetch workspace theme.");
  }
  return (data?.theme ?? null) as WorkspaceTheme | null;
}

export function useWorkspaceTheme(assistantId: string | null): void {
  const queryClient = useQueryClient();
  const enabled = !!assistantId;

  const { data: theme } = useQuery({
    queryKey: workspaceThemeGetQueryKey({
      path: { assistant_id: assistantId ?? "" },
    }),
    queryFn: ({ signal }) => fetchWorkspaceTheme(assistantId ?? "", signal),
    enabled,
    refetchOnWindowFocus: false,
  });

  // Apply on every resolved theme; clearing when the theme is removed, or when
  // the hook is disabled (assistant inactive / switched away), reverts to the
  // base-theme values. These vars live outside React on <html>, so a disabled
  // hook must actively clear a prior assistant's theme rather than leave it
  // applied. This hook is the sole writer of these vars.
  useEffect(() => {
    applyWorkspaceThemeTokens(enabled ? theme?.tokens : undefined);
  }, [enabled, theme]);

  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: workspaceThemeGetQueryKey({
        path: { assistant_id: assistantId ?? "" },
      }),
    });
  };

  useBusSubscription("sse.event", (envelope) => {
    if (!enabled) {
      return;
    }
    const event = envelope.message;
    if (event.type !== "sync_changed") {
      return;
    }
    if (!event.tags.includes(SYNC_TAGS.assistantTheme)) {
      return;
    }
    invalidate();
    // A change from another client (or the assistant itself) is worth
    // announcing; a self-originated write already updated locally.
    if (event.originClientId && event.originClientId === getClientId()) {
      return;
    }
    toast.info(t("useWorkspaceTheme.updated"));
  });

  useBusSubscription("sse.opened", ({ cause }) => {
    if (!enabled) {
      return;
    }
    if (cause === "fresh") {
      return;
    }
    invalidate();
  });
}
