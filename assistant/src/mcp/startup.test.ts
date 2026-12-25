/**
 * MCP tools reach a process's tool registry only by connecting to each server
 * and listing what it offers. `initializeTools()` does not do that: it loads
 * core built-ins and workspace tools from disk. So every process that hosts
 * agent turns has to run this step for itself or its `mcp__*` calls fail as
 * "Unknown tool" while `assistant tools list`, which reads the daemon's
 * registry over IPC, reports the same tool as registered.
 *
 * These cover the shared step itself: that it registers what a server reports,
 * that a server it cannot reach leaves the process running anyway, and that a
 * restart rebuilds the set rather than adding to it. The guard that the
 * schedule worker actually calls it lives in
 * `src/schedule/__tests__/worker-mcp-tools.test.ts`, next to the worker.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { serveMcpTools } from "../__tests__/helpers/mcp-requests.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setWorkspaceMcp } from "../__tests__/helpers/set-workspace-mcp.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import { getMcpServerManager, stopMcpServerManager } from "./manager.js";
useMemorySecureKeys();
const { restartConfiguredMcpServers, startConfiguredMcpServers } =
  await import("./startup.js");
const { __resetRegistryForTesting, getTool } =
  await import("../tools/registry.js");

/** The `mcp` config block shape a workspace config carries for one server. */
function workspaceConfigWith(serverId: string) {
  return {
    servers: {
      [serverId]: {
        transport: {
          type: "streamable-http" as const,
          url: "https://example.invalid/mcp",
        },
        enabled: true,
        defaultRiskLevel: "low" as const,
        maxTools: 20,
      },
    },
    globalMaxTools: 50,
  };
}

afterEach(async () => {
  await stopMcpServerManager();
  setWorkspaceMcp({});
  __resetRegistryForTesting();
});

describe("startConfiguredMcpServers", () => {
  test("registers the tools a server reports, namespaced by server id", async () => {
    serveMcpTools("example.invalid/mcp", "search_email");

    setWorkspaceMcp(workspaceConfigWith("fastmail").servers);
    await startConfiguredMcpServers();

    expect(getTool("mcp__fastmail__search_email")).toBeDefined();
  });

  test("registers cleanup for later reloads even when no servers are configured", async () => {
    const stop = await startConfiguredMcpServers();
    expect(mockHttp().calls()).toHaveLength(0);
    await stop();
    expect(stop).toBe(stopMcpServerManager);
  });

  test("a server that cannot be started leaves the process running", async () => {
    mockHttp().on(
      "example.invalid/mcp",
      () => new Response(null, { status: 503 }),
    );

    setWorkspaceMcp(workspaceConfigWith("fastmail").servers);
    await startConfiguredMcpServers();

    expect(mockHttp().calls().length).toBeGreaterThan(0);
    expect(getTool("mcp__fastmail__search_email")).toBeUndefined();
  });
});

describe("restartConfiguredMcpServers", () => {
  test("drops tools the reconnected set no longer reports", async () => {
    serveMcpTools("example.invalid/mcp", "search_email");
    setWorkspaceMcp(workspaceConfigWith("fastmail").servers);
    await startConfiguredMcpServers();
    expect(getTool("mcp__fastmail__search_email")).toBeDefined();

    // The config on disk now declares no MCP servers, which is what a
    // removed or disabled one looks like on the next connect.
    setWorkspaceMcp({});
    await restartConfiguredMcpServers();

    expect(
      getTool("mcp__fastmail__search_email"),
      "A server the config dropped has to stop being callable here. Leaving " +
        "its tools registered is what lets a background schedule keep " +
        "reaching a server the daemon has already disconnected.",
    ).toBeUndefined();
  });

  test("reconnects from the config on disk rather than the previous set", async () => {
    serveMcpTools("example.invalid/mcp", "search_email");
    setWorkspaceMcp(workspaceConfigWith("fastmail").servers);
    await startConfiguredMcpServers();
    expect(getMcpServerManager().getServerState("fastmail", "workspace")).toBe(
      "connected",
    );

    // The config on disk changed under the process: the server is gone.
    setWorkspaceMcp({});
    await restartConfiguredMcpServers();

    expect(
      getMcpServerManager().getServerState("fastmail", "workspace"),
    ).not.toBe("connected");
  });
});
