import { useMutation, useQueryClient } from "@tanstack/react-query";

import { PLUGIN_TOGGLE_ERROR } from "@/domains/intelligence/plugins/constants";
import { invalidatePluginQueries } from "@/lib/invalidate-plugin-queries";
import { pluginsGetQueryKey } from "@/generated/daemon/@tanstack/react-query.gen";
import {
  pluginsByNameDisablePost,
  pluginsByNameEnablePost,
} from "@/generated/daemon/sdk.gen";
import type { PluginsGetResponse } from "@/generated/daemon/types.gen";
import { toast } from "@mycadet/design-library";

interface TogglePluginVariables {
  name: string;
  nextEnabled: boolean;
}

export interface UsePluginToggleResult {
  /** Enable (`nextEnabled=true`) or disable a plugin, optimistically. */
  toggle: (name: string, nextEnabled: boolean) => void;
  /** Name of the plugin whose toggle is in flight, or `null` when idle. */
  togglingName: string | null;
}

export function usePluginToggle(assistantId: string): UsePluginToggleResult {
  const queryClient = useQueryClient();

  const listQueryFilter = {
    queryKey: pluginsGetQueryKey({ path: { assistant_id: assistantId } }),
  };

  // Set `name`'s `enabled` across every matching cache variant, leaving other
  // rows (and other caches) untouched.
  const setRowEnabled = (name: string, enabled: boolean) => {
    queryClient.setQueriesData<PluginsGetResponse>(listQueryFilter, (prev) =>
      prev
        ? {
            ...prev,
            plugins: prev.plugins.map((plugin) =>
              plugin.name === name ? { ...plugin, enabled } : plugin,
            ),
          }
        : prev,
    );
  };

  const mutation = useMutation({
    mutationFn: async ({ name, nextEnabled }: TogglePluginVariables) => {
      const result = await (nextEnabled
        ? pluginsByNameEnablePost({
            path: { assistant_id: assistantId, name },
            throwOnError: false,
          })
        : pluginsByNameDisablePost({
            path: { assistant_id: assistantId, name },
            throwOnError: false,
          }));
      const status = result.response?.status;
      if (result.response?.ok || status === 409) {
        return result;
      }
      throw new Error(`Plugin toggle failed (${status ?? "network error"})`);
    },
    onMutate: async ({ name, nextEnabled }) => {
      await queryClient.cancelQueries(listQueryFilter);
      setRowEnabled(name, nextEnabled);
    },
    onError: (_error, { name, nextEnabled }) => {
      setRowEnabled(name, !nextEnabled);
      toast.error(PLUGIN_TOGGLE_ERROR);
    },
    onSettled: (_data, _error, variables) => {
      invalidatePluginQueries(queryClient, assistantId, variables.name);
    },
  });

  const toggle = (name: string, nextEnabled: boolean) => {
    mutation.mutate({ name, nextEnabled });
  };

  return {
    toggle,
    togglingName: mutation.isPending
      ? (mutation.variables?.name ?? null)
      : null,
  };
}
