import assert from "node:assert/strict";
/**
 * Tests for the plugins route handlers in `plugins-routes.ts`.
 *
 * GET /v1/plugins (list):
 *   - Projection from `InstalledPluginInfo` → response shape (id, name,
 *     description, version, path; issues + icon omitted when absent)
 *   - `?q=` substring filter (case-insensitive across id/name/description)
 *   - Trimming + empty-string fallthrough on `?q=`
 *   - Empty install dir → `{ plugins: [], categoryCounts: {}, totalCount: 0 }`
 *   - Issues array surfaced when present
 *   - `category` resolved from the marketplace catalog (null when unknown)
 *   - `categoryCounts` / `totalCount` computed before the `?category=` filter
 *   - `?category=` filters the list while counts stay unfiltered
 *   - A catalog fetch failure degrades `category` to null without erroring
 *
 * GET /v1/plugins/search (catalog search):
 *   - Resolves the catalog for `?ref=` and filters it by `?q=`
 *   - Empty / missing `?q=` is passed through as the empty-regex
 *     ("match-all") query — the lib's documented contract
 *   - Wraps `InvalidSearchPatternError` into a 400 (BadRequestError)
 *   - Wraps unknown errors into a 500 (InternalError) with the lib's
 *     message preserved
 *   - Re-packs the lib's `readonly` match array into mutable arrays so
 *     downstream serializers can introspect freely
 *
 * DELETE /v1/plugins/:name (uninstall):
 *   - Forwards `pathParams.name` to the `uninstallPlugin` lib
 *   - Returns `{ name, target }` mirroring the lib's `UninstallPluginResult`
 *   - Publishes `sync_changed(plugins:list)` on success (threading the
 *     `x-cadet-client-id` origin); no broadcast on an error path
 *   - Maps `InvalidPluginNameError` → BadRequestError (400)
 *   - Maps `PluginNotInstalledError` → NotFoundError (404)
 *   - Maps unknown errors → InternalError (500) with message preserved
 *
 * POST /v1/plugins/:name/enable | disable (toggle):
 *   - Forwards `pathParams.name` to the `enablePlugin` / `disablePlugin` lib
 *   - Returns `{ ok: true }` and publishes a `sync_changed` carrying the
 *     `plugins:list` tag via the canonical resource-sync publisher (enable and
 *     disable emit the SAME invalidation)
 *   - Threads `x-cadet-client-id` into the published event's `originClientId`
 *   - Enable pokes the imperative plugin source reconcile, which activates a
 *     plugin the boot scan skipped for its sentinel and converges its
 *     schedules and MCP servers
 *   - Disable pokes the plugin-declared schedule reconcile on a successful
 *     toggle (and not on a failed one), so the plugin's rows disarm
 *     immediately instead of at the reconciler's next backstop sweep
 *   - A broadcast failure does not fail a successful toggle (the publisher
 *     swallows hub errors)
 *   - Maps `InvalidPluginNameError` → BadRequestError (400)
 *   - Maps `PluginDirectoryNotFoundError` → NotFoundError (404)
 *   - Maps `PluginAlreadyInStateException` → ConflictError (409); no broadcast
 *
 * These handlers use real plugin directories with local Git and HTTP fixtures.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { captureLogs } from "../../__tests__/helpers/capture-logs.js";
import { readInstallMeta } from "../../cli/lib/install-from-github.js";
import type { InstalledPluginInfo } from "../../cli/lib/list-installed-plugins.js";
import type { PluginDetails } from "../../cli/lib/plugin-details.js";
import type { PluginSearchMatch } from "../../cli/lib/search-plugins.js";

// Spy on the route logger so tests can assert that a cloud-catalog outage
// is recorded before it is mapped to a client 503. The catalog fetcher and the
// transport adapters swallow the failure otherwise (`RouteError` → wire error,
// no capture), so the log line is the only trace an operator gets — assert it.
const logErrorSpy = mock((..._args: unknown[]) => {});
const logWarnSpy = mock((..._args: unknown[]) => {});

captureLogs((level, args) => {
  if (level === "warn") {
    logWarnSpy(...args);
  }
  if (level === "error") {
    logErrorSpy(...args);
  }
});

import { isPluginDisabled } from "../../plugins/disabled-state.js";
const toggleFixtures: string[] = [];
function installToggleFixture(name: string, disabled: boolean) {
  const dir = makePluginDir(name);
  toggleFixtures.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0" }),
  );
  if (disabled) {
    writeFileSync(join(dir, ".disabled"), "");
  }
}
afterEach(() => {
  for (const dir of toggleFixtures.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { mockHttp } from "../../__tests__/requests-mock.js";
import { invalidatePluginCatalogCache } from "../../cli/lib/plugin-catalog-cache.js";
const catalogRequests = mock(async () => new Response());
beforeEach(() => {
  invalidatePluginCatalogCache();
  catalogRequests.mockReset();
  catalogRequests.mockImplementation(async () =>
    Response.json({ plugins: [] }),
  );
  mockHttp().on("/v1/plugins/", () => catalogRequests());
});
function catalog(matches: readonly PluginSearchMatch[]) {
  const plugins = matches.map(({ source, path: _path, ...entry }) => ({
    ...entry,
    ...source,
  }));
  catalogRequests.mockImplementation(async () => Response.json({ plugins }));
}
import { existsSync } from "node:fs";

import { useFaultableSecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
const credentials = useFaultableSecureKeyMap();
import { useWorkspaceDatabase } from "../../__tests__/helpers/workspace-database.js";
import {
  isPluginDirActivated,
  populateCacheAtBoot,
  resetPluginCacheForTests,
} from "../../plugins/mtime-cache.js";
useWorkspaceDatabase();
function active(name: string) {
  return isPluginDirActivated(join(getWorkspacePluginsDir(), name));
}
// Spy on broadcastMessage so we can assert the sync_changed invalidation the
// enable/disable handlers emit. The handlers publish through the canonical
// `publishPluginsChanged` → `publishSyncInvalidation` path (both left real), so
// the spy receives the actual `{ type: "sync_changed", tags: [...],
// originClientId? }` payload the publisher builds.
const broadcastMessageSpy = mock((_msg: unknown): void => {});

setBroadcastOverrideForTesting(broadcastMessageSpy);

// Make the valid-slug source deterministic: the real `getLocalCategorySlugs`
// reads the bundled YAML (absent in the test sandbox), so we pin it to the
// authoritative Skills taxonomy. This decouples the route's category
// normalization from the filesystem / network.
const SKILLS_CATEGORY_SLUGS = new Set([
  "email",
  "calendar",
  "messaging",
  "browsing",
  "productivity",
  "development",
  "voice",
  "commerce",
  "content",
  "health",
  "system",
  "integrations",
]);

import { getWorkspacePluginsDir } from "../../util/layout.js";
import {
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
} from "./errors.js";
const {
  loadCategoryMapBounded,
  normalizeMarketplaceCategory,
  ROUTES: PLUGINS_ROUTES,
  pluginsListResponseSchema,
  pluginsSearchResponseSchema,
  pluginDetailsResponseSchema,
  pluginInstallResponseSchema,
  pluginUninstallResponseSchema,
  pluginInspectResponseSchema,
  pluginUpgradeResponseSchema,
}: typeof import("./plugins-routes.js") = await import("./plugins-routes.js");
import { setBroadcastOverrideForTesting } from "../assistant-event-hub.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";
import { RouteResponse } from "./types.js";

function findHandler(operationId: string): RouteDefinition["handler"] {
  const route = PLUGINS_ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

const listHandler = findHandler("plugins_list");
const searchHandler = findHandler("plugins_search");
const uninstallHandler = findHandler("plugins_uninstall");
const getHandler = findHandler("plugins_get");
const installHandler = findHandler("plugins_install");
const inspectHandler = findHandler("plugins_inspect");
const upgradeHandler = findHandler("plugins_upgrade");
const diffHandler = findHandler("plugins_diff");
const enableHandler = findHandler("plugins_enable");
const disableHandler = findHandler("plugins_disable");
const iconHandler = findHandler("plugins_icon");

async function invoke(args: RouteHandlerArgs = {}) {
  return pluginsListResponseSchema.parse(await listHandler(args));
}

// The route wire shape mirrors the lib match — including `category`.
async function invokeSearch(args: RouteHandlerArgs = {}) {
  return pluginsSearchResponseSchema.parse(await searchHandler(args));
}

function pluginEntry({
  name,
  packageJson = { name, version: "1.0.0" },
  hasIcon,
}: {
  name: string;
  packageJson?: InstalledPluginInfo["packageJson"];
  hasIcon?: boolean;
}) {
  const dir = makePluginDir(name, hasIcon ? makeIconPng() : undefined);
  toggleFixtures.push(dir);
  if (packageJson) {
    const { icon, ...manifest } = packageJson;
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ ...manifest, ...(icon ? { cadet: { icon } } : {}) }),
    );
  }
}

describe("GET /v1/plugins", () => {
  beforeEach(() => {
    // Default to an empty catalog so every installed plugin's category resolves
    // to `null` (bucketed under "system"). Tests that exercise real categories
    // override this.
    catalog([]);
  });

  test("returns an empty list (with empty counts) when nothing is installed", async () => {
    expect(await invoke()).toEqual({
      plugins: [],
      categoryCounts: {},
      totalCount: 0,
    });
    // Nothing to categorize → the network-bound catalog lookup is skipped.
    expect(catalogRequests).not.toHaveBeenCalled();
  });

  test("projects InstalledPluginInfo → response shape with all fields populated", async () => {
    pluginEntry({
      name: "alpha",

      packageJson: {
        name: "alpha",
        version: "1.2.3",
        description: "Alpha plugin",
      },
    });

    const result = await invoke();
    expect(result.plugins).toHaveLength(1);
    // No catalog entry for `alpha`, so its category is null.
    expect(result.plugins[0]).toEqual({
      id: "alpha",
      name: "alpha",
      // No `.disabled` sentinel → the plugin is enabled.
      enabled: true,
      description: "Alpha plugin",
      version: "1.2.3",
      path: join(getWorkspacePluginsDir(), "alpha"),
      category: null,
      // No bundled `icon.png` on this fixture → hasIcon is false, iconVersion absent.
      hasIcon: false,
    });
    // `issues` is omitted (not just undefined) when the entry is clean.
    expect("issues" in result.plugins[0]!).toBe(false);
  });

  test("surfaces a marketplace category when the catalog declares one", async () => {
    catalog([
      {
        name: "alpha",
        path: "github:acme/alpha@v1",
        category: "productivity",
        source: { kind: "github", repo: "acme/alpha", ref: "v1" },
      },
    ]);
    pluginEntry({
      name: "alpha",
      packageJson: { name: "alpha", version: "1.2.3" },
    });

    const [entry] = (await invoke()).plugins;
    expect(entry?.category).toBe("productivity");
  });

  test("uses directory name for `id` and `name` even when package.json#name is scoped", async () => {
    pluginEntry({
      name: "fancy-plugin",
      packageJson: {
        name: "@vendor/fancy-plugin",
        version: "0.0.1",
        description: undefined,
      },
    });

    const [entry] = (await invoke()).plugins;
    expect(entry?.id).toBe("fancy-plugin");
    expect(entry?.name).toBe("fancy-plugin");
  });

  test("nulls description and version when package.json is missing or partial", async () => {
    pluginEntry({ name: "no-pkg-json", packageJson: null });
    pluginEntry({
      name: "partial",
      packageJson: { name: "partial" }, // no version / description
    });

    const [missing, partial] = (await invoke()).plugins;
    expect(missing).toMatchObject({
      id: "no-pkg-json",
      description: null,
      version: null,
    });
    expect(partial).toMatchObject({
      id: "partial",
      description: null,
      version: null,
    });
  });

  test("surfaces non-fatal issues array when present", async () => {
    pluginEntry({
      name: "broken",
      packageJson: null,
    });

    const [entry] = (await invoke()).plugins;
    expect(entry?.issues).toEqual([expect.stringContaining("package.json")]);
  });

  test("serializes `icon` from cadet.icon, omitting it when absent", async () => {
    pluginEntry({
      name: "with-icon",
      packageJson: { name: "with-icon", version: "1.0.0", icon: "🎨" },
    });
    pluginEntry({
      name: "no-icon",
      packageJson: { name: "no-icon", version: "1.0.0" },
    });

    const byId = new Map((await invoke()).plugins.map((p) => [p.id, p]));
    expect(byId.get("with-icon")?.icon).toBe("🎨");
    // Absent icon is omitted from the wire object, not set to undefined/null.
    expect("icon" in byId.get("no-icon")!).toBe(false);
  });

  test("serializes hasIcon + iconVersion from the validated bundled icon.png", async () => {
    pluginEntry({
      name: "bundled",
      packageJson: { name: "bundled", version: "1.0.0" },
      hasIcon: true,
    });
    pluginEntry({
      name: "plain",
      packageJson: { name: "plain", version: "1.0.0" },
    });

    const byId = new Map((await invoke()).plugins.map((p) => [p.id, p]));
    expect(byId.get("bundled")?.hasIcon).toBe(true);
    expect(byId.get("bundled")?.iconVersion).toMatch(/^[a-f0-9]+$/);
    // No valid icon → hasIcon false and iconVersion omitted (not null).
    expect(byId.get("plain")?.hasIcon).toBe(false);
    expect("iconVersion" in byId.get("plain")!).toBe(false);
  });

  test("reports enabled: false for a plugin with a `.disabled` sentinel, true otherwise", async () => {
    pluginEntry({ name: "on" });
    // Only `off` carries the sentinel; `on` has none.
    installToggleFixture("off", true);

    const byId = new Map(
      (await invoke()).plugins.map((p) => [p.id, p.enabled]),
    );
    expect(byId.get("off")).toBe(false);
    expect(byId.get("on")).toBe(true);
  });

  test("?q= filters case-insensitively on id, name, and description", async () => {
    pluginEntry({
      name: "calendar-sync",
      packageJson: {
        name: "calendar-sync",
        version: "1.0.0",
        description: "Sync events with Google Calendar",
      },
    });
    pluginEntry({
      name: "weather",
      packageJson: {
        name: "weather",
        version: "1.0.0",
        description: "Show local conditions",
      },
    });
    pluginEntry({
      name: "todo",
      packageJson: {
        name: "todo",
        version: "1.0.0",
        description: "Lightweight todo manager",
      },
    });

    // id match
    expect(
      (await invoke({ queryParams: { q: "calendar" } })).plugins.map(
        (p) => p.id,
      ),
    ).toEqual(["calendar-sync"]);

    // description match (case-insensitive)
    expect(
      (await invoke({ queryParams: { q: "GOOGLE" } })).plugins.map((p) => p.id),
    ).toEqual(["calendar-sync"]);

    // matches multiple
    expect(
      (await invoke({ queryParams: { q: "o" } })).plugins
        .map((p) => p.id)
        .sort(),
    ).toEqual(["calendar-sync", "todo", "weather"].sort());

    // no match
    expect((await invoke({ queryParams: { q: "zzz" } })).plugins).toEqual([]);
  });

  test("?q= is trimmed; whitespace-only treated as no filter", async () => {
    pluginEntry({ name: "alpha" });
    pluginEntry({ name: "beta" });

    expect(
      (await invoke({ queryParams: { q: "   " } })).plugins.map((p) => p.id),
    ).toEqual(["alpha", "beta"]);
  });

  test("preserves the order returned by listInstalledPlugins", async () => {
    pluginEntry({ name: "alpha" });
    pluginEntry({ name: "beta" });
    pluginEntry({ name: "zeta" });

    expect((await invoke()).plugins.map((p) => p.id)).toEqual([
      "alpha",
      "beta",
      "zeta",
    ]);
  });

  test('reports categoryCounts + totalCount, bucketing unknown plugins under "system"', async () => {
    catalog([
      {
        name: "calendar-sync",
        path: "github:acme/calendar-sync@v1",
        category: "calendar",
        source: { kind: "github", repo: "acme/calendar-sync", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "calendar-sync" });
    // Not in the catalog → category null → counted under "system".
    pluginEntry({ name: "mystery" });

    const result = await invoke();
    expect(result.totalCount).toBe(2);
    expect(result.categoryCounts).toEqual({ calendar: 1, system: 1 });
    expect(result.plugins.find((p) => p.id === "calendar-sync")?.category).toBe(
      "calendar",
    );
    expect(result.plugins.find((p) => p.id === "mystery")?.category).toBeNull();
  });

  test("?category= filters the list while categoryCounts stays unfiltered", async () => {
    catalog([
      {
        name: "notes",
        path: "github:acme/notes@v1",
        category: "productivity",
        source: { kind: "github", repo: "acme/notes", ref: "v1" },
      },
      {
        name: "inbox",
        path: "github:acme/inbox@v1",
        category: "email",
        source: { kind: "github", repo: "acme/inbox", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "notes" });
    pluginEntry({ name: "inbox" });
    // No catalog entry → "system".
    pluginEntry({ name: "loose" });

    const result = await invoke({ queryParams: { category: "productivity" } });
    // The list is filtered to the productivity bucket...
    expect(result.plugins.map((p) => p.id)).toEqual(["notes"]);
    // ...but the badge counts reflect the unfiltered totals.
    expect(result.categoryCounts).toEqual({
      productivity: 1,
      email: 1,
      system: 1,
    });
    expect(result.totalCount).toBe(3);
  });

  test("degrades to category: null without failing when the catalog fetch throws", async () => {
    catalogRequests.mockImplementation(
      async () => new Response(null, { status: 403 }),
    );
    pluginEntry({ name: "alpha" });
    pluginEntry({ name: "beta" });

    const result = await invoke();
    expect(result.plugins.map((p) => p.category)).toEqual([null, null]);
    expect(result.categoryCounts).toEqual({ system: 2 });
    expect(result.totalCount).toBe(2);
  });

  // The category lookup is bounded so a slow/hanging marketplace fetch (a cold
  // cache stuck on GitHub) can't hold up the installed list — it degrades to an
  // empty map exactly like the rejection path above. `loadCategoryMapBounded`
  // takes an injectable timeout so we can prove the bound without waiting the
  // full 1500ms production budget.
  test("bounds the catalog lookup: a stall past the budget degrades to an empty map", async () => {
    // GIVEN a catalog fetch that resolves only AFTER the (shortened) budget.
    catalogRequests.mockImplementation(async () => {
      await Bun.sleep(80);
      return Response.json({
        plugins: [
          {
            name: "alpha",
            repo: "acme/alpha",
            ref: "v1",
            category: "productivity",
          },
        ],
      });
    });

    // WHEN the bound (10ms) elapses first, the timer wins the race.
    const map = await loadCategoryMapBounded(10);

    // THEN we fall back to an empty map, so every category resolves to null and
    // the installed list returns immediately instead of blocking on GitHub.
    expect(map.size).toBe(0);
  });

  test("returns the catalog category map when the lookup resolves within the budget", async () => {
    catalog([
      {
        name: "alpha",
        path: "github:acme/alpha@v1",
        category: "productivity",
        source: { kind: "github", repo: "acme/alpha", ref: "v1" },
      },
    ]);

    const map = await loadCategoryMapBounded();
    expect(catalogRequests).toHaveBeenCalledTimes(1);
    expect(map.get("alpha")).toBe("productivity");
  });

  test("normalizes a `developer` marketplace category to `development`", async () => {
    // The marketplace ships `developer`, which is NOT a Skills slug; without
    // normalization it would be counted in "All" but have no rail row.
    catalog([
      {
        name: "dev-tools",
        path: "github:acme/dev-tools@v1",
        category: "developer",
        source: { kind: "github", repo: "acme/dev-tools", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "dev-tools" });

    const result = await invoke();
    expect(result.plugins[0]?.category).toBe("development");
    expect(result.categoryCounts).toEqual({ development: 1 });
  });

  test("folds an unknown marketplace category (`memory`) to null → system", async () => {
    catalog([
      {
        name: "simple-memory",
        path: "github:acme/simple-memory@v1",
        category: "memory",
        source: { kind: "github", repo: "acme/simple-memory", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "simple-memory" });

    const result = await invoke();
    expect(result.plugins[0]?.category).toBeNull();
    expect(result.categoryCounts).toEqual({ system: 1 });
  });

  test("?category=development selects a `developer`-origin plugin (post-normalization)", async () => {
    catalog([
      {
        name: "dev-tools",
        path: "github:acme/dev-tools@v1",
        category: "developer",
        source: { kind: "github", repo: "acme/dev-tools", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "dev-tools" });

    const result = await invoke({ queryParams: { category: "development" } });
    expect(result.plugins.map((p) => p.id)).toEqual(["dev-tools"]);
  });

  test("?category=memory selects nothing — there is no such Skills slug", async () => {
    catalog([
      {
        name: "simple-memory",
        path: "github:acme/simple-memory@v1",
        category: "memory",
        source: { kind: "github", repo: "acme/simple-memory", ref: "v1" },
      },
    ]);
    pluginEntry({ name: "simple-memory" });

    const result = await invoke({ queryParams: { category: "memory" } });
    expect(result.plugins).toEqual([]);
    // The plugin is still counted (under "system"), just not reachable as
    // "memory" — counts match visible rows.
    expect(result.categoryCounts).toEqual({ system: 1 });
  });
});

// ---------------------------------------------------------------------------
// normalizeMarketplaceCategory (unit)
// ---------------------------------------------------------------------------

describe("normalizeMarketplaceCategory", () => {
  test("passes a valid Skills slug through unchanged", () => {
    expect(
      normalizeMarketplaceCategory("productivity", SKILLS_CATEGORY_SLUGS),
    ).toBe("productivity");
  });

  test("aliases `developer` → `development`", () => {
    expect(
      normalizeMarketplaceCategory("developer", SKILLS_CATEGORY_SLUGS),
    ).toBe("development");
  });

  test("folds unknown marketplace slugs to null", () => {
    for (const unknown of ["memory", "interface", "marketing", "hobby"]) {
      expect(
        normalizeMarketplaceCategory(unknown, SKILLS_CATEGORY_SLUGS),
      ).toBeNull();
    }
  });

  test("treats null / empty / whitespace as null", () => {
    expect(
      normalizeMarketplaceCategory(null, SKILLS_CATEGORY_SLUGS),
    ).toBeNull();
    expect(
      normalizeMarketplaceCategory(undefined, SKILLS_CATEGORY_SLUGS),
    ).toBeNull();
    expect(normalizeMarketplaceCategory("", SKILLS_CATEGORY_SLUGS)).toBeNull();
    expect(
      normalizeMarketplaceCategory("   ", SKILLS_CATEGORY_SLUGS),
    ).toBeNull();
  });

  test("normalizes case + surrounding whitespace before matching", () => {
    expect(
      normalizeMarketplaceCategory("  Developer  ", SKILLS_CATEGORY_SLUGS),
    ).toBe("development");
    expect(
      normalizeMarketplaceCategory("PRODUCTIVITY", SKILLS_CATEGORY_SLUGS),
    ).toBe("productivity");
  });

  test("an empty valid-slug set folds every category to null", () => {
    expect(normalizeMarketplaceCategory("productivity", new Set())).toBeNull();
    expect(normalizeMarketplaceCategory("developer", new Set())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// GET /v1/plugins/search
// ---------------------------------------------------------------------------

describe("GET /v1/plugins/search", () => {
  beforeEach(() => {
    // Default to a happy-path empty catalog; individual tests override.
    catalog([]);
  });

  test("resolves the catalog at the requested ref and filters by ?q=", async () => {
    catalog([
      {
        name: "simple-memory",
        path: "github:vargasjr-dev/simple-memory@ed09a4c01bf18e4ac8859faee94cb65c7cbd1ca3",
        category: "productivity",
        source: {
          kind: "github",
          repo: "vargasjr-dev/simple-memory",
          ref: "ed09a4c01bf18e4ac8859faee94cb65c7cbd1ca3",
        },
      },
      {
        name: "caveman",
        path: "github:JuliusBrussee/caveman@v1.8.2",
        description: "Ultra-compressed communication mode.",
        category: null,
        source: {
          kind: "github",
          repo: "JuliusBrussee/caveman",
          ref: "v1.8.2",
        },
      },
    ]);

    const result = await invokeSearch({
      queryParams: { q: "^simple", ref: "my-feature-branch" },
    });

    // The cache was consulted once at the requested ref.
    expect(catalogRequests).toHaveBeenCalledTimes(1);
    const ref = result.ref;
    expect(ref).toBe("my-feature-branch");

    // The query is applied in-memory by the real filter: `^simple` matches
    // only `simple-memory`. The source discriminator and the marketplace
    // `category` both flow through to the wire.
    expect(result).toEqual({
      query: "^simple",
      ref: "my-feature-branch",
      matches: [
        {
          name: "simple-memory",
          path: "github:vargasjr-dev/simple-memory@ed09a4c01bf18e4ac8859faee94cb65c7cbd1ca3",
          category: "productivity",
          source: {
            kind: "github",
            repo: "vargasjr-dev/simple-memory",
            ref: "ed09a4c01bf18e4ac8859faee94cb65c7cbd1ca3",
          },
        },
      ],
    });
  });

  test("projects the marketplace `icon` onto the wire match, omitting it when absent", async () => {
    catalog([
      {
        name: "calendar-sync",
        path: "github:acme/calendar-sync@v1",
        icon: "📅",
        category: null,
        source: { kind: "github", repo: "acme/calendar-sync", ref: "v1" },
      },
      {
        name: "plain-plugin",
        path: "github:acme/plain-plugin@v1",
        category: null,
        source: { kind: "github", repo: "acme/plain-plugin", ref: "v1" },
      },
    ]);

    const result = await invokeSearch();
    const byName = new Map(result.matches.map((m) => [m.name, m]));
    expect(byName.get("calendar-sync")?.icon).toBe("📅");
    // Absent icon is omitted from the wire object, not set to null/undefined.
    expect("icon" in byName.get("plain-plugin")!).toBe(false);
  });

  test("preserves MCP integration metadata from the catalog entry", async () => {
    catalog([
      {
        name: "fathom",
        path: `github:acme/fathom@${CAVEMAN_PIN}`,
        description: "Search meeting transcripts.",
        category: null,
        integration: {
          kind: "mcp",
          displayName: "Fathom",
          documentationUrl: "https://example.com/fathom/docs",
          verifiedAt: "2026-09-15",
          verification: "documentation-only",
          setup: {
            mode: "oauth",
            instructions: "Connect your Fathom account.",
          },
          logo: "fathom.png",
        },
        source: {
          kind: "github",
          repo: "acme/fathom",
          ref: CAVEMAN_PIN,
        },
      },
    ]);

    const result = await invokeSearch({ queryParams: { q: "fathom" } });

    expect(result.matches).toEqual([
      {
        name: "fathom",
        path: `github:acme/fathom@${CAVEMAN_PIN}`,
        description: "Search meeting transcripts.",
        category: null,
        integration: {
          kind: "mcp",
          displayName: "Fathom",
          documentationUrl: "https://example.com/fathom/docs",
          verifiedAt: "2026-09-15",
          verification: "documentation-only",
          setup: {
            mode: "oauth",
            instructions: "Connect your Fathom account.",
          },
          logo: "fathom.png",
        },
        source: {
          kind: "github",
          repo: "acme/fathom",
          ref: CAVEMAN_PIN,
        },
      },
    ]);
  });

  test("normalizes match categories to the Skills taxonomy (`developer` → `development`, `hobby` → null)", async () => {
    catalog([
      {
        name: "dev-tools",
        path: "github:acme/dev-tools@v1",
        category: "developer",
        source: { kind: "github", repo: "acme/dev-tools", ref: "v1" },
      },
      {
        name: "snake-game",
        path: "github:acme/snake-game@v1",
        category: "hobby",
        source: { kind: "github", repo: "acme/snake-game", ref: "v1" },
      },
    ]);

    const result = await invokeSearch();
    const byName = new Map(result.matches.map((m) => [m.name, m.category]));
    // `developer` is aliased to the Skills slug; `hobby` has no equivalent and
    // folds to null so "Available" filters against the same taxonomy.
    expect(byName.get("dev-tools")).toBe("development");
    expect(byName.get("snake-game")).toBeNull();
  });

  test("missing ?q= matches all (empty-string query) at the default ref", async () => {
    catalog([
      {
        name: "caveman",
        path: "github:JuliusBrussee/caveman@v1.8.2",
        category: null,
        source: {
          kind: "github",
          repo: "JuliusBrussee/caveman",
          ref: "v1.8.2",
        },
      },
    ]);
    const result = await invokeSearch();
    const ref = result.ref;
    // No ref supplied → route resolves the default ref before caching.
    expect(ref).toBe("main");
    expect(result.query).toBe("");
    expect(result.matches.map((m) => m.name)).toEqual(["caveman"]);
    // An entry that declares no category surfaces as `category: null`.
    expect(result.matches[0]?.category).toBeNull();
  });

  test("whitespace-only ?ref= falls back to the default ref", async () => {
    const result = await invokeSearch({ queryParams: { q: "x", ref: "   " } });
    const ref = result.ref;
    expect(ref).toBe("main");
  });

  test("fetches the platform catalog", async () => {
    await invokeSearch({ queryParams: { q: "memory" } });
    expect(catalogRequests).toHaveBeenCalledTimes(1);
  });

  test("InvalidSearchPatternError → BadRequestError (400), before any catalog load", async () => {
    // GIVEN a malformed regex query and a cold cache
    // WHEN the search runs
    // THEN it's a deterministic 400 AND the catalog is never loaded, so a
    // user typo can't waste a GitHub request (which would otherwise surface
    // as 503 on a rate-limited cold cache).
    await expect(
      invokeSearch({ queryParams: { q: "(" } }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(catalogRequests).not.toHaveBeenCalled();
  });

  test("PluginCatalogUnavailableError → ServiceUnavailableError (503)", async () => {
    logErrorSpy.mockClear();
    catalogRequests.mockImplementation(
      async () => new Response(null, { status: 403 }),
    );

    // A rate-limited upstream (with no cache to fall back on) is transient
    // and retryable — the route surfaces it as 503, not a misleading 500.
    await expect(
      invokeSearch({ queryParams: { q: "memory" } }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);

    // The outage must be logged before it is mapped to a 503 — otherwise the
    // transport adapters return the RouteError with no capture and the incident
    // is invisible. The log carries the true upstream status the 503 collapses.
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
    const [fields, msg] = logErrorSpy.mock.calls[0]!;
    expect(msg).toBe("Platform plugin catalog unavailable");
    expect(fields).toMatchObject({ operation: "search", upstreamStatus: 403 });
  });

  test("invalid catalog JSON surfaces a service outage", async () => {
    catalogRequests.mockImplementation(async () => new Response("bad json"));
    await expect(
      invokeSearch({ queryParams: { q: "memory" } }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  test("re-packs readonly match array into a mutable copy", async () => {
    const frozenMatches: readonly PluginSearchMatch[] = Object.freeze([
      Object.freeze({
        name: "a",
        path: "github:acme/a@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        category: null,
        source: {
          kind: "github",
          repo: "acme/a",
          ref: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        } as const,
      }),
    ]);
    catalog(frozenMatches);

    const result = await invokeSearch({ queryParams: { q: "a" } });
    // The route returns a non-frozen array we can mutate without
    // touching the lib's internal cache. This matters when serializers
    // (or downstream test fixtures) reach in.
    expect(Object.isFrozen(result.matches)).toBe(false);
    expect(() =>
      result.matches.push({
        name: "b",
        path: "x",
        category: null,
        source: {
          kind: "github",
          repo: "acme/b",
          ref: "cccccccccccccccccccccccccccccccccccccccc",
        },
      }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// DELETE /v1/plugins/:name (uninstall)
// ---------------------------------------------------------------------------

async function invokeUninstall(args: RouteHandlerArgs = {}) {
  return pluginUninstallResponseSchema.parse(await uninstallHandler(args));
}

describe("DELETE /v1/plugins/:name", () => {
  afterEach(() => credentials.setAllUnreachable(false));
  beforeEach(() => {
    credentials.setAllUnreachable(false);
    broadcastMessageSpy.mockReset();
  });

  test("forwards pathParams.name to uninstallPlugin and returns its result", async () => {
    installToggleFixture("simple-memory", false);

    const result = await invokeUninstall({
      pathParams: { name: "simple-memory" },
    });

    expect(existsSync(join(getWorkspacePluginsDir(), "simple-memory"))).toBe(
      false,
    );
    expect(result).toEqual({
      name: "simple-memory",
      target: join(getWorkspacePluginsDir(), "simple-memory"),
    });
  });

  test("publishes sync_changed(plugins:list) on a successful uninstall", async () => {
    installToggleFixture("simple-memory", false);

    await invokeUninstall({ pathParams: { name: "simple-memory" } });

    expectPluginsListBroadcast();
  });

  test("returns non-fatal cleanup warnings from the shared uninstall", async () => {
    credentials.setAllUnreachable(true);
    installToggleFixture("simple-memory", false);

    const result = await invokeUninstall({
      pathParams: { name: "simple-memory" },
    });

    expect(result.warnings).toEqual([
      "plugin.uninstall.mcp_oauth_credentials_unchecked",
    ]);
  });

  test("threads x-cadet-client-id into the published event's originClientId", async () => {
    installToggleFixture("simple-memory", false);

    await invokeUninstall({
      pathParams: { name: "simple-memory" },
      headers: { "x-cadet-client-id": "client-abc" },
    });

    const [msg] = broadcastMessageSpy.mock.calls[0]!;
    expect(msg).toMatchObject({
      type: "sync_changed",
      originClientId: "client-abc",
    });
  });

  test("missing pathParams.name passes the empty string through to the lib", async () => {
    // The lib's `sanitizePluginName` is the validator of last resort —
    // the route hands off the raw value without pre-trimming. The lib
    // rejects empty strings, which the handler maps to 400 below.

    await expect(invokeUninstall({})).rejects.toThrow(BadRequestError);
  });

  test("InvalidPluginNameError → BadRequestError (400)", async () => {
    await expect(
      invokeUninstall({ pathParams: { name: "../escape" } }),
    ).rejects.toThrow(BadRequestError);
  });

  test("PluginNotInstalledError → NotFoundError (404), no broadcast", async () => {
    await expect(
      invokeUninstall({ pathParams: { name: "ghost" } }),
    ).rejects.toThrow(NotFoundError);
    // A failed uninstall must not fan out a spurious invalidation.
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });

  test("preserves the plugin and reports an internal error when MCP credentials cannot be checked", async () => {
    installToggleFixture("simple-memory", false);
    const dir = join(getWorkspacePluginsDir(), "simple-memory");
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    credentials.setAllUnreachable(true);
    const result = invokeUninstall({ pathParams: { name: "simple-memory" } });
    await expect(result).rejects.toThrow(InternalError);
    await expect(result).rejects.toThrow("credential storage is unavailable");
    expect(existsSync(dir)).toBe(true);
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });
});

function pluginDetails(overrides: Partial<PluginDetails> = {}): PluginDetails {
  return {
    name: overrides.name ?? "caveman",
    installed: overrides.installed ?? false,
    description: overrides.description ?? null,
    homepage: overrides.homepage ?? null,
    license: overrides.license ?? null,
    version: overrides.version ?? null,
    source: overrides.source ?? {
      kind: "github",
      repo: "JuliusBrussee/caveman",
      ref: "63a91ecadbf4c4719a4602a5abb00883f9966034",
    },
    readme: overrides.readme ?? null,
    ref: overrides.ref ?? "main",
    artifact: overrides.artifact ?? null,
    icon: overrides.icon ?? null,
    hasIcon: overrides.hasIcon ?? false,
    iconVersion: overrides.iconVersion ?? null,
  };
}

async function invokeGet(args: RouteHandlerArgs = {}) {
  return pluginDetailsResponseSchema.parse(await getHandler(args));
}

describe("GET /v1/plugins/:name", () => {
  beforeEach(() => {
    mockHttp().on("api.github.com", () => []);
  });

  test("forwards name + ref to getPluginDetails and returns the detail view", async () => {
    const view = pluginDetails({
      name: "caveman",
      installed: true,
      description: "A loud agent plugin",
      homepage: "https://example.com/caveman",
      license: "MIT",
      version: "1.8.2",
      source: { kind: "github", repo: "example-org/caveman", ref: CAVEMAN_PIN },
      readme: "# Caveman\n\nHello.",
      ref: "main",
    });
    pluginEntry({
      name: "caveman",
      packageJson: {
        name: "caveman",
        version: "1.8.2",
        description: view.description ?? undefined,
      },
    });
    writeFileSync(
      join(getWorkspacePluginsDir(), "caveman", "README.md"),
      view.readme!,
    );
    catalog([
      {
        ...CAVEMAN_CATALOG_MATCH,
        source: {
          kind: "github",
          repo: "example-org/caveman",
          ref: CAVEMAN_PIN,
        },
        homepage: "https://example.com/caveman",
        license: "MIT",
      },
    ]);

    const result = await invokeGet({
      pathParams: { name: "caveman" },
      queryParams: { ref: "main" },
    });

    expect(result).toEqual(view);
  });
  for (const ref of [undefined, "   "]) {
    test("defaults to main for ref " + JSON.stringify(ref), async () => {
      installToggleFixture("caveman", false);
      const result = await invokeGet({
        pathParams: { name: "caveman" },
        queryParams: ref ? { ref } : {},
      });
      expect(result.ref).toBe("main");
    });
  }
  test("InvalidPluginNameError → BadRequestError (400)", async () => {
    await expect(
      invokeGet({ pathParams: { name: "../escape" } }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("PluginDetailsNotFoundError → NotFoundError (404)", async () => {
    await expect(
      invokeGet({ pathParams: { name: "ghost" } }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  test("PluginCatalogUnavailableError → ServiceUnavailableError (503)", async () => {
    // A catalog outage blocking a remote-only detail view is transient — the
    // handler surfaces it as retryable rather than a misleading 404/500.
    catalogRequests.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );

    await expect(
      invokeGet({ pathParams: { name: "caveman" } }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

async function invokeInstall(args: RouteHandlerArgs = {}) {
  return pluginInstallResponseSchema.parse(await installHandler(args));
}

// A gated-catalog match for `caveman` pinned to an immutable full commit SHA —
// the shape the resolver projects onto trusted install coordinates. Mirrors the
// bundled manifest: platform-first live, or the bundled pin when platform
// features are off.
const CAVEMAN_PIN = "63a91ecadbf4c4719a4602a5abb00883f9966034";
const CAVEMAN_CATALOG_MATCH: PluginSearchMatch = {
  name: "caveman",
  path: `github:JuliusBrussee/caveman@${CAVEMAN_PIN}`,
  description: "Ultra-compressed communication mode.",
  category: null,
  source: { kind: "github", repo: "JuliusBrussee/caveman", ref: CAVEMAN_PIN },
};

import { useGitCheckout } from "../../__tests__/helpers/plugin-git.js";
describe("POST /v1/plugins/install", () => {
  const git = useGitCheckout();
  beforeEach(() => {
    toggleFixtures.push(join(getWorkspacePluginsDir(), "caveman"));
    broadcastMessageSpy.mockReset();

    // Default: the gated catalog resolves `caveman` to its bundled full-SHA pin.
    catalog([CAVEMAN_CATALOG_MATCH]);
  });

  test("no-pin install resolves from the gated catalog and installs via trustedSource", async () => {
    // The default (no-pin) path reads the same catalog `search` advertises
    // and installs from a trusted pre-resolved source — no direct
    // `plugins/marketplace.json` fetch (the pin/marketplace path is untouched).

    const result = await invokeInstall({
      body: { name: "caveman", force: true },
    });

    // Resolved through the catalog, not the pin/marketplace path.
    expect(catalogRequests).toHaveBeenCalledTimes(1);
    // installPlugin receives the pre-resolved trusted coordinates (owner/repo
    // split from the catalog `repo`, `rootPath` from its path, the full-SHA
    // pin as `ref`) — no caller-supplied `ref`.
    expect(git.commands()).toContain(
      "remote add origin https://github.com/JuliusBrussee/caveman.git",
    );
    expect(
      readInstallMeta(join(getWorkspacePluginsDir(), "caveman"))?.commit,
    ).toBe(CAVEMAN_PIN);
    expect(result).toEqual({
      ok: true,
      name: "caveman",
      target: join(getWorkspacePluginsDir(), "caveman"),
      fileCount: 3,
      ref: CAVEMAN_PIN,
    });
  });

  test("publishes sync_changed(plugins:list) on a successful install", async () => {
    await invokeInstall({ body: { name: "caveman" } });

    expectPluginsListBroadcast();
  });

  test("threads x-cadet-client-id into the published event's originClientId", async () => {
    await invokeInstall({
      body: { name: "caveman" },
      headers: { "x-cadet-client-id": "client-abc" },
    });

    const [msg] = broadcastMessageSpy.mock.calls[0]!;
    expect(msg).toMatchObject({
      type: "sync_changed",
      originClientId: "client-abc",
    });
  });

  test("ignores a caller-supplied ref and installs from the catalog-resolved source", async () => {
    // Security boundary: installing from an unreviewed ref (a PR branch,
    // fork ref, ...) could load attacker-controlled code, so the HTTP route
    // never honors a body `ref` — the no-pin source comes only from the gated
    // catalog.

    const result = await invokeInstall({
      body: { name: "caveman", ref: "attacker-pr-branch" },
    });

    expect(result.ref).toBe(CAVEMAN_PIN);
    expect(git.commands()).toContain(
      "remote add origin https://github.com/JuliusBrussee/caveman.git",
    );
    expect(
      readInstallMeta(join(getWorkspacePluginsDir(), "caveman"))?.commit,
    ).toBe(CAVEMAN_PIN);
  });

  test("an unknown name (no pin) → NotFoundError (404), no install", async () => {
    // The catalog claims no such plugin, so the resolver returns null.
    catalog([]);

    await expect(
      invokeInstall({ body: { name: "ghost" } }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(git.commands()).toBe("");
  });

  test("a catalog outage on the no-pin path → ServiceUnavailableError (503)", async () => {
    // A rate-limited or unavailable platform catalog (no stale fallback) is
    // transient — the route surfaces it as retryable, not a misleading 500.
    logErrorSpy.mockClear();
    catalogRequests.mockImplementation(
      async () => new Response(null, { status: 403 }),
    );

    await expect(
      invokeInstall({ body: { name: "caveman" } }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(git.commands()).toBe("");

    // The outage is logged (operation "install") before the 503 mapping, so
    // an install-path catalog failure is diagnosable rather than invisible.
    expect(logErrorSpy).toHaveBeenCalledTimes(1);
    const [fields, msg] = logErrorSpy.mock.calls[0]!;
    expect(msg).toBe("Platform plugin catalog unavailable");
    expect(fields).toMatchObject({ operation: "install", upstreamStatus: 403 });
  });

  test("a missing name short-circuits to BadRequestError without calling the lib", async () => {
    await expect(invokeInstall({ body: {} })).rejects.toBeInstanceOf(
      BadRequestError,
    );
    expect(git.commands()).toBe("");
    expect(catalogRequests).not.toHaveBeenCalled();
  });

  test("an invalid name (no pin) → BadRequestError before the catalog lookup", async () => {
    // A malformed install name is validated up front via `sanitizePluginName`,
    // so it's a deterministic 400 — never a 404/503 from resolving the catalog.
    await expect(
      invokeInstall({ body: { name: "../escape" } }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(catalogRequests).not.toHaveBeenCalled();
    expect(git.commands()).toBe("");
  });

  test("PluginAlreadyInstalledError → ConflictError (409)", async () => {
    installToggleFixture("caveman", false);

    await expect(
      invokeInstall({ body: { name: "caveman" } }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("PluginNotFoundError → NotFoundError (404), no broadcast", async () => {
    git.fail("repository not found");

    await expect(
      invokeInstall({ body: { name: "caveman" } }),
    ).rejects.toBeInstanceOf(NotFoundError);
    // A failed install must not fan out a spurious invalidation.
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });

  test("PluginSourceUnavailableError → ServiceUnavailableError (503)", async () => {
    // A rate-limited or temporarily-down GitHub source is retryable: the
    // route surfaces 503 so the client can back off and try again, rather
    // than a misleading 500 that reads as a permanent failure.
    git.fail("network down");

    await expect(
      invokeInstall({ body: { name: "caveman" } }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  test("a pin matching the catalog's current ref installs via trustedSource", async () => {
    // The only reviewed revision is the one the live catalog pins now; a
    // matching pin installs the same trusted coordinates as the no-pin path.

    const result = await invokeInstall({
      body: { name: "caveman", pin: CAVEMAN_PIN },
    });

    expect(git.commands()).toContain(
      "remote add origin https://github.com/JuliusBrussee/caveman.git",
    );
    expect(
      readInstallMeta(join(getWorkspacePluginsDir(), "caveman"))?.commit,
    ).toBe(CAVEMAN_PIN);
    expect(result.ref).toBe(CAVEMAN_PIN);
  });

  test("a pin that is not the catalog's current ref is refused as BadRequest", async () => {
    await expect(
      invokeInstall({ body: { name: "caveman", pin: "b".repeat(40) } }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(git.commands()).toBe("");
  });

  test("a pin for an unknown plugin is refused as BadRequest", async () => {
    await expect(
      invokeInstall({ body: { name: "ghost", pin: "b".repeat(40) } }),
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(git.commands()).toBe("");
  });
});

function installedLevelUp() {
  installToggleFixture("level-up", false);
  const dir = join(getWorkspacePluginsDir(), "level-up");
  writeFileSync(
    join(dir, "install-meta.json"),
    JSON.stringify({
      origin: "cadet",
      name: "level-up",
      source: {
        kind: "github",
        owner: "acme",
        repo: "level-up",
        ref: "a".repeat(40),
      },
      commit: "a".repeat(40),
      installedAt: "2026-06-10T12:00:00.000Z",
    }),
  );
  return dir;
}
async function invokeInspect(args: RouteHandlerArgs = {}) {
  return pluginInspectResponseSchema.parse(await inspectHandler(args));
}

describe("GET /v1/plugins/:name/inspect", () => {
  test("reports the installed and available commits", async () => {
    installedLevelUp();
    catalog([
      {
        name: "level-up",
        category: null,
        path: "github:acme/level-up@" + CAVEMAN_PIN,
        source: { kind: "github", repo: "acme/level-up", ref: CAVEMAN_PIN },
      },
    ]);
    const result = await invokeInspect({ pathParams: { name: "level-up" } });
    expect(result).toMatchObject({
      name: "level-up",
      status: "update-available",
      local: { commit: "a".repeat(40) },
      remote: { commit: CAVEMAN_PIN },
    });
  });
  test("the inspect wire schema carries the schedules surface", async () => {
    // GIVEN an inspection whose surfaces declare a schedule
    const dir = join(installedLevelUp(), "schedules", "digest");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ expression: "0 9 * * *" }),
    );
    writeFileSync(join(dir, "index.md"), "Digest");
    const result = await inspectHandler({ pathParams: { name: "level-up" } });

    // WHEN the handler result is parsed through the route's response schema
    // (zod strips undeclared keys, so an omission would drop the field)
    const route = PLUGINS_ROUTES.find(
      (r) => r.operationId === "plugins_inspect",
    )!;
    expect(route.responseBody).toBe(pluginInspectResponseSchema);
    const parsed = pluginInspectResponseSchema.parse(result);

    // THEN the declared schedules survive the wire contract
    expect(parsed.surfaces?.schedules).toEqual([
      { name: "digest", cadence: "0 9 * * *", mode: "execute" },
    ]);
  });

  test("a captured marketplace error is returned as 200 with remote-unavailable, not thrown", async () => {
    // GIVEN the catalog was unreachable but a local copy exists, so the lib
    // returns a status rather than throwing
    installedLevelUp();
    catalogRequests.mockImplementation(async () => {
      throw new Error("ENOTFOUND");
    });

    // WHEN the handler runs
    const result = await invokeInspect({ pathParams: { name: "level-up" } });

    // THEN it resolves (does not throw) and surfaces the captured error
    expect(result.status).toBe("remote-unavailable");
    expect(result.remoteError).toContain("ENOTFOUND");
  });

  test("InvalidPluginNameError → BadRequestError (400)", async () => {
    await expect(
      invokeInspect({ pathParams: { name: "../escape" } }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });

  test("PluginInspectNotFoundError → NotFoundError (404)", async () => {
    await expect(
      invokeInspect({ pathParams: { name: "ghost" } }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
const previousCommit = "a".repeat(40);
function pin(commit: string) {
  invalidatePluginCatalogCache();
  catalog([
    {
      ...CAVEMAN_CATALOG_MATCH,
      source: { ...CAVEMAN_CATALOG_MATCH.source, ref: commit },
    },
  ]);
}
const caveman = { name: "caveman" };
async function installPrevious() {
  pin(previousCommit);
  const { target } = await invokeInstall({ body: caveman });
  toggleFixtures.push(target);
  pin(CAVEMAN_PIN);
  broadcastMessageSpy.mockReset();
  return target;
}
async function invokeUpgrade(args: RouteHandlerArgs = {}) {
  return pluginUpgradeResponseSchema.parse(
    await upgradeHandler({ pathParams: caveman, ...args }),
  );
}
describe("POST /v1/plugins/:name/upgrade", () => {
  const git = useGitCheckout();
  beforeEach(() => broadcastMessageSpy.mockReset());
  test("upgrades to the catalog pin and broadcasts the origin", async () => {
    const target = await installPrevious();
    const result = await invokeUpgrade({
      headers: { "x-cadet-client-id": "client-abc" },
    });
    expect(result).toMatchObject({
      name: "caveman",
      target,
      fromCommit: previousCommit,
      toCommit: CAVEMAN_PIN,
      outcome: "upgraded",
      dryRun: false,
      strategy: "overwrite",
    });
    expect(readInstallMeta(target)?.commit).toBe(CAVEMAN_PIN);
    expectPluginsListBroadcast();
    expect(broadcastMessageSpy.mock.calls[0]?.[0]).toMatchObject({
      originClientId: "client-abc",
    });
  });
  test("a dry run reports changes without modifying the install", async () => {
    const target = await installPrevious();
    const result = await invokeUpgrade({
      body: { dryRun: true, strategy: "ours", marketplaceOnly: true },
    });
    expect(result).toMatchObject({
      dryRun: true,
      strategy: "ours",
      outcome: "would-upgrade",
      toCommit: CAVEMAN_PIN,
    });
    expect(readInstallMeta(target)?.commit).toBe(previousCommit);
    expectPluginsListBroadcast();
  });
  test("returns real text and binary conflicts for assistant merges", async () => {
    const dir = await installPrevious();
    writeFileSync(join(dir, "notes.txt"), "manual edit\n");
    writeFileSync(join(dir, "icon.bin"), Buffer.from([0, 1, 2]));
    const result = await invokeUpgrade({ body: { strategy: "assistant" } });
    expect(result.strategy).toBe("assistant");
    expect(result.conflicts).toEqual(["notes.txt"]);
    expect(result.binaryConflicts).toEqual(["icon.bin"]);
  });
  test("a concurrent upgrade only blocks writes to the same plugin", async () => {
    await installPrevious();
    const [first, second, other, preview] = await Promise.allSettled([
      invokeUpgrade(),
      invokeUpgrade(),
      invokeUpgrade({ pathParams: { name: "ghost" } }),
      invokeUpgrade({ body: { dryRun: true } }),
    ]);
    expect([first, second]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "fulfilled" }),
        { status: "rejected", reason: expect.any(ConflictError) },
      ]),
    );
    expect(other).toMatchObject({
      status: "rejected",
      reason: expect.any(NotFoundError),
    });
    expect(preview).toMatchObject({
      status: "fulfilled",
      value: { dryRun: true },
    });
  });
  test("requires a baseline to merge", async () => {
    installToggleFixture("caveman", false);
    pin(CAVEMAN_PIN);
    await expect(
      invokeUpgrade({ body: { strategy: "assistant" } }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
  test("rejects a direct install when marketplaceOnly is set", async () => {
    installedLevelUp();
    await expect(
      invokeUpgrade({
        pathParams: { name: "level-up" },
        body: { marketplaceOnly: true },
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
  test("requires provenance or a marketplace entry", async () => {
    installToggleFixture("caveman", false);
    await expect(invokeUpgrade()).rejects.toBeInstanceOf(ConflictError);
  });
  for (const [failure, error] of [
    ["repository not found", NotFoundError],
    ["network down", ServiceUnavailableError],
  ] as const) {
    test("maps an upgrade source failure: " + failure, async () => {
      await installPrevious();
      git.fail(failure);
      await expect(invokeUpgrade()).rejects.toBeInstanceOf(error);
      expect(broadcastMessageSpy).not.toHaveBeenCalled();
    });
  }
});
describe("POST /v1/plugins/:name/diff", () => {
  const git = useGitCheckout();
  const diff = () => diffHandler({ pathParams: caveman });
  test("reconstructs the installed commit and returns the local diff", async () => {
    const target = await installPrevious();
    writeFileSync(join(target, "notes.txt"), "local changes\n");
    expect(await diff()).toMatchObject({
      name: "caveman",
      target,
      commit: previousCommit,
      clean: false,
      files: [
        {
          path: "notes.txt",
          status: "modified",
          binary: false,
          reconstructed: true,
          diff: expect.stringContaining("+local changes"),
        },
      ],
    });
  });
  test("a missing baseline is a conflict", async () => {
    installToggleFixture("caveman", false);
    await expect(diff()).rejects.toBeInstanceOf(ConflictError);
  });
  for (const [failure, error] of [
    ["repository not found", NotFoundError],
    ["network down", ServiceUnavailableError],
  ] as const) {
    test("maps a baseline source failure: " + failure, async () => {
      await installPrevious();
      git.fail(failure);
      await expect(diff()).rejects.toBeInstanceOf(error);
    });
  }
});
for (const [operation, handler] of [
  ["upgrade", upgradeHandler],
  ["diff", diffHandler],
] as const) {
  test(operation + " rejects invalid names", async () => {
    await expect(
      handler({ pathParams: { name: "../escape" } }),
    ).rejects.toBeInstanceOf(BadRequestError);
  });
  test(operation + " requires an installed plugin", async () => {
    broadcastMessageSpy.mockReset();
    await expect(
      handler({ pathParams: { name: "ghost" } }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });
}
async function invokeEnable(
  args: RouteHandlerArgs = {},
): Promise<{ ok: boolean }> {
  return z.looseObject({ ok: z.boolean() }).parse(await enableHandler(args));
}

async function invokeDisable(
  args: RouteHandlerArgs = {},
): Promise<{ ok: boolean }> {
  return z.looseObject({ ok: z.boolean() }).parse(await disableHandler(args));
}

/** Assert the spy received exactly one sync_changed carrying `plugins:list`. */
function expectPluginsListBroadcast(): void {
  expect(broadcastMessageSpy.mock.calls).toHaveLength(1);
  const [msg] = broadcastMessageSpy.mock.calls[0]!;
  expect(msg).toMatchObject({ type: "sync_changed" });
  expect(
    z.looseObject({ tags: z.array(z.string()) }).parse(msg).tags,
  ).toContain("plugins:list");
}

