import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getHooksFor } from "../hooks/registry.js";
import type { HookFunction } from "../plugin-api/types.js";
import {
  getAllToolDefinitions,
  getPluginToolDefinitions,
  registerPluginTools,
} from "../tools/registry.js";
import { RiskLevel } from "../tools/tool-types.js";
import type { Tool, ToolContext, ToolExecutionResult } from "../tools/types.js";
import {
  clearInjectorRegistry,
  getRegisteredInjectors,
  registerPluginInjectors,
} from "./injector-registry.js";
import { resetPluginCacheForTests } from "./mtime-cache.js";
import {
  closeRegistration,
  getRegisteredPlugins,
  registerPlugin,
  resetPluginRegistryForTests,
  unregisterPlugin,
} from "./registry.js";
import { type Injector, type Plugin, PluginExecutionError } from "./types.js";
/**
 * Tests for the plugin registry (PR 13).
 *
 * Covers successful registration, required-field and duplicate-name
 * validation, capability-version negotiation error messaging, and
 * registration order.
 */

/** Build a minimal, valid plugin with the given name and optional extras. */
function buildPlugin(
  name: string,
  extras: Partial<Omit<Plugin, "manifest">> = {},
): Plugin {
  return {
    manifest: {
      name,
      version: "0.0.1",
    },
    ...extras,
  };
}

describe("plugin registry", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
  });

  test("registers a minimal plugin successfully", () => {
    const plugin = buildPlugin("alpha");
    registerPlugin(plugin);

    const registered = getRegisteredPlugins();
    expect(registered).toHaveLength(1);
    expect(registered[0]?.manifest.name).toBe("alpha");
  });

  test("throws on duplicate-name registration", () => {
    registerPlugin(buildPlugin("alpha"));
    expect(() => registerPlugin(buildPlugin("alpha"))).toThrow(
      PluginExecutionError,
    );
    expect(() => registerPlugin(buildPlugin("alpha"))).toThrow(
      "already registered",
    );
  });

  test("rejects a late `registerPlugin` call after `closeRegistration`", () => {
    // Models the user-plugin hang: `loadUserPlugins()` timed out awaiting the
    // plugin's dynamic import, called `closeRegistration()`, and returned.
    // The plugin's module evaluation later completes and still tries to
    // register. The latch must reject it so the registry doesn't gain an
    // entry after `bootstrapPlugins()` has walked it.
    closeRegistration();

    expect(() => registerPlugin(buildPlugin("late-arrival"))).toThrow(
      PluginExecutionError,
    );
    expect(() => registerPlugin(buildPlugin("late-arrival"))).toThrow(
      "registration is closed",
    );
    expect(getRegisteredPlugins().map((p) => p.manifest.name)).not.toContain(
      "late-arrival",
    );
  });

  test("`resetPluginRegistryForTests` re-opens the registration window", () => {
    closeRegistration();
    resetPluginRegistryForTests();
    // Without the reset reopening the latch, this registration would throw.
    expect(() => registerPlugin(buildPlugin("after-reset"))).not.toThrow();
    expect(getRegisteredPlugins().map((p) => p.manifest.name)).toContain(
      "after-reset",
    );
  });

  test("throws when manifest is missing", () => {
    expect(() => registerPlugin({})).toThrow(PluginExecutionError);
  });

  test("throws when manifest.name is missing", () => {
    const bad = {
      manifest: {
        version: "0.0.1",
      },
    };
    expect(() => registerPlugin(bad)).toThrow(/manifest\.name is required/);
  });

  test("throws on non-kebab-case plugin names (path-traversal guard)", () => {
    // Plugin names flow into filesystem paths (`plugins-data/<name>/`), so the
    // registry must reject anything that could escape the storage directory
    // or otherwise deviate from the kebab-case contract.
    const cases = [
      "../evil",
      "../../etc",
      "evil/with/slashes",
      "has space",
      "Has-Uppercase",
      "-leading-hyphen",
      "trailing-hyphen-",
      "double--hyphen",
      ".",
      "",
    ];
    for (const name of cases) {
      const plugin = buildPlugin(name || "x");
      // Override the name post-build so the empty-string case exercises the
      // same code path as the others (buildPlugin uses the literal value).
      plugin.manifest.name = name;
      expect(() => registerPlugin(plugin)).toThrow(PluginExecutionError);
    }
  });

  test("accepts valid kebab-case plugin names", () => {
    for (const name of ["a", "abc", "a-b", "a1-b2", "foo-bar-baz"]) {
      resetPluginRegistryForTests();
      expect(() => registerPlugin(buildPlugin(name))).not.toThrow();
    }
  });

  test("throws when manifest.version is missing", () => {
    const bad = {
      manifest: {
        name: "missing-version",
      },
    };
    expect(() => registerPlugin(bad)).toThrow(/manifest\.version is required/);
  });

  test("getRegisteredPlugins reflects registration order", () => {
    registerPlugin(buildPlugin("one"));
    registerPlugin(buildPlugin("two"));
    registerPlugin(buildPlugin("three"));
    expect(getRegisteredPlugins().map((p) => p.manifest.name)).toEqual([
      "one",
      "two",
      "three",
    ]);
  });
});

