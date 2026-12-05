/**
 * Connect the configured MCP servers and register their tools.
 *
 * MCP tools are not loaded from disk the way core and workspace tools are:
 * something has to connect to each server, list its tools, and register the
 * results into this process's registry. That registry is per-process, so every
 * process that hosts agent turns has to run it for itself: the daemon at boot
 * and the schedule worker at startup alike. A process that skips this step has
 * the tools missing entirely rather than filtered out, and every `mcp__*` call
 * made in it fails as "Unknown tool".
 *
 * One home for the step so the processes that run it cannot drift, and so a
 * further process that starts hosting turns has one call to make.
 */

import { type StopTask } from "@mycadet/shared/lifecycle";

import { invalidateConfigCache } from "../config/loader.js";
import { createMcpToolsFromServer } from "../tools/mcp/mcp-tool-factory.js";
import { registerMcpTools, unregisterAllMcpTools } from "../tools/registry.js";
import { getLogger } from "../util/logger.js";
import { buildEffectiveMcpConfig } from "./effective-config.js";
import { getMcpServerManager, stopMcpServerManager } from "./manager.js";
import {
  EMPTY_MCP_STARTUP_SNAPSHOT,
  type McpStartupSnapshot,
} from "./tool-caps.js";
import { loadWorkspaceMcpConfig } from "./workspace-mcp-config.js";

const log = getLogger("mcp-startup");

let lastStartSnapshot: McpStartupSnapshot = EMPTY_MCP_STARTUP_SNAPSHOT;

/**
 * The startup task: connect the configured MCP servers and register their
 * tools. Shared with the schedule worker, which hosts agent turns in its own
 * process and so needs its own connections. A failure of the whole step leaves
 * the process running without MCP tools (startup work must not be held
 * hostage to a third-party server being up). The stop disconnects every
 * client.
 */
export async function startConfiguredMcpServers(): Promise<StopTask> {
  let snapshot: McpStartupSnapshot = EMPTY_MCP_STARTUP_SNAPSHOT;
  try {
    const mcpConfig = buildEffectiveMcpConfig(loadWorkspaceMcpConfig());
    const configuredServerCount = Object.keys(mcpConfig.servers).length;
    if (configuredServerCount === 0) {
      return () => {};
    }

    const manager = getMcpServerManager();
    const started = await manager.start(mcpConfig);
    let registered = 0;
    for (const { serverId, serverConfig, tools } of started.servers) {
      const mcpTools = createMcpToolsFromServer(
        tools,
        serverId,
        serverConfig,
        manager,
      );
      registered += registerMcpTools(serverId, mcpTools).length;
    }
    snapshot = {
      configuredServerCount: started.configuredServerCount,
      connectedServerCount: started.connectedServerCount,
      discoveredToolCount: started.discoveredToolCount,
      registeredToolCount: registered,
      droppedToolCount: started.droppedToolCount,
      truncatedServerIds: started.truncatedServerIds,
      errorServerCount: started.errorServerCount,
      needsAuthServerCount: started.needsAuthServerCount,
    };
    log.info(snapshot, "MCP tools registered");
  } catch (err) {
    log.error(
      { err, ...snapshot },
      "MCP server initialization failed, continuing without MCP tools",
    );
  }
  lastStartSnapshot = snapshot;
  return () => getMcpServerManager().stop();
}

/**
 * Drop this process's MCP connections and tools and build them again from the
 * config on disk.
 *
 * The server set is owned by the config, not by any one process, so a process
 * that holds connections has to be told when it moves. The daemon learns from
 * its own config watcher and reload route; a process without those (the
 * schedule worker) calls this when the daemon signals that a reload happened,
 * which is what keeps a disabled or removed server from staying callable there
 * long after it stopped being callable in the daemon.
 *
 * Never throws, for the same reason {@link startConfiguredMcpServers} does not.
 * The window between the teardown and the reconnect has no MCP tools
 * registered, so an `mcp__*` call landing inside it fails as an unknown tool.
 *
 * @returns A count snapshot of the tools registered after the reconnect.
 */
export async function restartConfiguredMcpServers(): Promise<McpStartupSnapshot> {
  try {
    await stopMcpServerManager();
  } catch (err) {
    log.warn({ err }, "MCP server teardown failed, reconnecting anyway");
  }
  unregisterAllMcpTools();
  invalidateConfigCache();
  await startConfiguredMcpServers();
  return lastStartSnapshot;
}