describe("POST /v1/plugins/:name/enable", () => {
  beforeEach(() => {
    broadcastMessageSpy.mockReset();
    resetPluginCacheForTests();
  });

  test("awaits the source reconcile so a boot-disabled plugin activates before the route returns", async () => {
    installToggleFixture("simple-memory", true);

    await invokeEnable({ pathParams: { name: "simple-memory" } });

    expect(active("simple-memory")).toBe(true);
  });

  test("a failed toggle does not run the source reconcile", async () => {
    await expect(
      invokeEnable({ pathParams: { name: "ghost" } }),
    ).rejects.toThrow(NotFoundError);
    expect(active("ghost")).toBe(false);
  });

  test("enables the plugin and broadcasts sync_changed(plugins:list)", async () => {
    installToggleFixture("simple-memory", true);

    const result = await invokeEnable({
      pathParams: { name: "simple-memory" },
    });

    expect(result).toEqual({ ok: true });
    expect(isPluginDisabled("simple-memory")).toBe(false);
    expectPluginsListBroadcast();
  });

  test("threads x-cadet-client-id into the published event's originClientId", async () => {
    installToggleFixture("simple-memory", true);

    await invokeEnable({
      pathParams: { name: "simple-memory" },
      headers: { "x-cadet-client-id": "client-abc" },
    });

    // The initiating client's id flows through the canonical publisher so it
    // can self-echo-suppress its own invalidation.
    const [msg] = broadcastMessageSpy.mock.calls[0]!;
    expect(msg).toMatchObject({
      type: "sync_changed",
      originClientId: "client-abc",
    });
  });

  test("a broadcast failure does not fail a successful toggle", async () => {
    installToggleFixture("simple-memory", true);
    // The sentinel was already flipped; a hub throw AFTER that must not surface
    // as a 500 — the canonical publisher swallows broadcast errors.
    broadcastMessageSpy.mockImplementation(() => {
      throw new Error("hub unavailable");
    });

    const result = await invokeEnable({
      pathParams: { name: "simple-memory" },
    });
    expect(result).toEqual({ ok: true });
  });

  test("PluginAlreadyInStateException → ConflictError (409), no broadcast", async () => {
    installToggleFixture("simple-memory", false);
    await populateCacheAtBoot();
    expect(active("simple-memory")).toBe(true);

    await expect(
      invokeEnable({ pathParams: { name: "simple-memory" } }),
    ).rejects.toThrow(ConflictError);
    // A no-op toggle must not fan out a spurious invalidation.
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });

  test("PluginDirectoryNotFoundError → NotFoundError (404)", async () => {
    await expect(
      invokeEnable({ pathParams: { name: "ghost" } }),
    ).rejects.toThrow(NotFoundError);
  });

  test("InvalidPluginNameError → BadRequestError (400)", async () => {
    await expect(
      invokeEnable({ pathParams: { name: "../escape" } }),
    ).rejects.toThrow(BadRequestError);
  });
});

