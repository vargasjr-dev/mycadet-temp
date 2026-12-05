/**
 * Smoke tests for the workspace-level `@mycadet/plugin-api` shim.
 *
 *   - shim files are materialized at `<workspaceDir>/node_modules/@mycadet/plugin-api/`
 *   - the shim's index.js statically re-exports the live plugin-api source
 *   - the shim is idempotent across re-runs
 *   - a fake plugin in `<workspaceDir>/plugins/<name>/` can resolve the
 *     bare `@mycadet/plugin-api` specifier via Node-style walk-up,
 *     proving the end-to-end import path works for real user plugins
 *
 * The shim is a star re-export, so fresh plugin-api exports reach plugins
 * with no regeneration — the test below covers the generator
 * (`buildShimSource`) directly so we don't need to update assertions
 * every time an export is added.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

import {
  buildShimSource,
  ensurePluginApiShim,
  pluginApiFallbackEntry,
} from "./plugins/ensure-plugin-api-shim.js";

const SHIM_REL_PATH = "node_modules/@mycadet/plugin-api";

describe("buildShimSource", () => {
  test("emits a static star re-export of the baked source entry", () => {
    const source = buildShimSource("file:///somewhere/plugin-api/index.ts");
    expect(source).toBe(
      `export * from "file:///somewhere/plugin-api/index.ts";\n`,
    );
  });

  test("bakes the entry resolved from this source tree by default", () => {
    const source = buildShimSource();
    expect(source).toContain(pluginApiFallbackEntry());
    // The default entry points at the real file next to this repo's source.
    expect(existsSync(fileURLToPath(pluginApiFallbackEntry()))).toBe(true);
  });
});

describe("ensurePluginApiShim", () => {
  test("creates a resolvable @mycadet/plugin-api package under workspaceDir", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "plugin-api-shim-"));
    await ensurePluginApiShim({ workspaceDir });

    const shimDir = join(workspaceDir, SHIM_REL_PATH);
    const indexJs = await readFile(join(shimDir, "index.js"), "utf8");
    expect(indexJs).toBe(buildShimSource());

    const pkg = JSON.parse(
      await readFile(join(shimDir, "package.json"), "utf8"),
    );
    expect(pkg.name).toBe("@mycadet/plugin-api");
    expect(pkg.type).toBe("module");
    expect(pkg.main).toBe("./index.js");
    expect(typeof pkg.version).toBe("string");
  });

  test("is idempotent — re-running yields the same shim contents", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "plugin-api-shim-"));
    await ensurePluginApiShim({ workspaceDir });
    const first = await readFile(
      join(workspaceDir, SHIM_REL_PATH, "index.js"),
      "utf8",
    );

    await ensurePluginApiShim({ workspaceDir });
    const second = await readFile(
      join(workspaceDir, SHIM_REL_PATH, "index.js"),
      "utf8",
    );
    expect(second).toBe(first);
  });

  test("a bare subprocess imports the plugin-api source directly", async () => {
    // The shim has no host-process dependency: the entry baked at
    // generation time (resolved from this source tree via import.meta.url
    // — no env var involved, so a sanitized subprocess env cannot break
    // it) is the only resolution path. Prove a runtime export is live in
    // a fresh process.
    const workspaceDir = await mkdtemp(join(tmpdir(), "plugin-api-shim-"));
    await ensurePluginApiShim({ workspaceDir });

    const pluginDir = join(workspaceDir, "plugins", "fake-plugin");
    await mkdir(pluginDir, { recursive: true });
    const probe = join(pluginDir, "probe.js");
    await writeFile(
      probe,
      `import * as api from "@mycadet/plugin-api";\n` +
        `console.log(JSON.stringify({\n` +
        `  hasOpen: typeof api.openTranscriptionSession === "function",\n` +
        `}));\n`,
    );

    // Explicit env spread: under bun test, a child's default env reflects the
    // process-start environ, not later process.env mutations. Without this
    // the child misses the preload's CADET_WORKSPACE_DIR and resolves the
    // real ~/.cadet/workspace (refused by the live-workspace guard).
    const result = spawnSync(process.execPath, ["run", probe], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env },
    });
    expect(result.status).toBe(0);
    const lastLine = result.stdout.trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(lastLine)).toEqual({ hasOpen: true });
  });

  test("a fake user plugin can resolve @mycadet/plugin-api via Node-style walk-up", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "plugin-api-shim-"));
    await ensurePluginApiShim({ workspaceDir });

    const pluginDir = join(workspaceDir, "plugins", "fake-plugin");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "probe.js"),
      `import * as api from "@mycadet/plugin-api";\nexport { api };\n`,
    );

    // Resolution walks up: plugins/fake-plugin → plugins → workspaceDir
    // → workspaceDir/node_modules/@mycadet/plugin-api → shim → live
    // plugin-api source. If any link in that chain is broken, this
    // import throws.
    const mod: { api: Record<string, unknown> } = await import(
      join(pluginDir, "probe.js")
    );
    expect(mod.api).toBeDefined();
  });
});
