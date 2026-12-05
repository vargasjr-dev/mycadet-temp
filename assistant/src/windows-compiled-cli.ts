/* eslint-disable no-restricted-syntax -- the bundled-CLI registry hands whole module namespaces to setBundledCliModules; named imports can't express that */
import { setBundledCliModules } from "./cli/bundled-modules.js";
import * as pluginDiff from "./cli/lib/diff-plugin.js";
import * as pluginInspect from "./cli/lib/inspect-plugin.js";
import * as pluginInstallPlatform from "./cli/lib/install-from-cloud.js";
import * as pluginInstallGitHub from "./cli/lib/install-from-github.js";
import * as pluginInstalled from "./cli/lib/list-installed-plugins.js";
import * as pluginCatalogCache from "./cli/lib/plugin-catalog-cache.js";
import * as pluginSurfaces from "./cli/lib/plugin-surfaces.js";
import * as pluginSearch from "./cli/lib/search-plugins.js";
import * as pluginUninstall from "./cli/lib/uninstall-plugin.js";
import * as pluginUpgrade from "./cli/lib/upgrade-plugin.js";
import * as configEnv from "./config/env.js";
import * as providerSecretCatalog from "./providers/provider-secret-catalog.js";

setBundledCliModules({
  configEnv,
  providerSecretCatalog,
  pluginCatalogCache,
  pluginDiff,
  pluginInspect,
  pluginInstallGitHub,
  pluginInstallPlatform,
  pluginInstalled,
  pluginSearch,
  pluginSurfaces,
  pluginUninstall,
  pluginUpgrade,
});
