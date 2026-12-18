import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import type { AssistantEvent } from "../api/index.js";
import type { ResolvedMcpConfig } from "../config/schemas/mcp.js";
import { SYNC_TAGS } from "../daemon/message-types/sync.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import * as secureKeysModule from "../security/secure-keys.js";
import { McpClient } from "./client.js";
import { McpServerManager } from "./manager.js";
import * as headers from "./mcp-header-store.js";

useMemorySecureKeys({
  "mcp-plugin/v1/YWJjZGFiY2RhYmNk/YWJjZGFiY2RhYmNk/stored-oauth-token/tokens":
    "stored-oauth-token",
});

afterEach(() => {
  mock.restore();
  setBroadcastOverrideForTesting();
});

beforeEach(() => {
  setConfig("tools", {});
});

const config = {
  servers: {
    example: {
      source: "workspace" as const,
      transport: {
        type: "streamable-http" as const,
        url: "https://example.com/mcp",
      },
    },
  },
};

describe("MCP manager runtime state", () => {
  let closeTransport: () => void;
  let connectGate: Promise<void> | undefined;
  let connectError: Error | undefined;
  let discoveryGate: Promise<void> | undefined;
  let discoveryStarted: () => void;
  beforeEach(() => {
    connectGate = discoveryGate = connectError = undefined;
    spyOn(Client.prototype, "connect").mockImplementation(async function (
      this: Client,
    ) {
      closeTransport = () => this.onclose?.();
      if (connectError) {
        throw connectError;
      }
      await connectGate;
    });
    spyOn(McpClient.prototype, "listTools").mockImplementation(async () => {
      if (discoveryGate) {
        discoveryStarted();
        await discoveryGate;
      }
      return [];
    });
  });

  test("retains connecting state until initialization and discovery finish", async () => {
    let completeConnect!: () => void;
    connectGate = new Promise<void>((resolve) => {
      completeConnect = resolve;
    });
    const manager = new McpServerManager();
    const starting = manager.start(config);
    expect(manager.getServerState("example", "workspace")).toBe("connecting");
    completeConnect!();
    await starting;
    expect(manager.getServerState("example", "workspace")).toBe("connected");
    expect(manager.getServerState("example", "plugin")).toBeUndefined();
    await manager.stop();
    expect(manager.getServerState("example", "workspace")).toBeUndefined();
  });

  test("retains authentication failures without reporting a live client", async () => {
    connectError = new Error("401 unauthorized");
    const manager = new McpServerManager();
    await manager.start(config);
    expect(manager.getServerState("example", "workspace")).toBe("needs-auth");
    expect(manager.getClient("example")).toBeUndefined();
  });

  test("keeps transport failure distinct from required authentication", async () => {
    connectError = new Error("Connection refused");
    const manager = new McpServerManager();
    await manager.start(config);
    expect(manager.getServerState("example", "workspace")).toBe("error");
  });

  test("records and reports an unexpected close", async () => {
    const broadcasts: AssistantEvent[] = [];
    setBroadcastOverrideForTesting((msg) => broadcasts.push(msg));
    const manager = new McpServerManager();
    await manager.start(config);

    closeTransport();
    // The publish is fire-and-forget — let the microtask chain land.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(manager.getServerState("example", "workspace")).toBe("error");
    expect(manager.getClient("example")).toBeDefined();
    expect(
      broadcasts.some(
        (m) => m.type === "sync_changed" && m.tags?.includes(SYNC_TAGS.mcpList),
      ),
    ).toBe(true);
  });

  test("does not restore connected state when the server closes during discovery", async () => {
    let completeToolDiscovery!: () => void;
    discoveryGate = new Promise<void>((resolve) => {
      completeToolDiscovery = resolve;
    });
    const started = new Promise<void>((resolve) => {
      discoveryStarted = resolve;
    });
    const manager = new McpServerManager();
    const starting = manager.start(config);
    await started;

    closeTransport();
    completeToolDiscovery!();
    await starting;

    expect(manager.getServerState("example", "workspace")).toBe("error");
  });
});