describe("POST /v1/plugins/:name/disable", () => {
  beforeEach(() => {
    broadcastMessageSpy.mockReset();
    resetPluginCacheForTests();
  });

  test("awaits the source reconcile so shutdown runs before the route returns", async () => {
    installToggleFixture("simple-memory", false);

    await invokeDisable({ pathParams: { name: "simple-memory" } });

    expect(active("simple-memory")).toBe(false);
  });

  test("a failed toggle does not run the source reconcile", async () => {
    await expect(
      invokeDisable({ pathParams: { name: "ghost" } }),
    ).rejects.toThrow(NotFoundError);
    expect(active("ghost")).toBe(false);
  });

  test("disables the plugin and broadcasts sync_changed(plugins:list)", async () => {
    installToggleFixture("simple-memory", false);

    const result = await invokeDisable({
      pathParams: { name: "simple-memory" },
    });

    expect(result).toEqual({ ok: true });
    expect(isPluginDisabled("simple-memory")).toBe(true);
    // Enable and disable emit the SAME invalidation — the tag names the
    // resource, not the new value.
    expectPluginsListBroadcast();
  });

  test("threads x-cadet-client-id into the published event's originClientId", async () => {
    installToggleFixture("simple-memory", false);

    await invokeDisable({
      pathParams: { name: "simple-memory" },
      headers: { "x-cadet-client-id": "client-xyz" },
    });

    const [msg] = broadcastMessageSpy.mock.calls[0]!;
    expect(msg).toMatchObject({
      type: "sync_changed",
      originClientId: "client-xyz",
    });
  });

  test("PluginAlreadyInStateException → ConflictError (409), no broadcast", async () => {
    installToggleFixture("simple-memory", true);

    await expect(
      invokeDisable({ pathParams: { name: "simple-memory" } }),
    ).rejects.toThrow(ConflictError);
    expect(broadcastMessageSpy).not.toHaveBeenCalled();
  });

  test("PluginDirectoryNotFoundError → NotFoundError (404)", async () => {
    await expect(
      invokeDisable({ pathParams: { name: "ghost" } }),
    ).rejects.toThrow(NotFoundError);
  });

  test("InvalidPluginNameError → BadRequestError (400)", async () => {
    await expect(
      invokeDisable({ pathParams: { name: "../escape" } }),
    ).rejects.toThrow(BadRequestError);
  });
});

