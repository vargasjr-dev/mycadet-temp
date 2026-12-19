import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import type {
  InstalledPlugin,
  PluginCatalogMatch,
  PluginListItem,
} from "@/lib/plugins/types";
import { mergePlugins, sortPlugins } from "@/lib/plugins/utils";
import {
  pluginsGetQueryKey,
  pluginsSearchGetOptions,
} from "@/generated/daemon/@tanstack/react-query.gen";
import { pluginsGet } from "@/generated/daemon/sdk.gen";
import type { PluginsGetResponse } from "@/generated/daemon/types.gen";
import { t } from "@/i18n";
import { installedPluginsQueryOptions } from "@/lib/installed-plugins-query";

// The catalog (the daemon's cached, rate-limited GitHub listing) changes
// rarely, so `staleTime` keeps it warm across tab switches and revisiting
// doesn't refetch. The installed read carries its own staleTime via
// `installedPluginsQueryOptions`.
const CATALOG_STALE_TIME_MS = 5 * 60 * 1000; // 5 minutes

// Stable empty references so consumers' `useMemo`s don't recompute while a
// query is still pending (`?? []` would mint a new array each render).
const EMPTY_INSTALLED: InstalledPlugin[] = [];
const EMPTY_MATCHES: PluginCatalogMatch[] = [];

// Uncategorized bucket slug; mirrors the daemon's UNCATEGORIZED.
export const SYSTEM_CATEGORY = "system";

export interface UsePluginsListResult {
  /** Installed + catalog merged into one deduped, sorted list. */
  items: PluginListItem[];
  /**
   * True until the installed list first resolves. The catalog loads in the
   * background and must not block the installed plugins from rendering.
   */
  isLoading: boolean;
  /** True until the catalog (available-to-install) first resolves. */
  catalogLoading: boolean;
  /** Fatal: the installed list failed to load. Catalog failures degrade. */
  isError: boolean;
  /** Whether the installed list has resolved at least once, including cached data. */
  installedLoaded: boolean;
  /** True while either underlying query is fetching (incl. background). */
  isFetching: boolean;
  /**
   * Non-fatal: the catalog failed to load. The list still renders the
   * installed plugins; the view surfaces this as a degraded "installed only".
   */
  catalogError: boolean;
  categorySupported: boolean;
  pluginToggleSupported: boolean;
  /**
   * Unfiltered installed category counts from the server (before the category
   * filter is applied). Undefined on daemons without taxonomy support.
   */
  installedCategoryCounts: Record<string, number> | undefined;
  installedPlugins: InstalledPlugin[];
  /** Unfiltered installed total, the rail's installed baseline. */
  installedTotal: number | undefined;
  /** Full, unfiltered catalog matches (carry `category`) for rail counts. */
  catalogMatches: PluginCatalogMatch[];
  unfilteredInstalledNames: Set<string>;
}

/** Installed read with the older-daemon 404 → empty degradation. */
async function fetchInstalled(
  assistantId: string,
  category: string | undefined,
  signal: AbortSignal,
): Promise<PluginsGetResponse> {
  const result = await pluginsGet({
    path: { assistant_id: assistantId },
    query: { q: undefined, category },
    signal,
    throwOnError: false,
  });
  const status = result.response?.status;
  if (status === 404) {
    return { plugins: [] };
  }
  if (!result.response?.ok) {
    throw new Error(t("usePluginsList.failureMessage", { ns: "intelligence" }));
  }
  return result.data ?? { plugins: [] };
}

function useStickyAssistantCapability(
  assistantId: string,
  observed: boolean,
): boolean {
  const [latch, setLatch] = useState({ assistantId, latched: false });
  const latchedForThisAssistant =
    latch.assistantId === assistantId ? latch.latched : false;
  if (latch.assistantId !== assistantId) {
    // Reset during render (the discarded render's effects never commit) so the
    // stale latch can't gate even one render for the new assistant.
    setLatch({ assistantId, latched: false });
  }
  useEffect(() => {
    if (observed) {
      setLatch((prev) =>
        prev.assistantId === assistantId && prev.latched
          ? prev
          : { assistantId, latched: true },
      );
    }
  }, [assistantId, observed]);
  return latchedForThisAssistant || observed;
}