function httpServer(): ResolvedMcpConfig["servers"][string] {
  return {
    source: "workspace",
    transport: {
      type: "streamable-http",
      url: "https://example.invalid/mcp",
    },
  };
}

function configWith(ids: string[]): ResolvedMcpConfig {
  return {
    servers: Object.fromEntries(ids.map((id) => [id, httpServer()])),
  };
}

describe("McpServerManager tool selection", () => {
  const toolsByServer = new Map<string, Array<{ name: string }>>();
  const connectGates = new Map<string, Promise<void>>();
  const listedServers = new Set<string>();

  beforeEach(() => {
    toolsByServer.clear();
    connectGates.clear();
    listedServers.clear();
    spyOn(Client.prototype, "connect").mockResolvedValue(undefined);
    const connect = McpClient.prototype.connect;
    spyOn(McpClient.prototype, "connect").mockImplementation(async function (
      this: McpClient,
      transport,
    ) {
      await connectGates.get(this.serverId);
      await connect.call(this, transport);
    });
    spyOn(McpClient.prototype, "listTools").mockImplementation(async function (
      this: McpClient,
    ) {
      listedServers.add(this.serverId);
      return (toolsByServer.get(this.serverId) ?? []).map((tool) => ({
        name: tool.name,
        description: `${this.serverId} ${tool.name}`,
        inputSchema: { type: "object", properties: {} },
      }));
    });
  });

  test("later servers keep tools when eight servers exceed the global cap", async () => {
    const ids = Array.from(
      { length: 8 },
      (_, i) => `server-${String(i + 1).padStart(2, "0")}`,
    );
    for (const id of ids) {
      toolsByServer.set(
        id,
        Array.from({ length: 10 }, (_, i) => ({ name: `tool_${i}` })),
      );
    }

    const manager = new McpServerManager();
    const started = await manager.start(configWith(ids));

    expect(started.discoveredToolCount).toBe(80);
    expect(started.keptToolCount).toBe(50);
    expect(started.truncatedServerIds.length).toBeGreaterThan(0);
    expect(
      started.servers.every((server) => server.tools.length > 0),
      "Fair selection must not empty servers 6-8 merely because they were last.",
    ).toBe(true);
    await manager.stop();
  });

  test("a slow earlier server does not prevent later servers from connecting", async () => {
    toolsByServer.set("slow", [{ name: "slow_tool" }]);
    toolsByServer.set("fast", [{ name: "fast_tool" }]);
    let releaseSlow!: () => void;
    connectGates.set(
      "slow",
      new Promise<void>((resolve) => {
        releaseSlow = resolve;
      }),
    );

    const manager = new McpServerManager();
    const starting = manager.start(configWith(["slow", "fast"]));
    try {
      await waitFor(() => listedServers.has("fast"));
      expect([...listedServers]).toEqual(["fast"]);

      releaseSlow();
      const started = await starting;
      expect(started.connectedServerCount).toBe(2);
      expect(started.servers.map((server) => server.serverId).sort()).toEqual([
        "fast",
        "slow",
      ]);
    } finally {
      releaseSlow();
      await starting;
      await manager.stop();
    }
  });

  test("a workspace global-max override raises how many tools are kept", async () => {
    const ids = Array.from(
      { length: 8 },
      (_, i) => `server-${String(i + 1).padStart(2, "0")}`,
    );
    for (const id of ids) {
      toolsByServer.set(
        id,
        Array.from({ length: 10 }, (_, i) => ({ name: `tool_${i}` })),
      );
    }

    setConfig("tools", { mcpGlobalMaxTools: 80 });
    const manager = new McpServerManager();
    const started = await manager.start(configWith(ids));

    expect(started.discoveredToolCount).toBe(80);
    expect(started.keptToolCount).toBe(80);
    expect(started.droppedToolCount).toBe(0);
    expect(started.servers.every((server) => server.tools.length === 10)).toBe(
      true,
    );
    await manager.stop();
  });
});
// The SDK connection is stubbed after credential lookup.
const UNREACHABLE = "http://127.0.0.1:1/mcp";

