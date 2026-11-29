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
  pluginCatalogCache: typeof import("./lib/plugin-catalog-cache.js");
  pluginDiff: typeof import("./lib/diff-plugin.js");
  pluginInspect: typeof import("./lib/inspect-plugin.js");
  pluginInstallGitHub: typeof import("./lib/install-from-github.js");
  pluginInstallPlatform: typeof import("./lib/install-from-cloud.js");
  pluginInstalled: typeof import("./lib/list-installed-plugins.js");
  pluginSearch: typeof import("./lib/search-plugins.js");
  pluginSurfaces: typeof import("./lib/plugin-surfaces.js");
  pluginUninstall: typeof import("./lib/uninstall-plugin.js");
  pluginUpgrade: typeof import("./lib/upgrade-plugin.js");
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