// ---------------------------------------------------------------------------
// GET /v1/plugins/:name/icon
// ---------------------------------------------------------------------------

const ICON_PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Minimal valid PNG: signature + IHDR width/height, within the 128×128 cap. */
function makeIconPng(width = 64, height = 64): Buffer {
  const buf = Buffer.alloc(24);
  ICON_PNG_SIGNATURE.copy(buf, 0);
  buf.writeUInt32BE(13, 8); // IHDR chunk length
  buf.write("IHDR", 12, "ascii"); // IHDR chunk type
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

/**
 * Create `<workspacePlugins>/<name>/`, optionally writing `icon.png` into it.
 * Returns the plugin directory so the caller can clean it up. Uses the real
 * `getWorkspacePluginsDir()` (rooted at the per-test temp workspace), so the
 * route's real `readValidatedPluginIcon` + `readFileSync` path is exercised.
 */
function makePluginDir(name: string, icon?: Buffer): string {
  const dir = join(getWorkspacePluginsDir(), name);
  mkdirSync(dir, { recursive: true });
  if (icon) {
    writeFileSync(join(dir, "icon.png"), icon);
  }
  return dir;
}

describe("GET /v1/plugins/:name/icon", () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves the validated icon.png as image/png with caching headers", () => {
    const bytes = makeIconPng(64, 64);
    created.push(makePluginDir("with-icon", bytes));

    const result = iconHandler({
      pathParams: { name: "with-icon" },
    });
    assert(result instanceof RouteResponse);

    // Exact bytes flow through unmodified as an image/png body.
    expect(result).toBeInstanceOf(RouteResponse);
    expect(
      Buffer.from(z.instanceof(Uint8Array).parse(result.body)).equals(bytes),
    ).toBe(true);
    expect(result.headers["Content-Type"]).toBe("image/png");
    expect(result.headers["Content-Length"]).toBe(String(bytes.length));
    // Private immutable cache + nosniff: an authenticated per-workspace
    // resource, content-addressed by the ETag; no shared cache may reuse it.
    expect(result.headers["Cache-Control"]).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(result.headers["X-Content-Type-Options"]).toBe("nosniff");
    // ETag is the quoted content-hash iconVersion (16 hex chars).
    expect(result.headers.ETag).toMatch(/^"[0-9a-f]{16}"$/);
  });

  test("404 (NotFoundError) when the installed plugin ships no valid icon", () => {
    // Directory exists but carries no icon.png → validator returns hasIcon:false.
    created.push(makePluginDir("no-icon"));

    expect(() => iconHandler({ pathParams: { name: "no-icon" } })).toThrow(
      NotFoundError,
    );
  });

  test("400 (BadRequestError) on a traversal / malformed name", () => {
    // The name guard rejects `../escape` before it can become a filesystem
    // path, so no icon is ever read for an out-of-tree name.
    expect(() => iconHandler({ pathParams: { name: "../escape" } })).toThrow(
      BadRequestError,
    );
  });
});
