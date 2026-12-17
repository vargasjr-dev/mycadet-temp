/**
 * The plugin source reconcile drives MCP reload.
 *
 * Without this, installing a plugin leaves its `mcp.json` servers
 * unconnected and its tools unregistered until an explicit MCP reload, a
 * config edit, or a restart — and, worse in the other direction, an
 * uninstalled or disabled plugin's connected client and registered tools
 * stay callable. The reconcile is the seam every install / uninstall /
 * upgrade / enable / disable already funnels through.
 *
 * The guard is equally load-bearing: a reconcile also fires for plugin
 * edits that touch no `mcp.json`, and reloading on those would tear down
 * every healthy workspace connection to rebuild it for nothing.
 */

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { McpServerConfigSchema } from "../config/schemas/mcp.js";
import * as effectiveConfig from "../mcp/effective-config.js";
import { getMcpServerManager } from "../mcp/manager.js";
import { reconcilePluginMcpServers } from "./mcp-reload-service.js";

describe("reconcilePluginMcpServers", () => {
  afterEach(() => {
    mock.restore();
  });
  function setupManager(changed: boolean) {
    const manager = getMcpServerManager();
    spyOn(
      effectiveConfig,
      "pluginMcpServersChangedSinceLastBuild",
    ).mockReturnValue(changed);
    const config = McpServerConfigSchema.parse({
      transport: { type: "streamable-http", url: "https://mcp.example/x" },
    });
    spyOn(effectiveConfig, "buildEffectiveMcpConfig").mockReturnValue({
      servers: {
        unabyss: {
          ...config,
          source: "plugin",
          pluginName: "example",
          serverKey: "unabyss",
        },
      },
    });
    const managerStop = spyOn(manager, "stop").mockResolvedValue(undefined);
    const managerStart = spyOn(manager, "start").mockResolvedValue({
      servers: [],
      configuredServerCount: 1,
      connectedServerCount: 0,
      errorServerCount: 1,
      needsAuthServerCount: 0,
      discoveredToolCount: 0,
      keptToolCount: 0,
      droppedToolCount: 0,
      truncatedServerIds: [],
    });
    return { managerStart, managerStop };
  }
  test("reloads when the plugin-declared set changed", async () => {
    const { managerStop, managerStart } = setupManager(true);

    await reconcilePluginMcpServers();

    expect(managerStop).toHaveBeenCalledTimes(1);
    expect(managerStart).toHaveBeenCalledTimes(1);
  });

  test("does nothing when no plugin changed the set", async () => {
    const { managerStop, managerStart } = setupManager(false);

    await reconcilePluginMcpServers();

    expect(managerStop).not.toHaveBeenCalled();
    expect(managerStart).not.toHaveBeenCalled();
  });
});
