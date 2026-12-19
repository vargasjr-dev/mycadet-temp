import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  getDefaultPluginRouteRoots,
  getDefaultPluginRoutesDir,
} from "../../plugins/defaults/main.js";
import {
  isRouteTestPath,
  listPluginRouteRoots,
  resolveHandlerFile,
  resolveRouteLocation,
} from "./user-route-resolution.js";

/** The default plugin's source directory name. */
const DEFAULT_PLUGIN_DIR = "cloud-hosted";
/** Its route namespace = `default-<dir>` by convention. */
const DEFAULT_PLUGIN = `default-${DEFAULT_PLUGIN_DIR}`;

describe("default plugin route source resolution", () => {
  test("getDefaultPluginRoutesDir returns the source routes dir for a default plugin's manifest name", () => {
    const dir = getDefaultPluginRoutesDir(DEFAULT_PLUGIN);
    expect(dir).not.toBeNull();
    expect(
      dir!.endsWith(join("plugins", "defaults", DEFAULT_PLUGIN_DIR, "routes")),
    ).toBe(true);
    expect(existsSync(dir!)).toBe(true);
  });

  test("getDefaultPluginRoutesDir returns null for the bare directory name, unknown names, and path traversal", () => {
    // The bare dir name is no longer a route namespace — only `default-<dir>`.
    expect(getDefaultPluginRoutesDir(DEFAULT_PLUGIN_DIR)).toBeNull();
    expect(getDefaultPluginRoutesDir("definitely-not-a-plugin")).toBeNull();
    expect(getDefaultPluginRoutesDir("../util")).toBeNull();
    expect(getDefaultPluginRoutesDir("..")).toBeNull();
    // The containment guard still rejects a traversal hidden behind the prefix.
    expect(getDefaultPluginRoutesDir("default-../util")).toBeNull();
  });

  test("getDefaultPluginRouteRoots includes the cloud-hosted plugin under its manifest name", () => {
    const roots = getDefaultPluginRouteRoots();
    const entry = roots.find((r) => r.pluginName === DEFAULT_PLUGIN);
    expect(entry).toBeDefined();
    expect(existsSync(entry!.routesDir)).toBe(true);
  });

  test("resolveRouteLocation maps the namespace to the source tree and finds the handler", () => {
    const location = resolveRouteLocation(`plugins/${DEFAULT_PLUGIN}/reengage`);
    expect(location).not.toBeNull();
    expect(location!.routesDir).toBe(
      getDefaultPluginRoutesDir(DEFAULT_PLUGIN)!,
    );
    expect(location!.subPath).toBe("reengage");

    const handlerFile = resolveHandlerFile(location!.routesDir, "reengage");
    expect(handlerFile).not.toBeNull();
    expect(handlerFile!.endsWith(join("reengage.ts"))).toBe(true);
  });

  test("listPluginRouteRoots includes default plugins under their manifest name", () => {
    const roots = listPluginRouteRoots();
    expect(roots.some((r) => r.pluginName === DEFAULT_PLUGIN)).toBe(true);
  });

  test("does not advertise memory (its ROUTES modules live in src/, not routes/)", () => {
    // memory's shared-table `RouteDefinition` modules are internal (registered
    // into the /v1 table), not userland `/x/plugins/default-memory/*` handlers,
    // so the source-tree fallback must not surface them.
    expect(getDefaultPluginRoutesDir("default-memory")).not.toBeNull();
    expect(existsSync(getDefaultPluginRoutesDir("default-memory")!)).toBe(
      false,
    );
    expect(
      getDefaultPluginRouteRoots().some(
        (r) => r.pluginName === "default-memory",
      ),
    ).toBe(false);
    expect(
      listPluginRouteRoots().some((r) => r.pluginName === "default-memory"),
    ).toBe(false);
  });
});

describe("default plugin route files", () => {
  test("co-located tests and test helpers never resolve as handlers", () => {
    for (const { routesDir } of getDefaultPluginRouteRoots()) {
      for (const path of readdirSync(routesDir, {
        recursive: true,
        encoding: "utf8",
      })) {
        if (!/\.(ts|js)$/.test(path)) {
          continue;
        }
        if (
          !path.split(sep).includes("__tests__") &&
          !/\.test\.(ts|js)$/.test(path)
        ) {
          continue;
        }
        expect(isRouteTestPath(path)).toBe(true);
        expect(
          resolveHandlerFile(routesDir, path.replace(/\.(ts|js)$/, "")),
        ).toBeNull();
      }
    }
  });
});