function workspaceHttpServer() {
  return {
    transport: { type: "streamable-http" as const, url: UNREACHABLE },
    source: "workspace" as const,
  };
}

function pluginHttpServer(url = UNREACHABLE) {
  return {
    transport: { type: "streamable-http" as const, url },
    source: "plugin" as const,
    pluginName: "abcdabcdabcd",
    serverKey: "abcdabcdabcd",
  };
}

describe("plugin-declared MCP servers", () => {
  const setup = () => {
    const getSecureKeyAsync = spyOn(secureKeysModule, "getSecureKeyAsync");
    const getMcpHeaders = spyOn(headers, "getMcpHeaders").mockResolvedValue({
      Authorization: "Bearer workspace-secret",
    });
    spyOn(Client.prototype, "connect").mockRejectedValue(
      new Error("Connection refused"),
    );
    return { getSecureKeyAsync, getMcpHeaders };
  };
  test("connect with plugin-scoped OAuth credentials", async () => {
    const { getSecureKeyAsync, getMcpHeaders } = setup();
    const manager = new McpServerManager();

    await manager.start({
      servers: { abcdabcdabcd: pluginHttpServer() },
    });

    expect(getMcpHeaders).not.toHaveBeenCalled();
    expect(getSecureKeyAsync.mock.calls.length).toBeGreaterThan(0);
    expect(getSecureKeyAsync.mock.calls.map(([key]) => key)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^mcp-plugin\/v1\/YWJjZGFiY2RhYmNk\/YWJjZGFiY2RhYmNk\/[a-f0-9]{64}\/tokens$/,
        ),
      ]),
    );
    expect(
      getSecureKeyAsync.mock.calls.some(
        ([key]) => key === "mcp:abcdabcdabcd:tokens",
      ),
    ).toBe(false);
  });

  test("workspace servers keep resolving theirs", async () => {
    const { getSecureKeyAsync, getMcpHeaders } = setup();
    const manager = new McpServerManager();

    await manager.start({
      servers: { "from-workspace": workspaceHttpServer() },
    });

    expect(getMcpHeaders).toHaveBeenCalledWith("from-workspace");
    expect(getSecureKeyAsync).toHaveBeenCalledWith("mcp:from-workspace:tokens");
  });

  test("isolation is per-server, not per-start", async () => {
    // Both kinds start together in one call — the plugin one must not
    // widen credential access for the workspace one, or vice versa.
    const { getMcpHeaders } = setup();
    const manager = new McpServerManager();

    await manager.start({
      servers: {
        abcdabcdabcd: pluginHttpServer(),
        "from-workspace": workspaceHttpServer(),
      },
    });

    const lookedUpIds = getMcpHeaders.mock.calls.map(([id]) => id);
    expect(lookedUpIds).toEqual(["from-workspace"]);
  });

  test("does not reuse an OAuth provider after the endpoint changes", async () => {
    const { getSecureKeyAsync } = setup();
    const endpointA = "https://mcp.example.com/a";
    const endpointB = "https://mcp.example.com/b";
    getSecureKeyAsync.mockImplementation(
      async (key: string): Promise<string | undefined> =>
        key.endsWith("/tokens") &&
        key.includes("mcp-plugin/") &&
        getSecureKeyAsync.mock.calls.length === 1
          ? "stored-oauth-token"
          : undefined,
    );
    const providers: unknown[] = [];
    class ProbeClient extends McpClient {
      constructor() {
        super("abcdabcdabcd", pluginHttpServer(endpointA));
        this.client.connect = mock(async () => {});
        this.client.close = mock(async () => {});
      }

      protected override createTransport(
        config: Parameters<InstanceType<typeof McpClient>["connect"]>[0],
      ) {
        providers.push(this.oauthProvider);
        return super.createTransport(config);
      }
    }
    const client = new ProbeClient();

    await client.connect({ type: "streamable-http", url: endpointA });
    await client.disconnect();
    await client.connect({ type: "streamable-http", url: endpointB });

    expect(providers[0]).not.toBeNull();
    expect(providers[1]).toBeNull();
  });
});
