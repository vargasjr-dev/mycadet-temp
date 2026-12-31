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
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import type { AssistantEvent } from "../api/index.js";
import type { ResolvedMcpConfig } from "../config/schemas/mcp.js";
import { SYNC_TAGS } from "../daemon/message-types/sync.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import * as secureKeysModule from "../security/secure-keys.js";
import { McpClient, McpSessionExpiredError } from "./client.js";
import { McpServerManager, type McpServerToolInfo } from "./manager.js";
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
  let manager: McpServerManager;
  afterEach(async () => {
    await manager.stop();
  });
  let closeTransport: () => void;
  let connectGate: Promise<void> | undefined;
  let connectError: Error | undefined;
  let discoveryGate: Promise<void> | undefined;
  let discoveryStarted: () => void;
  beforeEach(() => {
    manager = new McpServerManager();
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
    await manager.start(config);
    expect(manager.getServerState("example", "workspace")).toBe("needs-auth");
    expect(manager.getClient("example")).toBeUndefined();
  });

  test("keeps transport failure distinct from required authentication", async () => {
    connectError = new Error("Connection refused");
    await manager.start(config);
    expect(manager.getServerState("example", "workspace")).toBe("error");
  });

  test("records and reports an unexpected close", async () => {
    const broadcasts: AssistantEvent[] = [];
    setBroadcastOverrideForTesting((msg) => broadcasts.push(msg));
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
    await manager.stop();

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
    await manager.stop();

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
    await manager.stop();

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

// ---------------------------------------------------------------------------
// Recovery, paging, and images, against a real MCP server over HTTP.
// ---------------------------------------------------------------------------

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const PAGE_SIZE = 2;

/** A server that can be stopped, restarted on its port, and given new tools. */
class TestMcpServer {
  tools = ["echo"];
  calls: string[] = [];
  result: CallToolResult = { content: [{ type: "text", text: "ok" }] };
  private http: ReturnType<typeof Bun.serve> | undefined;
  private sessions = new Map<
    string,
    { server: Server; transport: WebStandardStreamableHTTPServerTransport }
  >();
  private port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  listen(): void {
    this.http = Bun.serve({
      port: this.port,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: this.handle,
    });
    this.port = this.http.port ?? 0;
  }

  async close(): Promise<void> {
    this.forgetSessions();
    await this.http?.stop(true);
    this.http = undefined;
  }

  /** What a restart does to clients: their session ids mean nothing. */
  forgetSessions(): void {
    this.sessions.clear();
  }

  async announceToolChange(): Promise<void> {
    for (const { server } of this.sessions.values()) {
      await server.sendToolListChanged();
    }
  }

  private handle = async (req: Request): Promise<Response> => {
    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      return session
        ? session.transport.handleRequest(req)
        : new Response("Session not found", { status: 404 });
    }
    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      const start = Number(params?.cursor ?? 0);
      const end = start + PAGE_SIZE;
      return {
        tools: this.tools
          .slice(start, end)
          .map((name) => ({ name, inputSchema: { type: "object" as const } })),
        ...(end < this.tools.length ? { nextCursor: String(end) } : {}),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      this.calls.push(params.name);
      return this.result;
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { server, transport });
      },
    });
    await server.connect(transport);
    return transport.handleRequest(req);
  };
}

