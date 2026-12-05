/**
 * Materializes the workspace-level `@mycadet/plugin-api` shim so that
 * user plugins under `<workspaceDir>/plugins/<name>/` can resolve a
 * standard bare import:
 *
 *     import { ... } from "@mycadet/plugin-api";
 *
 * Bun's Node-style resolution walks up from the plugin directory and
 * finds `<workspaceDir>/node_modules/@mycadet/plugin-api/` — a tiny
 * shim package whose `index.js` statically re-exports the live plugin-api
 * source from {@link pluginApiFallbackEntry}, so process-portable
 * surfaces (config, CES-backed credentials, STT) work in-process and in
 * plugin-spawned subprocesses alike.
 *
 * This avoids duplicating the plugin-api package per plugin: the shim and
 * the assistant's own subpath imports (`../plugin-api/types.js` and
 * friends) resolve the same on-disk modules, so a plugin and the host
 * always share one plugin-api instance.
 *
 * Idempotent: safe to call repeatedly. The shim's contents are
 * deterministic for a given source layout, and star re-exports pick up
 * fresh plugin-api exports with no regeneration.
 *
 * Called from {@link loadUserPlugins} at the top of its body so the
 * ordering constraint (shim exists before any plugin's
 * `import "@mycadet/plugin-api"` is parsed) is enforced by code, not
 * by a docstring in `lifecycle.ts`.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import assistantPkg from "../../package.json" with { type: "json" };
import { getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("plugin-api-shim");

const PACKAGE_NAME = "@mycadet/plugin-api";

/**
 * Where the shim imports the plugin-api implementation from: the live
 * source tree, resolved relative to this module's own location at
 * shim-generation time (/app/assistant in the Docker and hosted images, a
 * checkout path in local dev — every supported layout ships the source).
 * Baked into the generated shim as an absolute file:// URL — no env var
 * involved, so sanitized subprocess environments cannot strip it.
 */
export function pluginApiFallbackEntry(): string {
  return new URL("../plugin-api/index.ts", import.meta.url).href;
}

/**
 * Build the body of the workspace shim's `index.js`. Exported so the
 * smoke test can assert against the same generator the daemon uses.
 *
 * The generated module is a plain static re-export of the live plugin-api
 * source. Every supported layout ships the assistant source, so the file://
 * specifier resolves in-process (sharing the assistant's module instances —
 * a plugin's `@mycadet/plugin-api` import and the assistant's own subpath
 * imports land on the same modules) and in plugin-spawned subprocesses
 * alike. Star re-exports also mean fresh plugin-api exports reach plugins
 * with no shim regeneration.
 */
export function buildShimSource(
  fallbackEntry: string = pluginApiFallbackEntry(),
): string {
  return `export * from ${JSON.stringify(fallbackEntry)};\n`;
}

export async function ensurePluginApiShim(opts?: {
  /** Override the workspace root. Defaults to `getWorkspaceDir()`. */
  workspaceDir?: string;
}): Promise<void> {
  const workspaceDir = opts?.workspaceDir ?? getWorkspaceDir();
  const shimDir = join(workspaceDir, "node_modules", PACKAGE_NAME);

  await mkdir(shimDir, { recursive: true });

  const indexJs = buildShimSource();
  const packageJson = `${JSON.stringify(
    {
      name: PACKAGE_NAME,
      version: assistantPkg.version,
      type: "module",
      main: "./index.js",
    },
    null,
    2,
  )}\n`;

  await writeFile(join(shimDir, "index.js"), indexJs);
  await writeFile(join(shimDir, "package.json"), packageJson);

  log.info(
    {
      shimDir,
      version: assistantPkg.version,
    },
    "plugin-api shim materialized",
  );
}
