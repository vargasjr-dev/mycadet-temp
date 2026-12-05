import { setBundledCliModules } from "./cli/bundled-modules.js";
import {
  PluginDiffUnavailableError,
  diffPlugin,
} from "./cli/lib/diff-plugin.js";
import {
  PluginInspectNotFoundError,
  inspectPlugin,
} from "./cli/lib/inspect-plugin.js";
import { installPluginViaPlatform } from "./cli/lib/install-from-cloud.js";
import {
  InvalidPluginNameError,
  PluginAlreadyInstalledError,
  PluginInstallDeclinedError,
  PluginNotFoundError,
  installPlugin,
  resolveTreeRefPath,
  sanitizePluginName,
} from "./cli/lib/install-from-github.js";
import {
  listAllPlugins,
  listInstalledPlugins,
} from "./cli/lib/list-installed-plugins.js";
import { getPluginCatalog } from "./cli/lib/plugin-catalog-cache.js";
import {
  detectPluginSurfaces,
  findPluginSetupSkill,
  formatPluginSetupHint,
} from "./cli/lib/plugin-surfaces.js";
import {
  InvalidSearchPatternError,
  PluginCatalogUnavailableError,
  assertValidSearchPattern,
  filterPluginCatalog,
} from "./cli/lib/search-plugins.js";
import {
  PluginNotInstalledError,
  uninstallPlugin,
} from "./cli/lib/uninstall-plugin.js";
import {
  PluginMergeBaselineError,
  PluginNotUpgradableError,
  upgradePlugin,
} from "./cli/lib/upgrade-plugin.js";
import { getApexDomain, getAssistantDomain } from "./config/env.js";
import { API_KEY_PROVIDERS } from "./providers/provider-secret-catalog.js";

setBundledCliModules({
  configEnv: { getApexDomain, getAssistantDomain },
  providerSecretCatalog: { API_KEY_PROVIDERS },
  pluginCatalogCache: { getPluginCatalog },
  pluginDiff: { diffPlugin, PluginDiffUnavailableError },
  pluginInspect: { inspectPlugin, PluginInspectNotFoundError },
  pluginInstallGitHub: {
    InvalidPluginNameError,
    PluginAlreadyInstalledError,
    PluginInstallDeclinedError,
    PluginNotFoundError,
    installPlugin,
    resolveTreeRefPath,
    sanitizePluginName,
  },
  pluginInstallPlatform: { installPluginViaPlatform },
  pluginInstalled: { listAllPlugins, listInstalledPlugins },
  pluginSearch: {
    InvalidSearchPatternError,
    PluginCatalogUnavailableError,
    assertValidSearchPattern,
    filterPluginCatalog,
  },
  pluginSurfaces: {
    detectPluginSurfaces,
    findPluginSetupSkill,
    formatPluginSetupHint,
  },
  pluginUninstall: { PluginNotInstalledError, uninstallPlugin },
  pluginUpgrade: {
    PluginMergeBaselineError,
    PluginNotUpgradableError,
    upgradePlugin,
  },
});
