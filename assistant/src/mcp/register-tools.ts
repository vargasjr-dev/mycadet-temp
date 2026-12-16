/**
 * Put the tools of connected MCP servers into this process's tool registry.
 */

import { createMcpToolsFromServer } from "../tools/mcp/mcp-tool-factory.js";
import { registerMcpTools, unregisterAllMcpTools } from "../tools/registry.js";
import type { McpServerManager, McpServerToolInfo } from "./manager.js";

/**
 * Replace every registered MCP tool with the ones given, and return the names
 * accepted per server. All servers at once, because the global cap is shared:
 * one server gaining tools can cost another some of its own.
 */
export function replaceMcpTools(
  manager: Pick<McpServerManager, "callTool">,
  servers: McpServerToolInfo[],
): Array<{ serverId: string; toolNames: string[] }> {
  unregisterAllMcpTools();
  return servers.map(({ serverId, serverConfig, tools }) => ({
    serverId,
    toolNames: registerMcpTools(
      serverId,
      createMcpToolsFromServer(tools, serverId, serverConfig, manager),
    ).map((tool) => tool.name),
  }));
}