export function usePluginsList(
  assistantId: string,
  category: string | null = null,
  /** Disable every underlying query (e.g. daemons without the plugin surface). */
  enabled: boolean = true,
): UsePluginsListResult {
  const categoryParam = category ?? undefined;

  const installedQuery = useQuery({
    queryKey: pluginsGetQueryKey({
      path: { assistant_id: assistantId },
      query: { q: undefined, category: categoryParam },
    }),
    queryFn: ({ signal }) => fetchInstalled(assistantId, categoryParam, signal),
    enabled: Boolean(assistantId) && enabled,
    staleTime: CATALOG_STALE_TIME_MS,
  });

  const installedCountsQuery = useQuery({
    ...installedPluginsQueryOptions(assistantId),
    enabled: Boolean(assistantId) && enabled && category !== null,
  });

  const catalogQuery = useQuery({
    ...pluginsSearchGetOptions({
      path: { assistant_id: assistantId },
      query: { q: undefined },
    }),
    enabled: Boolean(assistantId) && enabled,
    staleTime: CATALOG_STALE_TIME_MS,
  });

  const unfilteredInstalledNames = useMemo(() => {
    const source =
      category !== null
        ? (installedCountsQuery.data?.plugins ?? installedQuery.data?.plugins)
        : installedQuery.data?.plugins;
    return new Set((source ?? EMPTY_INSTALLED).map((p) => p.name));
  }, [
    category,
    installedCountsQuery.data?.plugins,
    installedQuery.data?.plugins,
  ]);

  const items = useMemo(() => {
    const installed = installedQuery.data?.plugins ?? EMPTY_INSTALLED;
    const matches = catalogQuery.data?.matches ?? EMPTY_MATCHES;
    const availableMatches = (
      category === null
        ? matches
        : matches.filter((m) => (m.category ?? SYSTEM_CATEGORY) === category)
    ).filter((m) => !unfilteredInstalledNames.has(m.name));
    return sortPlugins(mergePlugins(installed, availableMatches));
  }, [
    installedQuery.data?.plugins,
    catalogQuery.data?.matches,
    category,
    unfilteredInstalledNames,
  ]);

  // The unfiltered installed read backs both the rail counts and category
  // support: the main read while no category is selected (its key is already
  // unfiltered), the parallel counts read once one is. Reading the filtered
  // main read instead would make these go undefined mid-selection while the
  // filtered request is in flight.
  const unfilteredInstalledData =
    category !== null ? installedCountsQuery.data : installedQuery.data;

  // Both are sticky per-assistant capabilities (see useStickyAssistantCapability),
  // observed live from the unfiltered read: category support = counts present,
  // toggle support = any installed plugin carries `enabled`.
  const categorySupported = useStickyAssistantCapability(
    assistantId,
    unfilteredInstalledData?.categoryCounts !== undefined,
  );
  const pluginToggleSupported = useStickyAssistantCapability(
    assistantId,
    (unfilteredInstalledData?.plugins ?? EMPTY_INSTALLED).some(
      (p) => p.enabled !== undefined,
    ),
  );

  const queryClient = useQueryClient();
  const healedAssistant = useRef<string | null>(null);
  useEffect(() => {
    if (healedAssistant.current === assistantId) {
      return;
    }
    if (!catalogQuery.isSuccess) {
      return;
    }
    const installed = unfilteredInstalledData?.plugins;
    if (!installed?.length) {
      return;
    }
    const realCategory = new Map(
      (catalogQuery.data?.matches ?? EMPTY_MATCHES).map((m) => [
        m.name,
        m.category,
      ]),
    );
    const stale = installed.some((p) => {
      const real = realCategory.get(p.name);
      return (
        real != null &&
        real !== SYSTEM_CATEGORY &&
        (p.category ?? SYSTEM_CATEGORY) === SYSTEM_CATEGORY
      );
    });
    if (!stale) {
      return;
    }
    healedAssistant.current = assistantId;
    void queryClient.invalidateQueries({
      queryKey: pluginsGetQueryKey({
        path: { assistant_id: assistantId },
        query: { q: undefined },
      }),
    });
  }, [
    assistantId,
    catalogQuery.isSuccess,
    catalogQuery.data?.matches,
    unfilteredInstalledData?.plugins,
    queryClient,
  ]);

  return {
    items,
    // Installed-only: a slow/retrying catalog must not hide installed plugins.
    isLoading: installedQuery.isLoading,
    catalogLoading: catalogQuery.isLoading,
    // Only the installed failure is fatal; a catalog failure degrades.
    isError: installedQuery.isError,
    installedLoaded: installedQuery.data !== undefined,
    isFetching: installedQuery.isFetching || catalogQuery.isFetching,
    catalogError: catalogQuery.isError,
    categorySupported,
    pluginToggleSupported,
    installedCategoryCounts: unfilteredInstalledData?.categoryCounts,
    installedPlugins: unfilteredInstalledData?.plugins ?? EMPTY_INSTALLED,
    installedTotal: unfilteredInstalledData?.totalCount,
    catalogMatches: catalogQuery.data?.matches ?? EMPTY_MATCHES,
    unfilteredInstalledNames,
  };
}