describe("per-surface disabled-state filtering", () => {
  const TEST_WORKSPACE_DIR = join(
    tmpdir(),
    `cadet-plugin-disabled-state-test-${process.pid}-${Date.now()}`,
  );

  const previousWorkspace = process.env.CADET_WORKSPACE_DIR;
  beforeEach(() => {
    process.env.CADET_WORKSPACE_DIR = TEST_WORKSPACE_DIR;
  });
  afterEach(() => {
    if (previousWorkspace === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = previousWorkspace;
    }
  });

  async function createSentinel(name: string): Promise<void> {
    const dir = join(TEST_WORKSPACE_DIR, "plugins", name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".disabled"), "");
  }

  async function removeSentinel(name: string): Promise<void> {
    const dir = join(TEST_WORKSPACE_DIR, "plugins", name);
    await rm(dir, { recursive: true, force: true });
  }

  function buildHookPlugin(
    name: string,
    hooks: Record<string, HookFunction> = {},
  ): Plugin {
    return {
      manifest: { name, version: "1.0.0" },
      hooks,
    };
  }

  function makeFakeTool(name: string): Tool {
    return {
      name,
      description: `Fake ${name}`,
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      input_schema: { type: "object", properties: {}, required: [] },
      category: "plugin",
      async execute(
        _input: Record<string, unknown>,
        _context: ToolContext,
      ): Promise<ToolExecutionResult> {
        return { content: "ok", isError: false };
      },
    };
  }

  beforeEach(() => {
    resetPluginRegistryForTests();
    resetPluginCacheForTests();
    clearInjectorRegistry();
  });

  afterEach(async () => {
    // Clean up any sentinel files created during the test.
    const pluginsDir = join(TEST_WORKSPACE_DIR, "plugins");
    if (existsSync(pluginsDir)) {
      await rm(pluginsDir, { recursive: true, force: true });
    }
  });

  test("getHooksFor filters out hooks from a disabled plugin", async () => {
    const plugin = buildHookPlugin("default-test-hook", {
      "user-prompt-submit": () => Promise.resolve(),
    });
    registerPlugin(plugin);

    // Before disabling: hook is included.
    const hooksBefore = await getHooksFor("user-prompt-submit");
    expect(hooksBefore).toHaveLength(1);

    // Disable via sentinel.
    await createSentinel("default-test-hook");

    // After disabling: hook is filtered out at read time.
    const hooksAfter = await getHooksFor("user-prompt-submit");
    expect(hooksAfter).toHaveLength(0);

    // Clean up.
    await removeSentinel("default-test-hook");
  });

  test("getHooksFor re-includes hooks when a disabled plugin is re-enabled", async () => {
    const plugin = buildHookPlugin("default-test-reenable", {
      "user-prompt-submit": () => Promise.resolve(),
    });
    registerPlugin(plugin);

    // Disable.
    await createSentinel("default-test-reenable");
    let hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(0);

    // Re-enable by removing the sentinel.
    await removeSentinel("default-test-reenable");
    hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(1);
  });

  test("getPluginToolDefinitions filters out tools from a disabled plugin", async () => {
    const plugin: Plugin = {
      manifest: { name: "default-test-tools", version: "1.0.0" },
      tools: [makeFakeTool("test_tool")],
    };
    registerPlugin(plugin);
    registerPluginTools("default-test-tools", plugin.tools!);

    // Before disabling: tool is visible.
    let defs = getPluginToolDefinitions();
    expect(defs.some((d) => d.name === "test_tool")).toBe(true);

    // Disable via sentinel.
    await createSentinel("default-test-tools");

    // After disabling: tool is filtered out.
    defs = getPluginToolDefinitions();
    expect(defs.some((d) => d.name === "test_tool")).toBe(false);

    // Re-enable.
    await removeSentinel("default-test-tools");
    defs = getPluginToolDefinitions();
    expect(defs.some((d) => d.name === "test_tool")).toBe(true);
  });

  test("getAllToolDefinitions excludes tools from a disabled plugin", async () => {
    // getAllToolDefinitions is the base tool snapshot the conversation tool
    // resolver captures at creation. A plugin disabled BEFORE a new
    // conversation starts must not leak its tools here — otherwise the
    // resolver's core/plugin split (which reads the filtered
    // getPluginToolDefinitions) misclassifies them as core and keeps them on
    // the wire to the LLM, executable despite being hidden from the catalog.
    const plugin: Plugin = {
      manifest: { name: "default-test-base-snapshot", version: "1.0.0" },
      tools: [makeFakeTool("base_snapshot_tool")],
    };
    registerPlugin(plugin);
    registerPluginTools("default-test-base-snapshot", plugin.tools!);

    // Before disabling: tool is part of the base snapshot.
    let defs = getAllToolDefinitions();
    expect(defs.some((d) => d.name === "base_snapshot_tool")).toBe(true);

    // Disable via sentinel.
    await createSentinel("default-test-base-snapshot");

    // After disabling: tool drops from the base snapshot at read time.
    defs = getAllToolDefinitions();
    expect(defs.some((d) => d.name === "base_snapshot_tool")).toBe(false);

    // Re-enable.
    await removeSentinel("default-test-base-snapshot");
    defs = getAllToolDefinitions();
    expect(defs.some((d) => d.name === "base_snapshot_tool")).toBe(true);
  });

  test("getRegisteredInjectors filters out injectors from a disabled plugin", async () => {
    const injector: Injector = {
      name: "test_injector",
      order: 5,
      produce: () => Promise.resolve(null),
    };
    registerPluginInjectors("default-test-injectors", [injector]);

    // Before disabling: injector is in the chain.
    expect(
      getRegisteredInjectors().some((i) => i.name === "test_injector"),
    ).toBe(true);

    // Disable via sentinel — filtered at read time, no restart needed.
    await createSentinel("default-test-injectors");
    expect(
      getRegisteredInjectors().some((i) => i.name === "test_injector"),
    ).toBe(false);

    // Re-enable.
    await removeSentinel("default-test-injectors");
    expect(
      getRegisteredInjectors().some((i) => i.name === "test_injector"),
    ).toBe(true);
  });

  test("disabling one plugin does not affect others", async () => {
    const pluginA = buildHookPlugin("default-test-alpha", {
      "user-prompt-submit": () => Promise.resolve(),
    });
    const pluginB = buildHookPlugin("default-test-beta", {
      "user-prompt-submit": () => Promise.resolve(),
    });
    registerPlugin(pluginA);
    registerPlugin(pluginB);

    // Both visible.
    let hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(2);

    // Disable only alpha.
    await createSentinel("default-test-alpha");
    hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(1);

    // Re-enable alpha.
    await removeSentinel("default-test-alpha");
    hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(2);
  });

  test("unregisterPlugin removes hooks from the hook registry", async () => {
    const plugin = buildHookPlugin("default-test-unreg", {
      "user-prompt-submit": () => Promise.resolve(),
    });
    registerPlugin(plugin);

    let hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(1);

    unregisterPlugin("default-test-unreg");

    hooks = await getHooksFor("user-prompt-submit");
    expect(hooks).toHaveLength(0);
  });
});
