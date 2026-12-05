import { getObjectProperty } from "../util/object.js";
export interface BundledCliModules {
  configEnv: Pick<
    typeof import("../config/env.js"),
    "getApexDomain" | "getAssistantDomain"
  >;
  providerSecretCatalog: Pick<
    typeof import("../providers/provider-secret-catalog.js"),
    "API_KEY_PROVIDERS"
  >;
  pluginCatalogCache: Pick<
    typeof import("./lib/plugin-catalog-cache.js"),
    "getPluginCatalog"
  >;
  pluginDiff: Pick<
    typeof import("./lib/diff-plugin.js"),
    "diffPlugin" | "PluginDiffUnavailableError"
  >;
  pluginInspect: Pick<
    typeof import("./lib/inspect-plugin.js"),
    "inspectPlugin" | "PluginInspectNotFoundError"
  >;
  pluginInstallGitHub: Pick<
    typeof import("./lib/install-from-github.js"),
    | "installPlugin"
    | "resolveTreeRefPath"
    | "sanitizePluginName"
    | "PluginInstallDeclinedError"
    | "PluginAlreadyInstalledError"
    | "PluginNotFoundError"
    | "InvalidPluginNameError"
  >;
  pluginInstallPlatform: Pick<
    typeof import("./lib/install-from-cloud.js"),
    "installPluginViaPlatform"
  >;
  pluginInstalled: Pick<
    typeof import("./lib/list-installed-plugins.js"),
    "listAllPlugins" | "listInstalledPlugins"
  >;
  pluginSearch: Pick<
    typeof import("./lib/search-plugins.js"),
    | "assertValidSearchPattern"
    | "filterPluginCatalog"
    | "InvalidSearchPatternError"
    | "PluginCatalogUnavailableError"
  >;
  pluginSurfaces: Pick<
    typeof import("./lib/plugin-surfaces.js"),
    "detectPluginSurfaces" | "findPluginSetupSkill" | "formatPluginSetupHint"
  >;
  pluginUninstall: Pick<
    typeof import("./lib/uninstall-plugin.js"),
    "uninstallPlugin" | "PluginNotInstalledError"
  >;
  pluginUpgrade: Pick<
    typeof import("./lib/upgrade-plugin.js"),
    "upgradePlugin" | "PluginNotUpgradableError" | "PluginMergeBaselineError"
  >;
}

let bundledCliModules: BundledCliModules | undefined;

export function setBundledCliModules(modules: BundledCliModules): void {
  bundledCliModules = modules;
}

export function resolveBundledCliModule<K extends keyof BundledCliModules>(
  name: K,
  fallback: () => BundledCliModules[K],
): BundledCliModules[K] {
  return bundledCliModules?.[name] ?? fallback();
}

export async function importBundledCliModule<K extends keyof BundledCliModules>(
  name: K,
  fallback: () => Promise<BundledCliModules[K]>,
): Promise<BundledCliModules[K]> {
  return bundledCliModules?.[name] ?? fallback();
}

export function readCliDomains(
  module: unknown,
): BundledCliModules["configEnv"] {
  function readDomain(key: "getApexDomain" | "getAssistantDomain"): string {
    const getter = getObjectProperty(module, key);
    if (typeof getter !== "function") {
      throw new Error(`Missing CLI config export: ${key}`);
    }
    const result: unknown = getter();
    if (typeof result !== "string") {
      throw new Error(`Invalid CLI domain from ${key}`);
    }
    return result;
  }
  return {
    getApexDomain: () => readDomain("getApexDomain"),
    getAssistantDomain: () => readDomain("getAssistantDomain"),
  };
}

export function readCliProviderCatalog(
  module: unknown,
): BundledCliModules["providerSecretCatalog"] {
  const providers = getObjectProperty(module, "API_KEY_PROVIDERS");
  if (
    !Array.isArray(providers) ||
    !providers.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new Error("Invalid API key provider list");
  }
  return { API_KEY_PROVIDERS: providers };
}