describe("MCP server recovery", () => {
  let server: TestMcpServer;
  let manager: McpServerManager;
  let changes: McpServerToolInfo[][];

  beforeEach(() => {
    server = new TestMcpServer();
    server.listen();
    manager = new McpServerManager([20]);
    changes = [];
  });

  afterEach(async () => {
    await manager.stop();
    await server.close();
  });

  function start() {
    const config: ResolvedMcpConfig = {
      servers: {
        example: {
          source: "workspace",
          transport: { type: "streamable-http", url: server.url },
        },
      },
    };
    return manager.start(config, (servers) => changes.push(servers));
  }

  const state = () => manager.getServerState("example", "workspace");
  const toolNames = (servers: McpServerToolInfo[] | undefined) =>
    servers?.flatMap(({ tools }) => tools.map(({ name }) => name));

  test("brings in a server that was down at startup once it is up", async () => {
    await server.close();
    expect((await start()).servers).toEqual([]);
    expect(state()).toBe("error");

    server.listen();
    await waitFor(() => changes.length > 0, { timeoutMs: 4_000 });

    expect(state()).toBe("connected");
    expect(toolNames(changes[0])).toEqual(["echo"]);
  });

  test("repeats a call the server refused because it had restarted", async () => {
    await start();
    server.forgetSessions();

    const result = await manager.callTool("example", "echo", {});

    expect(result).toEqual({ content: "ok", isError: false });
    expect(server.calls).toEqual(["echo"]);
  });

  test("does not replay a pending call across a config reload", async () => {
    await start();
    const client = manager.getClient("example")!;
    const expired = new McpSessionExpiredError("example");
    spyOn(client, "callTool").mockImplementationOnce(async () => {
      await manager.stop();
      await start();
      throw expired;
    });
    await expect(manager.callTool("example", "echo", {})).rejects.toBe(expired);
    expect(server.calls).toEqual([]);
  });

  test("calls made together after a restart share one new connection", async () => {
    await start();
    server.forgetSessions();

    const results = await Promise.all(
      [1, 2, 3].map(() => manager.callTool("example", "echo", {})),
    );

    expect(results.every(({ content }) => content === "ok")).toBe(true);
    expect(server.calls).toHaveLength(3);
    expect(server["sessions"].size).toBe(1);
  });

  test("a call to a server that is still down fails with a clear reason", async () => {
    await start();
    server.forgetSessions();
    await manager.callTool("example", "echo", {});
    await server.close();
    await manager.getClient("example")?.disconnect();

    await expect(manager.callTool("example", "echo", {})).rejects.toThrow(
      "is down and could not be reconnected",
    );
  });

  test("restarts a local server process that crashed", async () => {
    const script = `
      import { Server } from "@modelcontextprotocol/sdk/server/index.js";
      import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
      import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
      const server = new Server({ name: "t", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: "crash", inputSchema: { type: "object" } }, { name: "pid", inputSchema: { type: "object" } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        if (params.name === "crash") process.exit(1);
        return { content: [{ type: "text", text: String(process.pid) }] };
      });
      await server.connect(new StdioServerTransport());
    `;
    await manager.start({
      servers: {
        example: {
          source: "workspace",
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", script],
          },
        },
      },
    });
    const before = await manager.callTool("example", "pid", {});

    // The crash itself is reported, not repeated: the tool may have run.
    await expect(manager.callTool("example", "crash", {})).rejects.toThrow();
    const after = await manager.callTool("example", "pid", {});

    expect(Number(after.content)).toBeGreaterThan(0);
    expect(after.content).not.toBe(before.content);
  });

  test("stops retrying once stopped", async () => {
    await server.close();
    await start();
    await manager.stop();
    server.listen();
    await Bun.sleep(100);

    expect(changes).toEqual([]);
    expect(state()).toBeUndefined();
  });

  test("reads every page of the tool list", async () => {
    server.tools = ["a", "b", "c", "d", "e"];
    expect(toolNames((await start()).servers)).toEqual(server.tools);
  });

  test("picks up tools the server adds and removes while connected", async () => {
    await start();
    // The notice travels on a stream the client opens after connecting.
    await Bun.sleep(100);
    server.tools = ["new-one", "new-two", "new-three"];
    await server.announceToolChange();
    await waitFor(() => changes.length > 0, { timeoutMs: 4_000 });

    expect(toolNames(changes[0])).toEqual(server.tools);
  });

  test("returns images apart from the text, and never other binary data", async () => {
    server.result = {
      content: [
        { type: "text", text: "Here it is" },
        { type: "image", data: PNG, mimeType: "image/png" },
        { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      ],
    };
    await start();

    expect(await manager.callTool("example", "echo", {})).toEqual({
      content: "Here it is\n[audio: audio/wav, 1 KB, not shown]",
      isError: false,
      images: [{ data: PNG, mimeType: "image/png" }],
    });
  });
});
